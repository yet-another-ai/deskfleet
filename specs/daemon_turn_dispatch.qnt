// One new-turn backlog input. The quota reservation is durable before the
// provider sees a prompt. Crash recovery has access to that reservation only.
module daemon_turn_dispatch {
  var s: { input: str, turn: str, consumed: bool, offered: bool, deliveries: int, paused: bool }
  action init = s' = { input: "new", turn: "none", consumed: false, offered: false, deliveries: 0, paused: false }
  action submit = all { s.input == "new", s' = s.with("input", "pending") }
  action withdraw = all { Set("pending", "failed").contains(s.input), s' = s.with("input", "withdrawn") }
  action claim = all {
    s.input == "pending", not(s.paused),
    s' = s.with("input", "dispatching").with("turn", "running").with("consumed", false).with("offered", false),
  }
  action reserve = all {
    s.input == "dispatching", s.turn == "running", not(s.consumed),
    s' = s.with("consumed", true),
  }
  action quota_blocked = all {
    s.input == "dispatching", s.turn == "running", not(s.consumed),
    s' = s.with("turn", "failed").with("input", "pending").with("paused", true),
  }
  action prompt = all {
    s.input == "dispatching", s.consumed, not(s.offered),
    s' = s.with("offered", true).with("deliveries", s.deliveries + 1),
  }
  action acknowledge = all {
    s.input == "dispatching", s.offered, s' = s.with("input", "delivered"),
  }
  action complete = all { s.input == "delivered", s.turn == "running", s' = s.with("turn", "completed") }
  action restart = all {
    s.turn == "running",
    s' = s.with("turn", "interrupted").with("input", if (s.input != "dispatching") s.input
      else if (s.consumed) "uncertain" else "failed"),
  }
  action retry = all {
    s.input == "failed" or (s.paused and s.input == "pending"),
    s' = s.with("input", "pending").with("paused", false),
  }
  action step = any { submit, withdraw, claim, reserve, quota_blocked, prompt, acknowledge, complete, restart, retry, s' = s }
  val inv_dispatch_once = s.deliveries <= 1 and (not(s.offered) or s.consumed)
    and (s.input != "uncertain" or s.consumed) and (s.input != "failed" or not(s.consumed))
  run restart_before_reservation = init.then(submit).then(claim).then(restart).expect(s.input == "failed")
    .then(retry).then(claim).then(reserve).then(prompt).then(acknowledge).then(complete).expect(s.deliveries == 1)
  run reservation_without_receipt = init.then(submit).then(claim).then(reserve).then(restart)
    .expect(s.input == "uncertain" and s.deliveries == 0)
  run restart_after_prompt = init.then(submit).then(claim).then(reserve).then(prompt).then(restart)
    .expect(s.input == "uncertain" and s.deliveries == 1)
  run quota_pause = init.then(submit).then(claim).then(quota_blocked).expect(s.paused)
    .then(retry).then(claim).then(reserve).then(prompt).expect(s.deliveries == 1)
}
