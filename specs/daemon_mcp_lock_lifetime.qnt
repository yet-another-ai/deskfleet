// One Session and one lock after an earlier task finished. Submissions can
// overlap. A telemetry read observes busy at start and returns much later.
module daemon_mcp_lock_lifetime {
  type State = {
    op: str, pending: int, committed: bool, busy: bool,
    version: int, reading: int, readBusy: bool,
  }
  var r: State
  action init = r' = {
    op: "init", pending: 0, committed: true, busy: false,
    version: 1, reading: 0, readBusy: false,
  }
  action begin = all {
    r.pending < 2,
    r' = r.with("op", "begin").with("pending", r.pending + 1),
  }
  action commit = all {
    r.pending > 0,
    r' = r.with("op", "commit").with("pending", r.pending - 1)
      .with("committed", true).with("busy", true).with("version", r.version + 1),
  }
  action rollback = all {
    r.pending > 0,
    r' = r.with("op", "rollback").with("pending", r.pending - 1),
  }
  action idle = all { r.busy, r' = r.with("op", "idle").with("busy", false) }
  action stop = r' = r.with("op", "stop").with("busy", false).with("committed", false)
  action poll = all {
    r.committed, r.reading == 0,
    r' = r.with("op", "poll").with("reading", r.version).with("readBusy", r.busy),
  }
  action respond = all {
    r.reading > 0,
    val expire = not(r.readBusy) and r.reading == r.version
    r' = r.with("op", "respond").with("reading", 0).with("committed", r.committed and not(expire)),
  }
  action step = any { begin, commit, rollback, idle, stop, poll, respond }

  val inv_busy_retains_lock = r.busy implies r.committed
  val inv_claim_count = r.pending >= 0 and r.pending <= 2
  val inv_stop_clears_committed = r.op != "stop" or not(r.committed)

  run obsolete_idle = init.then(poll).then(begin).then(commit).then(respond).expect(r.committed)
  run stop_during_submit = init.then(poll).then(begin).then(stop).then(commit).then(respond).expect(r.committed)
  run replaced_entry = init.then(poll).then(stop).then(begin).then(commit).then(respond).expect(r.committed)
  run overlapping_submissions = init.then(begin).then(begin).then(stop).then(rollback)
    .expect(r.pending == 1 and not(r.committed)).then(commit).expect(r.committed)
  run current_idle = init.then(begin).then(commit).then(idle).then(poll).then(respond).expect(not(r.committed))
}
