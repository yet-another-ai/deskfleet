// Two repository selections, one trusted stage/commit/push sequence and
// one expanded diff. A checkout revision includes the branch and HEAD.
module ui_git {
  type State = {
    selected: str, epoch: int, target: str, owner: int, phase: str,
    checkout: int, expected: int, committed: int, pushed: int,
    lastWrite: str, writeEpoch: int, logPending: bool,
    status: int, diff: int, dirty: bool,
  }
  var r: State
  action init = r' = {
    selected: "A", epoch: 0, target: "", owner: -1, phase: "idle",
    checkout: 0, expected: -1, committed: -1, pushed: -1,
    lastWrite: "", writeEpoch: -1, logPending: true,
    status: 0, diff: -1, dirty: false,
  }
  action start = all {
    r.phase == "idle",
    r' = r.with("target", r.selected).with("owner", r.epoch)
      .with("expected", r.checkout).with("phase", "trust"),
  }
  action navigate = r' = r.with("selected", if (r.selected == "A") "B" else "A")
    .with("epoch", r.epoch + 1).with("diff", -1).with("dirty", false)
  action moveHead = r' = r.with("checkout", r.checkout + 1)
  // A reply can issue the next command only for the same intent. The
  // daemon rechecks the checkout inside its serialized write queue.
  action advance = all {
    Set("trust", "stage", "commit").contains(r.phase),
    val sent = r.with("lastWrite", r.target).with("writeEpoch", r.epoch)
    r' = if (r.owner != r.epoch or r.expected != r.checkout) r.with("phase", "stopped")
      else if (r.phase == "trust") sent.with("phase", "stage")
      else if (r.phase == "stage") sent.with("phase", "commit").with("committed", r.checkout + 1)
        .with("checkout", r.checkout + 1).with("expected", r.checkout + 1)
      else sent.with("phase", "done").with("pushed", r.checkout),
  }
  action logResult = r' = r.with("logPending", false)
  // One card read and at most one pending follow-up may span any
  // number of status publications.
  action statusResult = r' = r.with("status", r.status + 1)
    .with("diff", if (r.diff == -1) r.status + 1 else r.diff).with("dirty", r.diff != -1)
  action diffResult = all {
    r.diff != -1,
    r' = r.with("diff", if (r.dirty) r.status else -1).with("dirty", false),
  }
  action step = any { start, navigate, moveHead, advance, logResult, statusResult, diffResult }

  val inv_write_owner = r.lastWrite == "" or (r.lastWrite == r.target and r.owner == r.writeEpoch)
  val inv_confirmed_tip = r.pushed == -1 or (r.pushed == r.committed and r.committed > 0)
  val inv_refresh = r.dirty == (r.diff >= 0 and r.diff < r.status)
  val inv_complete = (r.phase == "done") == (r.pushed >= 0)

  run switch_during_trust = init.then(start).then(navigate).then(advance)
    .expect(r.phase == "stopped" and r.lastWrite == "")
  run switch_after_stage = init.then(start).then(advance).then(navigate).then(advance)
    .expect(r.committed == -1 and r.pushed == -1)
  run return_before_push = init.then(start).then(advance).then(advance).then(navigate).then(navigate).then(advance)
    .expect(r.selected == "A" and r.committed == 1 and r.pushed == -1)
  run changed_tip = init.then(start).then(advance).then(advance).then(moveHead).then(advance)
    .expect(r.committed == 1 and r.pushed == -1)
  run push_without_log = init.then(start).then(advance).then(advance).then(advance)
    .expect(r.logPending and r.pushed == 1)
  run slow_diff = init.then(statusResult).then(statusResult).then(statusResult)
    .expect(r.status == 3 and r.diff == 1).then(diffResult).expect(r.diff == 3 and not(r.dirty))
}
