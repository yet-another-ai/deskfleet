// One schedule occurrence and its durable input operation ID. On restart
// the scheduler reads the command receipt after Agent journal recovery.
module daemon_schedule_claim {
  var s: { run_phase: str, receipt: bool, submitted: int, online: bool }
  action init = s' = { run_phase: "due", receipt: false, submitted: 0, online: true }
  action claim(blocked: bool): bool = all {
    s.online, s.run_phase == "due",
    s' = s.with("run_phase", if (blocked) "skipped" else "claimed"),
  }
  action submit_receipt = all {
    s.online, s.run_phase == "claimed", not(s.receipt),
    s' = s.with("receipt", true).with("submitted", s.submitted + 1),
  }
  action running = all {
    s.online, s.run_phase == "claimed", s.receipt, s' = s.with("run_phase", "running"),
  }
  action crash = all { s.online, s' = s.with("online", false) }
  action restart = all {
    not(s.online),
    s' = s.with("online", true).with("run_phase", if (s.run_phase != "claimed") s.run_phase
      else if (s.receipt) "running" else "interrupted"),
  }
  action reconcile(outcome: str): bool = all {
    s.online, s.receipt, Set("running", "failed", "interrupted").contains(s.run_phase),
    s' = s.with("run_phase", outcome),
  }
  action step = {
    nondet outcome = Set("running", "failed", "interrupted", "completed").oneOf()
    any { claim(true), claim(false), submit_receipt, running, crash, restart, reconcile(outcome), s' = s }
  }
  val inv_claim_receipt = s.submitted <= 1 and (s.receipt == (s.submitted == 1)) and
    (not(Set("running", "completed").contains(s.run_phase)) or s.receipt)
  run lost_claim_never_redispatched = init.then(claim(false)).then(crash).then(restart)
    .expect(s.run_phase == "interrupted" and s.submitted == 0)
  run lost_update_recovers_receipt = init.then(claim(false)).then(submit_receipt).then(crash).then(restart)
    .expect(s.run_phase == "running").then(reconcile("completed")).expect(s.submitted == 1)
  run overlap_skips = init.then(claim(true)).expect(s.run_phase == "skipped" and s.submitted == 0)
}
