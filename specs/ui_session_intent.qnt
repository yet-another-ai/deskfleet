// One mounted Session surface. Selection is reusable across A → B → A.
// A quota decision may open a dialog or write directly. A receipt lookup,
// read-only discovery and a previous metadata update are independent of input.
module ui_session_intent {
  type Intent = {
    op: str, selected: str, epoch: int, owner: str, started: int,
    restore: str, written: str, writtenAt: int,
    discovery: str, lookup: bool, sends: int, dispatched: int,
    metadata: int, trailing: int, published: int,
  }
  var r: Intent
  action init = r' = {
    op: "init", selected: "A", epoch: 0, owner: "", started: -1,
    restore: "idle", written: "", writtenAt: -1, discovery: "idle", lookup: false,
    sends: 0, dispatched: 0, metadata: 0, trailing: 0, published: 0,
  }
  action click = all {
    r.restore == "idle",
    r' = r.with("op", "click").with("owner", r.selected).with("started", r.epoch).with("restore", "checking"),
  }
  action navigate = r' = r.with("op", "navigate").with("epoch", r.epoch + 1)
    .with("selected", if (r.selected == "A") "B" else "A")
    .with("restore", if (r.restore == "confirm") "cancelled" else r.restore)
  action decide(allowed: bool, dialog: bool): bool = all {
    r.restore == "checking" or (r.restore == "confirm" and not(dialog)),
    val decision = r.with("op", "decide")
    r' = if (r.started != r.epoch or not(allowed)) decision.with("restore", "cancelled")
      else if (dialog) decision.with("restore", "confirm")
      else decision.with("restore", "sent").with("written", r.owner).with("writtenAt", r.epoch),
  }
  // The following operations belong to a fixed independent composer.
  action configure(mode: str): bool = r' = r.with("op", "configure").with("discovery", mode)
  action query = r' = r.with("op", "query").with("lookup", not(r.lookup))
  action submit = {
    val n = r.sends + 1
    val attempt = r.with("op", "submit").with("dispatched", r.sends)
    r' = if (r.discovery == "edit") attempt
      else if (r.metadata == 0) attempt.with("sends", n).with("metadata", n)
      else attempt.with("sends", n).with("trailing", n)
  }
  action finish(ok: bool): bool = all {
    r.metadata > 0,
    r' = r.with("op", if (ok) "publish" else "fail")
      .with("published", if (ok and r.trailing == 0) r.metadata else r.published)
      .with("metadata", r.trailing).with("trailing", 0),
  }
  action step = any {
    click, navigate, decide(true, false), decide(true, true), decide(false, false),
    configure("read"), configure("readSaved"), configure("edit"), configure("idle"), query, submit, finish(true), finish(false),
  }
  val inv_same_target = r.written == "" or (r.owner == r.written and r.started == r.writtenAt)
  val inv_dialog_owned = r.restore != "confirm" or (r.selected == r.owner and r.started == r.epoch)
  val inv_send_independent = r.op != "submit" or r.sends == r.dispatched + (if (r.discovery == "edit") 0 else 1)
  val inv_last_active = r.published <= r.sends and
    (r.trailing == 0 or (r.metadata > 0 and r.metadata < r.trailing and r.trailing == r.sends))
  val inv_latest_published = r.op != "publish" or r.metadata > 0 or r.published == r.sends

  run quota_aba = init.then(click).then(navigate).then(navigate).then(decide(true, false)).expect(r.written == "")
  run dismiss_confirmation = init.then(click).then(decide(true, true)).then(navigate).expect(r.restore == "cancelled")
  run quota_unchanged = init.then(click).then(decide(true, false)).expect(r.written == "A")
  run check_during_discovery = init.then(configure("read")).then(query).then(submit).expect(r.sends == 1)
  run saved_draft_during_discovery = init.then(configure("readSaved")).then(submit).expect(r.sends == 1)
  run confirmed_selection = init.then(configure("edit")).then(submit).then(configure("idle")).then(submit).expect(r.sends == 1)
  run metadata_coalesces = init.then(submit).then(submit).then(submit).then(finish(false)).then(finish(true))
    .expect(r.sends == 3 and r.published == 3)
}
