// A connected reader has a contiguous authoritative tail 91..96. A previous
// backlog reply was lost. One older page is available from the daemon.
// The cache can stall or fail after the verified page arrives.
module client_session_dependencies {
  type Reader = {
    op: str, receipt: str, draft: str, first: int, cache: str,
    event: bool, publications: int,
  }
  var r: Reader
  action init = r' = {
    op: "init", receipt: "waiting", draft: "original", first: 91,
    cache: "idle", event: false, publications: 0,
  }
  action edit = all {
    r.draft != "new",
    r' = r.with("op", "edit").with("draft", "new"),
  }
  action settle(ok: bool): bool = all {
    r.receipt == "waiting",
    r' = r.with("op", if (ok) "ack" else "timeout")
      .with("receipt", if (ok) "complete" else "unknown")
      .with("draft", if (ok and r.draft == "original") "" else r.draft),
  }
  action notified = all {
    not(r.event),
    r' = r.with("op", "notified").with("event", true)
      .with("draft", if (r.draft == "original") "" else r.draft),
  }
  action wheel = all {
    r.cache == "idle",
    r' = r.with("op", "wheel").with("cache", "saving")
      .with("first", 79).with("publications", r.publications + 1),
  }
  action persist(ok: bool): bool = all {
    r.cache == "saving",
    r' = r.with("op", if (ok) "saved" else "quota")
      .with("cache", if (ok) "done" else "failed"),
  }
  action step = any {
    edit, notified, settle(true), settle(false), wheel, persist(true), persist(false),
    all { r.receipt != "waiting", r.cache != "idle", r' = r.with("op", "idle") },
  }
  val settled = r.event or r.receipt == "complete"
  val inv_draft_owned = (r.draft != "" or settled) and (not(settled) or r.draft != "original")
  val inv_published_once = if (r.cache == "idle") r.first == 91 and r.publications == 0
    else r.first == 79 and r.publications == 1

  run scroll_during_lookup = init.then(wheel).then(settle(false)).then(persist(true))
    .expect(r.first == 79 and r.receipt == "unknown")
  run event_before_timeout = init.then(notified).then(settle(false)).then(wheel)
    .expect(settled and r.first == 79 and r.draft == "")
  run quota_after_receipt = init.then(edit).then(settle(true)).then(wheel).then(persist(false))
    .expect(r.first == 79 and r.draft == "new")
  run lookup_timeout_before_scroll = init.then(settle(false)).then(wheel)
    .expect(r.first == 79 and r.receipt == "unknown")
}
