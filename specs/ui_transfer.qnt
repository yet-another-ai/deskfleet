// One pane navigating between two directories and two independent jobs.
// "finish" invalidates the destination only. One read owns publication.
module ui_transfer {
  type State = {
    epoch: int, destination: str, visible: str, selection: str,
    read: str, dirty: bool, oldRead: bool, publications: int, pending: Set[str],
    a: str, b: str, attempt: int, conflict: bool,
  }
  var r: State
  action init = r' = {
    epoch: 0, destination: "A", visible: "A", selection: "A",
    read: "idle", dirty: false, oldRead: false, publications: 0, pending: Set(),
    a: "running", b: "running", attempt: 1, conflict: false,
  }
  action navigate = all {
    r.destination == "A",
    r' = r.with("destination", "B").with("visible", "").with("selection", "")
      .with("read", "navigation").with("oldRead", r.read != "idle").with("dirty", false),
  }
  // A and B denote scoped directory keys. During navigation only the
  // eventual listing knows which grant and canonical path will be returned.
  action finish(key: str): bool = {
    r' = if (r.read == "navigation") r.with("pending", r.pending.union(Set(key)))
      else if (r.destination != key) r
      else if (r.read == "idle") r.with("read", "refresh")
      else r.with("dirty", true)
  }
  action publish = all {
    r.read != "idle",
    val refresh = r.dirty or r.pending.contains(r.destination)
    r' = r.with("visible", r.destination).with("publications", r.publications + 1)
      .with("read", if (refresh) "refresh" else "idle").with("dirty", false).with("pending", Set()),
  }
  action revoke = r' = r.with("epoch", r.epoch + 1).with("oldRead", r.oldRead or r.read != "idle")
    .with("read", "idle").with("visible", "").with("selection", "").with("destination", "").with("dirty", false).with("pending", Set())
  action late = all { r.oldRead, r' = r.with("oldRead", false) }
  action cancelA = all { Set("running", "aborting").contains(r.a), r' = r.with("a", "cleanup") }
  action cancelB = all { r.b == "running", r' = r.with("b", "cleanup") }
  action cleaned = all {
    Set("cleanup", "aborting").contains(r.a),
    r' = r.with("a", if (r.a == "cleanup") "cancelled" else "unknown"),
  }
  action commit = all { r.a == "running", r' = r.with("a", "publishing") }
  action reply(ok: bool): bool = all {
    r.a == "publishing",
    r' = r.with("a", if (ok) "complete" else "aborting").with("conflict", not(ok)),
  }
  action retry = all {
    Set("cancelled", "unknown").contains(r.a),
    r' = r.with("attempt", r.attempt + 1).with("a", if (r.conflict) "ask" else "running"),
  }
  action step = any {
    navigate, finish("A"), finish("B"), finish("otherGrant:B"), publish, revoke, late,
    cancelA, cancelB, cleaned, commit, reply(true), reply(false), retry,
  }
  val inv_navigation = r.visible == "" or r.visible == r.destination
  val inv_keep_selection = r.selection == (if (r.destination == "A") "A" else "")
  val inv_revoked = r.epoch == 0 or (r.read == "idle" and r.visible == "" and r.destination == "")
  val inv_dirty = not(r.dirty) or r.read != "idle"
  val inv_pending = r.read == "navigation" or r.pending == Set()
  val inv_recheck = not(r.conflict) or Set("aborting", "cleanup", "cancelled", "unknown", "ask").contains(r.a)

  run stale_refresh = init.then(finish("A")).then(navigate).then(finish("A")).then(publish).then(late)
    .expect(r.visible == "B" and r.publications == 1)
  run dirty_navigation = init.then(navigate).then(finish("B")).then(finish("B")).then(publish)
    .expect(r.visible == "B" and r.read == "refresh").then(publish).expect(r.read == "idle")
  run grant_resolution = init.then(navigate).then(finish("B")).then(finish("otherGrant:B")).then(publish)
    .expect(r.visible == "B" and r.read == "refresh")
  run unrelated_grant = init.then(navigate).then(finish("otherGrant:B")).then(publish)
    .expect(r.visible == "B" and r.read == "idle")
  run revoked_read = init.then(finish("A")).then(revoke).then(late)
    .expect(r.visible == "" and r.publications == 0)
  run independent_cancel = init.then(cancelA).then(cancelB)
    .expect(r.a == "cleanup" and r.b == "cleanup").then(cleaned).then(retry)
    .expect(r.attempt == 2 and r.b == "cleanup")
  run uncertain_commit = init.then(commit).then(reply(false)).then(cleaned).then(retry)
    .expect(r.a == "ask" and r.attempt == 2)
  run cancel_during_abort = init.then(commit).then(reply(false)).then(cancelA).then(cleaned)
    .expect(r.a == "cancelled").then(retry)
    .expect(r.a == "ask" and r.attempt == 2)
}
