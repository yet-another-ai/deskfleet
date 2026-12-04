// One interactive terminal, two viewers, four output units, a two-unit credit
// window. Attach replays the saved prefix before switching to live output.
module daemon_terminal_attachment {
  var s: { owner: int, end: int, replay_end: int, sent: int, consumed: int, ready: bool, exited: bool, exit_seen: bool }
  action init = s' = { owner: 0, end: 0, replay_end: 0, sent: 0, consumed: 0, ready: false, exited: false, exit_seen: false }
  action attach(who: int): bool = all {
    s.owner == 0, s' = s.with("owner", who).with("replay_end", s.end)
      .with("sent", 0).with("consumed", 0).with("ready", false).with("exit_seen", false),
  }
  action release(who: int): bool = s' = if (s.owner == who) s.with("owner", 0) else s
  action output = all { not(s.exited), s.end < 4, s' = s.with("end", s.end + 1) }
  action send = all {
    s.owner != 0, s.sent < (if (s.ready) s.end else s.replay_end), s.sent - s.consumed < 2,
    s' = s.with("sent", s.sent + 1),
  }
  action ack(who: int, offset: int): bool = s' =
    if (s.owner == who and offset > s.consumed and offset <= s.sent) s.with("consumed", offset) else s
  action replay_ready = all { s.owner != 0, s.consumed >= s.replay_end, s' = s.with("ready", true) }
  action terminal_exit = s' = s.with("exited", true)
  action notify_exit = all { s.owner != 0, s.exited, s.ready, s.consumed == s.end, s' = s.with("exit_seen", true) }
  action step = {
    nondet who = Set(1, 2).oneOf()
    nondet offset = 0.to(5).oneOf()
    any { attach(who), release(who), output, send, ack(who, offset), replay_ready, terminal_exit, notify_exit }
  }
  val inv_output_order = s.consumed <= s.sent and s.sent <= s.end and s.sent - s.consumed <= 2 and
    (not(s.ready) or s.consumed >= s.replay_end) and (not(s.exit_seen) or (s.exited and s.consumed == s.end))
  run replay_then_exit = init.then(output).then(attach(1)).then(send).then(ack(1, 1)).then(replay_ready)
    .then(terminal_exit).then(notify_exit).expect(s.exit_seen)
  run old_viewer_ack = init.then(output).then(attach(1)).then(release(1)).then(attach(2))
    .then(send).then(ack(1, 1)).expect(s.consumed == 0).then(ack(2, 1)).expect(s.consumed == 1)
  run credit_returns_on_ack = init.then(attach(1)).then(replay_ready).then(output).then(output).then(output)
    .then(send).then(send).then(ack(1, 5)).expect(s.sent - s.consumed == 2).then(ack(1, 2)).then(send).expect(s.sent == 3)
}
