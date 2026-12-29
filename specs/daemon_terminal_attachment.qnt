// One interactive terminal, two viewers, four output units.
// Interactive attach transfers control on takeover, may await an initial
// resize before populating #attached, and notifies displaced viewers without
// double-attaching or emitting eviction ahead of an attach reply.
module daemon_terminal_attachment {
  type Viewer = {
    closed: bool,
    in_attached: bool,
    resizing: bool,
    evicted_during_resize: bool,
    notified_during_resize: bool,
    evictions: int,
    evicted_before_ack: bool,
  }

  type State = {
    op: str,
    who: int,
    ack_offset: int,
    owner: int,
    end: int,
    replay_end: int,
    sent: int,
    consumed: int,
    ready: bool,
    exited: bool,
    exit_seen: bool,
    viewers: int -> Viewer,
  }

  var r: State

  pure val fresh_viewer: Viewer = {
    closed: false,
    in_attached: false,
    resizing: false,
    evicted_during_resize: false,
    notified_during_resize: false,
    evictions: 0,
    evicted_before_ack: false,
  }

  pure def evict_previous(viewers: int -> Viewer, prev: int): int -> Viewer =
    if (prev == 0) viewers
    else {
      val v = viewers.get(prev)
      if (v.in_attached) {
        val next_v = v
          .with("in_attached", false)
          .with("evictions", if (v.closed) v.evictions else v.evictions + 1)
          .with("evicted_during_resize", v.evicted_during_resize or v.resizing)
          .with("notified_during_resize", v.notified_during_resize or v.resizing)
        viewers.set(prev, next_v)
      } else if (v.resizing) {
        // Fresh attach still awaiting resize: defer eviction notice until after
        // the attach response instead of emitting before the ack.
        viewers.set(prev, v.with("evicted_during_resize", true))
      } else viewers
    }

  // Real TerminalChannel drains output up to replay_end before ready, then up
  // to end once ready, and publishes ready/exit as soon as their prefixes are
  // consumed.
  pure def settle_stream(state: State): State =
    if (state.owner == 0 or not(state.viewers.get(state.owner).in_attached)) state
    else {
      val next_ready = state.ready or state.consumed >= state.replay_end
      val target = if (next_ready) state.end else state.replay_end
      val next_sent = if (state.sent < target) target else state.sent
      val next_exit = state.exit_seen or (state.exited and next_ready and state.consumed == state.end)
      state.with("ready", next_ready).with("sent", next_sent).with("exit_seen", next_exit)
    }

  action init = r' = {
    op: "init",
    who: 0,
    ack_offset: 0,
    owner: 0,
    end: 0,
    replay_end: 0,
    sent: 0,
    consumed: 0,
    ready: false,
    exited: false,
    exit_seen: false,
    viewers: Map(1 -> fresh_viewer, 2 -> fresh_viewer),
  }

  action attach(who: int, with_resize: bool): bool = all {
    val v = r.viewers.get(who)
    all {
      not(v.closed),
      not(v.resizing),
      val after_evict = if (r.owner != who) evict_previous(r.viewers, r.owner) else r.viewers
      val self = after_evict.get(who)
      val base = r.with("op", if (with_resize) "attach_resize" else "attach").with("who", who).with("ack_offset", 0)
      if (with_resize and not(r.exited)) {
        val next_self = self
          .with("resizing", true)
          .with("evicted_during_resize", false)
          .with("notified_during_resize", false)
        r' = base.with("owner", who).with("viewers", after_evict.set(who, next_self))
      } else if (self.in_attached) {
        r' = base.with("owner", who).with("viewers", after_evict)
      } else {
        r' = settle_stream(base
          .with("owner", who)
          .with("replay_end", r.end)
          .with("sent", 0)
          .with("consumed", 0)
          .with("ready", false)
          .with("exit_seen", false)
          .with("viewers", after_evict.set(who, self.with("in_attached", true))))
      }
    }
  }

  action finish_resize_ok(who: int): bool = all {
    val v = r.viewers.get(who)
    all {
      v.resizing,
      val base = r.with("op", "finish_resize_ok").with("who", who).with("ack_offset", 0)
      val cleared = v
        .with("resizing", false)
        .with("evicted_during_resize", false)
        .with("notified_during_resize", false)
      if (v.closed) {
        r' = base
          .with("owner", if (r.owner == who) 0 else r.owner)
          .with("viewers", r.viewers.set(who, cleared))
      } else if (v.evicted_during_resize) {
        val next_v = if (v.notified_during_resize) cleared else cleared.with("evictions", cleared.evictions + 1)
        r' = base.with("viewers", r.viewers.set(who, next_v))
      } else if (v.in_attached) {
        r' = base.with("viewers", r.viewers.set(who, cleared))
      } else {
        r' = settle_stream(base
          .with("replay_end", r.end)
          .with("sent", 0)
          .with("consumed", 0)
          .with("ready", false)
          .with("exit_seen", false)
          .with("viewers", r.viewers.set(who, cleared.with("in_attached", true))))
      }
    }
  }

  action finish_resize_fail(who: int): bool = all {
    val v = r.viewers.get(who)
    all {
      v.resizing,
      val cleared = v
        .with("resizing", false)
        .with("evicted_during_resize", false)
        .with("notified_during_resize", false)
      val next_owner = if (not(v.in_attached) and r.owner == who) 0 else r.owner
      r' = r
        .with("op", "finish_resize_fail")
        .with("who", who)
        .with("ack_offset", 0)
        .with("owner", next_owner)
        .with("viewers", r.viewers.set(who, cleared)),
    }
  }

  action release(who: int): bool = all {
    val v = r.viewers.get(who)
    all {
      not(v.closed),
      not(v.resizing),
      r' = r
        .with("op", "release")
        .with("who", who)
        .with("ack_offset", 0)
        .with("owner", if (r.owner == who) 0 else r.owner)
        .with("viewers", r.viewers.set(who, v.with("in_attached", false))),
    }
  }

  action close_channel(who: int): bool = all {
    val v = r.viewers.get(who)
    all {
      not(v.closed),
      // close() releases ownership for sessions already in #attached; an
      // in-flight resize releases ownership when finish_resize observes closed.
      val next_owner = if (v.in_attached and r.owner == who) 0 else r.owner
      r' = r
        .with("op", "close")
        .with("who", who)
        .with("ack_offset", 0)
        .with("owner", next_owner)
        .with("viewers", r.viewers.set(who, v.with("closed", true).with("in_attached", false))),
    }
  }

  action output = all {
    not(r.exited),
    r.end < 4,
    r' = settle_stream(r.with("op", "output").with("who", 0).with("ack_offset", 0).with("end", r.end + 1)),
  }

  action ack(who: int, offset: int): bool = all {
    not(r.viewers.get(who).closed),
    val base = r.with("op", "ack").with("who", who).with("ack_offset", offset)
    val accepted = r.owner == who and r.viewers.get(who).in_attached and offset > r.consumed and offset <= r.sent
    r' = if (accepted) settle_stream(base.with("consumed", offset)) else base,
  }

  action terminal_exit = all {
    not(r.exited),
    r' = settle_stream(r.with("op", "terminal_exit").with("who", 0).with("ack_offset", 0).with("exited", true)),
  }

  action step = {
    nondet who = Set(1, 2).oneOf()
    nondet with_resize = Set(true, false).oneOf()
    nondet offset = 0.to(5).oneOf()
    any {
      attach(who, with_resize),
      finish_resize_ok(who),
      finish_resize_fail(who),
      release(who),
      close_channel(who),
      output,
      ack(who, offset),
      terminal_exit,
    }
  }

  val inv_output_order =
    r.consumed <= r.sent and r.sent <= r.end and
    (not(r.ready) or r.consumed >= r.replay_end) and
    (not(r.exit_seen) or (r.exited and r.consumed == r.end))

  val inv_exclusive_attachment =
    val v1 = r.viewers.get(1)
    val v2 = r.viewers.get(2)
    not(v1.in_attached and v2.in_attached) and
    (not(v1.in_attached) or (r.owner == 1 and not(v1.closed))) and
    (not(v2.in_attached) or (r.owner == 2 and not(v2.closed))) and
    (r.owner == 0 or r.viewers.get(r.owner).in_attached or r.viewers.get(r.owner).resizing)

  val inv_eviction_order =
    val v1 = r.viewers.get(1)
    val v2 = r.viewers.get(2)
    not(v1.evicted_before_ack) and not(v2.evicted_before_ack) and
    (v1.resizing or (not(v1.evicted_during_resize) and not(v1.notified_during_resize))) and
    (v2.resizing or (not(v2.evicted_during_resize) and not(v2.notified_during_resize)))

  run replay_then_exit = init.then(output).then(attach(1, false)).expect(r.sent == 1 and not(r.ready))
    .then(ack(1, 1)).expect(r.ready)
    .then(terminal_exit).expect(r.exit_seen)

  run old_viewer_ack = init.then(output).then(attach(1, false)).then(release(1)).then(attach(2, false))
    .then(ack(1, 1)).expect(r.consumed == 0).then(ack(2, 1)).expect(r.consumed == 1 and r.ready)

  run takeover_evicts_attached_viewer = init.then(attach(1, false)).then(attach(2, false))
    .expect(r.owner == 2 and not(r.viewers.get(1).in_attached) and r.viewers.get(1).evictions == 1 and r.viewers.get(2).in_attached)

  run takeover_during_resize_keeps_one_attached = init
    .then(attach(1, true))
    .then(attach(2, false))
    .expect(r.owner == 2 and r.viewers.get(1).evictions == 0 and r.viewers.get(2).in_attached)
    .then(finish_resize_ok(1))
    .expect(r.owner == 2 and not(r.viewers.get(1).in_attached) and r.viewers.get(1).evictions == 1 and r.viewers.get(2).in_attached)

  run close_during_resize_releases_owner = init
    .then(attach(1, true))
    .then(close_channel(1))
    .then(finish_resize_ok(1))
    .expect(r.owner == 0 and not(r.viewers.get(1).in_attached))
}
