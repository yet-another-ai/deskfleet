// Two repository selections, fenced stage/commit/push and pull/discard/abort
// intents, active-operation gating, and one expanded diff.
module ui_git {
  type State = {
    op: str, selected: str, epoch: int, target: str, owner: int, phase: str,
    checkout: int, expected: int, committed: int, pushed: int,
    activeOp: bool, lastWrite: str, writeEpoch: int, logPending: bool,
    status: int, diff: int, dirty: bool,
  }
  var r: State
  action init = r' = {
    op: "init", selected: "A", epoch: 0, target: "", owner: -1, phase: "idle",
    checkout: 0, expected: -1, committed: -1, pushed: -1,
    activeOp: false, lastWrite: "", writeEpoch: -1, logPending: true,
    status: 0, diff: -1, dirty: false,
  }
  action start = all {
    r.phase == "idle",
    not(r.activeOp),
    r' = r.with("op", "start").with("target", r.selected).with("owner", r.epoch)
      .with("expected", r.checkout).with("lastWrite", "").with("writeEpoch", -1)
      .with("phase", "trust"),
  }
  action startPull = all {
    r.phase == "idle",
    not(r.activeOp),
    r' = r.with("op", "startPull").with("target", r.selected).with("owner", r.epoch)
      .with("expected", r.checkout).with("lastWrite", "").with("writeEpoch", r.epoch)
      .with("phase", "pull"),
  }
  action startDiscard = all {
    r.phase == "idle",
    r' = r.with("op", "startDiscard").with("target", r.selected).with("owner", r.epoch)
      .with("expected", r.checkout).with("lastWrite", "").with("writeEpoch", -1)
      .with("phase", "discard"),
  }
  action startAbort = all {
    r.phase == "idle",
    r.activeOp,
    r' = r.with("op", "startAbort").with("target", r.selected).with("owner", r.epoch)
      .with("expected", r.checkout).with("lastWrite", "").with("writeEpoch", -1)
      .with("phase", "abort"),
  }
  action navigate = r' = r.with("op", "navigate")
    .with("selected", if (r.selected == "A") "B" else "A")
    .with("epoch", r.epoch + 1).with("diff", -1).with("dirty", false)
  action moveHead = r' = r.with("op", "moveHead").with("checkout", r.checkout + 1)
  action enterOp = all {
    not(r.activeOp),
    r.diff == -1,
    r' = r.with("op", "enterOp").with("activeOp", true),
  }
  // Dialog confirmations and follow-up commands require the original selection
  // epoch; the daemon serialized queue rechecks expectedCheckout and activeOp.
  action advance = all {
    Set("trust", "stage", "commit", "pull", "discard", "abort").contains(r.phase),
    val sent = r.with("op", "advance").with("lastWrite", r.target)
      .with("writeEpoch", if (r.phase == "pull") r.writeEpoch else r.epoch)
    val staleOwner = r.phase != "pull" and r.owner != r.epoch
    val staleCheckout = r.expected != r.checkout
    val blockedByOp = Set("trust", "stage", "pull").contains(r.phase) and r.activeOp
    r' = if (staleOwner or staleCheckout or blockedByOp) r.with("op", "advance").with("phase", "stopped")
      else if (r.phase == "trust") sent.with("phase", "stage")
      else if (r.phase == "stage") sent.with("phase", "commit").with("committed", r.checkout + 1)
        .with("checkout", r.checkout + 1).with("expected", r.checkout + 1)
      else if (r.phase == "commit") sent.with("phase", "done").with("pushed", r.checkout)
        .with("diff", -1).with("dirty", false)
      else if (r.phase == "pull") sent.with("phase", "idle").with("checkout", r.checkout + 1)
      else if (r.phase == "discard") sent.with("phase", "idle")
      else sent.with("phase", "idle").with("activeOp", false),
  }
  action logResult = r' = r.with("op", "logResult").with("logPending", false)
  // One card read and at most one pending follow-up may span any
  // number of status publications.
  action statusResult = r' = r.with("op", "statusResult").with("status", r.status + 1)
    .with("diff", if (r.diff == -1) r.status + 1 else r.diff).with("dirty", r.diff != -1)
  action diffResult = all {
    r.diff != -1,
    r' = r.with("op", "diffResult").with("diff", if (r.dirty) r.status else -1).with("dirty", false),
  }
  action step = any {
    start, startPull, startDiscard, startAbort,
    navigate, moveHead, enterOp,
    advance, logResult, statusResult, diffResult,
  }

  val inv_write_owner = r.lastWrite == "" or (r.lastWrite == r.target and r.owner == r.writeEpoch)
  val inv_confirmed_tip = r.pushed == -1 or (r.pushed == r.committed and r.committed > 0)
  val inv_refresh = r.dirty == (r.diff >= 0 and r.diff < r.status)
  val inv_complete = (r.phase == "done") == (r.pushed >= 0)

  run merge_during_trust = init.then(start).then(enterOp).then(advance)
    .expect(r.phase == "stopped" and r.lastWrite == "")
  run merge_after_stage = init.then(start).then(advance).then(enterOp).then(advance)
    .expect(r.phase == "stopped" and r.committed == -1)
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
  run switch_during_discard_confirm = init.then(startDiscard).then(navigate).then(advance)
    .expect(r.phase == "stopped" and r.lastWrite == "")
  run pull_fenced_on_moved_head = init.then(startPull).then(moveHead).then(advance)
    .expect(r.phase == "stopped" and r.checkout == 1 and r.lastWrite == "")
  run abort_clears_operation = init.then(enterOp).then(startAbort).then(advance)
    .expect(r.phase == "idle" and not(r.activeOp) and r.lastWrite == "A")
  run slow_diff = init.then(statusResult).then(statusResult).then(statusResult)
    .expect(r.status == 3 and r.diff == 1).then(diffResult).expect(r.diff == 3 and not(r.dirty))
}
