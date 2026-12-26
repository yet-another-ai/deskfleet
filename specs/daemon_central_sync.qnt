// An admitted Session, a new Session, a catalog and a stalled history POST.
// Each write includes one normal scheduling window. A metadata POST can
// be held across more writes, independently of the history request.
module daemon_central_sync {
  type Sync = {
    op: str, catalog: int, published: int, session: int, head: int,
    held: str, sent: int, retrying: str, historyFailed: bool, uploads: int,
    admission: int, newHead: bool,
  }
  var r: Sync

  action init = r' = {
    op: "init", catalog: 0, published: 0, session: 1, head: 1,
    held: "", sent: 0, retrying: "", historyFailed: false, uploads: 1,
    admission: 0, newHead: false,
  }

  action write(lane: str, hold: bool): bool = all {
    r.admission == 0 or r.newHead or r.held == "catalog",
    not(hold) or (r.held == "" and r.retrying == ""),
    val version = if (lane == "catalog") r.catalog + 1 else r.session + 1
    val visible = not(hold) and r.held != lane
    val changed = if (lane == "catalog")
      r.with("catalog", version).with("published", if (visible) version else r.published)
    else r.with("session", version).with("head", if (visible) version else r.head)
    r' = changed.with("op", lane).with("held", if (hold) lane else r.held)
      .with("sent", if (hold) version else r.sent)
      .with("retrying", if (r.retrying == lane) "" else r.retrying),
  }

  // Keep the history POST outstanding throughout admission. An existing
  // catalog request cannot include this ID. Otherwise hold the first one
  // that does include it. Admission records the first eligible version.
  action create = all {
    r.admission == 0, not(r.historyFailed), r.retrying == "", r.held != "session",
    r' = r.with("op", "create").with("admission", r.catalog + 1)
      .with("catalog", r.catalog + 1).with("held", "catalog")
      .with("sent", if (r.held == "catalog") r.sent else r.catalog + 1),
  }

  // An older completion never consumes a newer change. Only an unchanged
  // failed snapshot has to wait for the retry deadline.
  action finish(ok: bool): bool = all {
    r.held != "",
    val current = if (r.held == "catalog") r.catalog else r.session
    val retry = not(ok) and r.sent == current
    r' = r.with("op", if (ok) "accept" else "reject").with("held", "").with("sent", 0)
      .with("retrying", if (retry) r.held else "")
      .with("published", if (r.held == "catalog" and not(retry)) current else r.published)
      .with("newHead", r.newHead or (r.admission > 0 and r.held == "catalog" and not(retry)))
      .with("head", if (r.held == "session" and not(retry)) current else r.head),
  }
  action lose_history = all {
    not(r.historyFailed), r.admission == 0,
    r' = r.with("op", "lose_history").with("historyFailed", true),
  }
  action retry = all {
    r.retrying != "" or r.historyFailed,
    r' = r.with("op", "retry").with("retrying", "").with("historyFailed", false)
      .with("uploads", if (r.historyFailed) r.uploads + 1 else r.uploads)
      .with("published", if (r.retrying == "catalog") r.catalog else r.published)
      .with("newHead", r.newHead or (r.admission > 0 and r.retrying == "catalog"))
      .with("head", if (r.retrying == "session") r.session else r.head),
  }
  action step = any {
    write("catalog", false), write("session", false), write("catalog", true), write("session", true),
    create, finish(true), finish(false), lose_history, retry,
  }

  val inv_ordered = r.head <= r.session and r.published <= r.catalog
  val inv_membership = not(r.newHead) or (r.admission > 0 and r.published >= r.admission)
  val inv_admission_progress = r.admission == 0 or r.held == "catalog" or r.retrying == "catalog" or r.newHead
  val inv_catalog_independent = r.held == "catalog" or r.retrying == "catalog" or r.published == r.catalog
  val inv_head_independent = r.held == "session" or r.retrying == "session" or r.head == r.session
  val inv_retry_latest = r.retrying == "" or
    (r.retrying == "catalog" and r.catalog == r.published + 1) or
    (r.retrying == "session" and r.session == r.head + 1)

  run stalled_history = init.then(write("session", false)).then(write("catalog", false))
    .expect(r.head == 2 and r.published == 1 and r.uploads == 1)
  run stale_inventory = init.then(write("catalog", true)).then(create).then(write("session", false))
    .expect(not(r.newHead) and r.head == 2).then(finish(true)).expect(r.newHead and r.published == 2)
  run failed_old_inventory = init.then(write("catalog", true)).then(create)
    .expect(not(r.newHead)).then(finish(false)).expect(r.newHead and r.published == 2)
  run failed_admission = init.then(create).then(finish(false)).expect(not(r.newHead))
    .then(retry).expect(r.newHead and r.published == 1)
  run superseded_catalog_failure = init.then(write("catalog", true)).then(write("session", false))
    .then(write("catalog", false)).then(finish(false)).expect(r.published == 2 and r.head == 2)
  run new_head_during_backoff = init.then(write("session", true)).then(finish(false))
    .then(write("session", false)).expect(r.head == 3)
  run old_ack = init.then(write("session", true)).then(write("session", false))
    .then(finish(true)).expect(r.head == 3)
  run independent_retries = init.then(write("catalog", true)).then(lose_history).then(finish(false))
    .then(write("session", false)).expect(r.head == 2 and r.published == 0)
    .then(retry).expect(r.published == 1 and r.uploads == 2)
}
