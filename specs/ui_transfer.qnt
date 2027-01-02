// One pane navigating between two directories and a serial queue of two jobs.
// "finish" invalidates the destination only. One read owns publication.
module ui_transfer {
  type State = {
    epoch: int, destination: str, visible: str, selection: str,
    read: str, dirty: bool, oldRead: bool, publications: int, pending: Set[str],
    a: str, b: str, attempt: int,
  }
  var r: State
  action init = r' = {
    epoch: 0, destination: "A", visible: "A", selection: "A",
    read: "idle", dirty: false, oldRead: false, publications: 0, pending: Set(),
    a: "running", b: "queued", attempt: 1,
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
  // Only A owns a receiver initially. B cannot start until A releases it.
  def settleA(outcome: str): State = r.with("a", outcome)
    .with("b", if (r.b == "queued") "running" else r.b)
  action cancelA = all {
    Set("running", "publishing", "aborting").contains(r.a),
    r' = r.with("a", if (r.a == "publishing") "cancelling" else "cleanup"),
  }
  action cancelB = all { r.b == "queued", r' = r.with("b", "cancelled") }
  action completeB = all {
    r.b == "running",
    r' = r.with("b", "complete").with("a", if (r.a == "queued") "ask" else r.a),
  }
  action cleaned = all {
    Set("cleanup", "aborting").contains(r.a),
    r' = settleA(if (r.a == "cleanup") "cancelled" else "unknown"),
  }
  action commit = all { r.a == "running", r' = r.with("a", "publishing") }
  action reply(ok: bool): bool = all {
    Set("publishing", "cancelling").contains(r.a),
    r' = if (ok) settleA("complete")
      else r.with("a", if (r.a == "cancelling") "cleanup" else "aborting"),
  }
  // Model admission after cleanup. Plain retries must recheck the destination.
  action retry = all {
    Set("cancelled", "unknown").contains(r.a),
    r' = r.with("attempt", r.attempt + 1).with("a", if (r.b == "running") "queued" else "ask"),
  }
  action step = any {
    navigate, finish("A"), finish("B"), finish("otherGrant:B"), publish, revoke, late,
    cancelA, cancelB, completeB, cleaned, commit, reply(true), reply(false), retry,
  }
  val inv_navigation = r.visible == "" or r.visible == r.destination
  val inv_keep_selection = r.selection == (if (r.destination == "A") "A" else "")
  val inv_revoked = r.epoch == 0 or (r.read == "idle" and r.visible == "" and r.destination == "")
  val inv_dirty = not(r.dirty) or r.read != "idle"
  val inv_pending = r.read == "navigation" or r.pending == Set()
  val inv_recheck = r.attempt == 1 or Set("queued", "ask").contains(r.a)
  val inv_serial = r.b != "running" or Set("complete", "cancelled", "unknown", "queued").contains(r.a)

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
    .expect(r.a == "cleanup" and r.b == "cancelled").then(cleaned).then(retry)
    .expect(r.attempt == 2 and r.a == "ask" and r.b == "cancelled")
  run commit_wins_cancel = init.then(commit).then(cancelA)
    .expect(r.a == "cancelling" and r.b == "queued").then(reply(true))
    .expect(r.a == "complete" and r.b == "running")
  run cancelled_publication = init.then(commit).then(cancelA).then(reply(false))
    .expect(r.a == "cleanup" and r.b == "queued").then(cleaned)
    .expect(r.a == "cancelled" and r.b == "running")
  run uncertain_commit = init.then(commit).then(reply(false)).then(cleaned).then(retry)
    .expect(r.a == "queued" and r.b == "running").then(completeB)
    .expect(r.a == "ask" and r.attempt == 2)
  run cancel_during_abort = init.then(commit).then(reply(false)).then(cancelA).then(cleaned)
    .expect(r.a == "cancelled").then(retry).then(completeB)
    .expect(r.a == "ask" and r.attempt == 2)
}
