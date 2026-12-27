// One viewer's critical delivery is stalled. Hints and the disconnect
// target a different viewer and do not wait for that socket to drain.
// Model two narrow hints as the small bound for the socket's eight slots.
module server_inbox_progress {
  type Inbox = {
    op: str, hint_id: int, stalled: bool, control: bool, delivered: bool,
    barrier: bool, closed: bool, pending: Set[int], wide: bool,
    dirty: Set[int], refreshed: Set[int],
  }
  var r: Inbox

  action init = r' = {
    op: "init", hint_id: 0, stalled: true, control: false, delivered: false,
    barrier: false, closed: false, pending: Set(), wide: false,
    dirty: Set(), refreshed: Set(),
  }

  action command = all {
    not(r.control), not(r.barrier), not(r.closed),
    r' = r.with("op", "command").with("control", true).with("delivered", not(r.stalled)),
  }
  action hint(id: int): bool = all {
    not(r.closed), not(r.barrier),
    val ids = r.pending.union(Set(id))
    val wide = r.wide or ids.size() > 2
    r' = r.with("op", "hint").with("hint_id", id).with("dirty", r.dirty.union(Set(id)))
      .with("pending", if (wide) Set() else ids).with("wide", wide),
  }
  action deliverHints = all {
    not(r.closed), r.wide or r.pending != Set(),
    val refresh = if (r.wide) Set(1, 2, 3) else r.pending
    r' = r.with("op", "hints").with("refreshed", r.refreshed.union(refresh))
      .with("wide", false).with("pending", Set()).with("dirty", r.dirty.exclude(refresh)),
  }
  action disconnect = all {
    not(r.barrier), not(r.closed),
    r' = r.with("op", "disconnect").with("barrier", true),
  }
  action release = all {
    r.stalled,
    r' = r.with("op", "release").with("stalled", false).with("delivered", r.control),
  }
  action close = all {
    r.barrier, not(r.closed),
    r' = r.with("op", "close").with("closed", true).with("dirty", Set())
      .with("pending", Set()).with("wide", false),
  }
  action quiet = all {
    r.closed,
    r' = r.with("op", "quiet"),
  }
  action step = any { command, hint(1), hint(2), hint(3), deliverHints, disconnect, release, close, quiet }

  val inv_order = r.delivered == (r.control and not(r.stalled))
  val inv_fence = not(r.closed) or (r.barrier and r.pending == Set() and not(r.wide))
  val inv_coverage = r.wide or r.dirty.subseteq(r.pending)
  val inv_budget = r.pending.size() <= 2 and (not(r.wide) or r.pending == Set())
  val inv_progress = r.op != "hints" or r.dirty == Set()

  run blocked_control = init.then(command).then(hint(1)).then(deliverHints)
    .expect(r.stalled and not(r.delivered) and r.refreshed == Set(1))
  run distinct_sessions = init.then(hint(1)).then(hint(2)).then(hint(2)).then(deliverHints)
    .expect(r.refreshed == Set(1, 2))
  run overflow = init.then(hint(1)).then(hint(2)).then(hint(3)).expect(r.wide)
    .then(deliverHints).expect(r.refreshed == Set(1, 2, 3))
  run disconnect_barrier = init.then(command).then(disconnect).then(release).then(close)
    .expect(r.delivered and r.closed)
  run disconnect_while_stalled = init.then(command).then(disconnect).then(close)
    .expect(r.closed and r.stalled and not(r.delivered)).then(release).expect(r.delivered)
}
