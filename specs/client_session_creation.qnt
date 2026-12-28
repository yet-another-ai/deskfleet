// One ready Session, a required registration and an independent navigation.
// A background receipt lookup can lose its route while the prompt is in flight.
module client_session_creation {
  type Creation = {
    op: str, phase: str, source: str, moved: str, route: str, draftUpload: str, creates: int, submits: int, confirmed: bool,
    lookup: str, error: bool,
  }
  var r: Creation
  action init = r' = {
    op: "init", phase: "idle", source: "original", moved: "", route: "idle", draftUpload: "staged", creates: 0, submits: 0, confirmed: false,
    lookup: "idle", error: false,
  }
  action send = all {
    r.phase == "idle" or r.phase == "creating" or r.phase == "registering",
    val attempt = r.with("op", "send")
    r' = if (r.phase == "idle") attempt.with("phase", "creating").with("creates", r.creates + 1) else attempt,
  }
  action created = all {
    r.phase == "creating",
    r' = r.with("op", "created").with("phase", "registering"),
  }
  action edit = all {
    r.phase != "idle",
    r' = r.with("op", "edit").with("source", "newer"),
  }
  action register = all {
    r.phase == "registering",
    r' = r.with("op", "register").with("phase", "pending").with("route", "navigating")
      .with("source", if (r.source == "original") "" else r.source).with("submits", r.submits + 1),
  }
  action navigate(ok: bool): bool = all {
    r.route == "navigating",
    r' = r.with("op", if (ok) "arrive" else "abort").with("route", if (ok) "ready" else "rejected"),
  }
  action lookup = all {
    r.phase == "pending", not(r.confirmed), r.lookup == "idle",
    r' = r.with("op", "lookup").with("lookup", "reading"),
  }
  action offline = all {
    r.lookup == "reading",
    r' = r.with("op", "offline").with("lookup", "unavailable"),
  }
  action confirm = all {
    r.phase == "pending", not(r.confirmed),
    r' = r.with("op", "confirm").with("confirmed", true),
  }
  action result(ok: bool): bool = all {
    r.phase == "pending",
    val delivered = ok or r.confirmed
    r' = r.with("op", if (ok) "ack" else "fail")
      .with("error", not(delivered))
      .with("phase", if (delivered) "done" else "failed").with("moved", if (delivered) "" else "original")
      .with("draftUpload", if (delivered) "staged" else "invalidated"),
  }
  action step = any { send, created, edit, register, navigate(true), navigate(false), lookup, offline, confirm, result(true), result(false) }
  val inv_delivery_error = r.error == (r.phase == "failed")
  val inv_no_resurrection = not(r.confirmed) or r.moved == ""
  val inv_single_create = r.creates <= 1 and r.submits <= r.creates
  val inv_independent_send = r.submits == (if (r.route == "idle") 0 else 1)
  val inv_recovery = (r.phase == "failed") == (r.moved == "original")
  val inv_draft_upload_invalidated = (r.phase == "failed") == (r.draftUpload == "invalidated")
  val inv_source = r.source == "newer" or r.source == (if (r.route == "idle") "original" else "")

  run navigation_failure = init.then(send).then(created).then(register).then(navigate(false)).then(result(true))
    .expect(r.submits == 1 and r.route == "rejected")
  run delivery_failure = init.then(send).then(created).then(edit).then(register).then(result(false))
    .expect(r.source == "newer" and r.moved == "original" and r.draftUpload == "invalidated")
  run repeated_click = init.then(send).then(send).then(created).then(send).then(register)
    .expect(r.creates == 1 and r.submits == 1 and r.route == "navigating")
  run receipt_beats_lost_reply = init.then(send).then(created).then(register).then(navigate(true)).then(confirm).then(result(false))
    .expect(r.phase == "done" and r.moved == "" and r.draftUpload == "staged" and r.submits == 1)
  run lookup_loses_route = init.then(send).then(created).then(register).then(lookup).then(offline)
    .expect(r.phase == "pending" and not(r.error)).then(result(true))
    .expect(r.phase == "done" and r.submits == 1)
  run late_lookup_failure = init.then(send).then(created).then(register).then(lookup).then(result(false)).then(offline)
    .expect(r.error and r.moved == "original")
}
