// A Session head can be ahead of its durable event prefix. The last hint
// can arrive during either half of an offline read. A separate schedule
// exercises two independently scoped background inventory requests.
module client_session_progress {
  type Progress = {
    op: str, phase: str, through: int, cursor: int, hinted: bool, checkpoints: int,
    retry: bool, other: bool, attempts: int, failedTail: bool,
  }
  var r: Progress
  action init = r' = {
    op: "init", phase: "closed", through: 0, cursor: 0, hinted: false, checkpoints: 0,
    retry: false, other: false, attempts: 0, failedTail: false,
  }

  val reading = r.phase == "checkpoint" or r.phase == "page"
  action open = all {
    r.phase == "closed",
    r' = r.with("op", "open").with("phase", "checkpoint").with("through", 1).with("checkpoints", 1),
  }
  // The outstanding reply still describes through=1 after Central advances.
  action publish = all {
    r.through == 1, reading or r.phase == "ready",
    r' = r.with("op", "publish").with("through", 2),
  }
  action hint = all {
    reading, not(r.hinted),
    r' = r.with("op", "hint").with("hinted", true),
  }
  action checkpoint = all {
    r.phase == "checkpoint",
    r' = r.with("op", "checkpoint").with("phase", "page"),
  }
  action page = all {
    r.phase == "page",
    r' = r.with("op", "page").with("phase", "ready")
      .with("cursor", if (r.hinted) r.through else 1)
      .with("checkpoints", if (r.hinted) r.checkpoints + 1 else r.checkpoints),
  }
  action later = all {
    r.phase == "ready", r.through > r.cursor,
    r' = r.with("op", "later").with("cursor", r.through).with("checkpoints", r.checkpoints + 1),
  }

  // The metadata cut is acknowledged before the last body page returns 503.
  // Only a live reader can retry the page. No new hint is required.
  action failTail = all {
    r.phase == "ready", r.through > r.cursor,
    r' = r.with("op", "failTail").with("phase", "bodyRetry")
      .with("failedTail", true).with("checkpoints", r.checkpoints + 1),
  }
  action retryTail = all {
    r.phase == "bodyRetry",
    r' = r.with("op", "retryTail").with("phase", "ready")
      .with("cursor", r.through).with("checkpoints", r.checkpoints + 1),
  }
  action leave = all {
    r.phase == "bodyRetry",
    r' = r.with("op", "leave").with("phase", "done"),
  }

  action request = all {
    r.phase == "closed",
    r' = r.with("op", "request").with("phase", "pending").with("attempts", 1),
  }
  action failedRead = all {
    r.phase == "pending",
    r' = r.with("op", "fail").with("phase", "failed").with("retry", true),
  }
  action other = all {
    not(r.other), r.phase == "pending" or r.phase == "failed",
    r' = r.with("op", "other").with("other", true),
  }
  // A fresh hint can satisfy the pending retry before its timer fires.
  action recover(early: bool): bool = all {
    r.retry,
    r' = r.with("op", if (early) "fresh" else "timer").with("phase", "recovered")
      .with("retry", false).with("attempts", r.attempts + 1),
  }
  action quiet = all {
    r.phase == "ready" or r.phase == "recovered" or r.phase == "done",
    r' = r.with("op", "quiet").with("phase", "done"),
  }
  action step = any {
    open, publish, hint, checkpoint, page, later, failTail, retryTail, leave,
    request, failedRead, other, recover(true), recover(false), quiet,
  }

  val inv_verified_prefix = r.cursor <= r.through and r.through <= 2
  val inv_final_hint = r.op != "page" or not(r.hinted) or r.cursor == r.through
  val inv_read_budget = r.checkpoints <= (if (r.hinted) 2 else 1) + (if (r.cursor == 2) 1 else 0) + (if (r.failedTail) 1 else 0)
  val inv_body_retry = r.phase != "bodyRetry" or (r.cursor < r.through and not(r.retry))
  val inv_body_repaired = r.op != "retryTail" or (r.cursor == r.through and not(r.retry))
  val inv_scope = r.retry == (r.phase == "failed")
  val inv_recovery = (r.phase != "recovered" or r.attempts == 2) and r.attempts <= 2

  run during_checkpoint = init.then(open).then(publish).then(hint).then(checkpoint).then(page)
    .expect(r.cursor == 2 and r.checkpoints == 2)
  run during_page = init.then(open).then(checkpoint).then(publish).then(hint).then(page)
    .expect(r.cursor == 2 and r.checkpoints == 2)
  run unchanged_progress = init.then(open).then(checkpoint).then(hint).then(page).then(quiet)
    .expect(r.cursor == 1 and r.checkpoints == 2)
  run no_polling = init.then(open).then(checkpoint).then(publish).then(page).then(quiet)
    .expect(r.cursor == 1 and r.checkpoints == 1)
  run after_page = init.then(open).then(checkpoint).then(page).then(publish).then(later)
    .expect(r.cursor == 2 and r.checkpoints == 2)
  run transient_body = init.then(open).then(checkpoint).then(page).then(publish).then(failTail).then(retryTail).then(quiet)
    .expect(r.cursor == 2 and r.checkpoints == 3)
  run leave_before_retry = init.then(open).then(checkpoint).then(page).then(publish).then(failTail).then(leave).then(quiet)
    .expect(r.cursor == 1 and r.checkpoints == 2)
  run unrelated_success = init.then(request).then(failedRead).then(other).then(recover(false))
    .expect(r.other and r.attempts == 2)
  run overlapping_success = init.then(request).then(other).then(failedRead).then(recover(false))
    .expect(r.other and r.attempts == 2)
  run fresh_hint_cancels_retry = init.then(request).then(failedRead).then(recover(true)).then(quiet)
    .expect(not(r.retry) and r.attempts == 2)
}
