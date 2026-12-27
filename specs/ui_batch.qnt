// Registration-owned imports use normalized paths. Terminal close uses
// captured tab IDs. The retained and ACP tabs are never eligible.
module ui_batch {
  type State = {
    mounted: bool, dialog: bool, kind: str, queue: Set[str], running: Set[str],
    done: Set[str], failed: Set[str], committed: Set[str], duplicate: bool,
    dispatched: int, atExit: int, read: int, dirty: bool, saved: int, visible: int,
  }
  var r: State
  pure val paths = Set("a", "b", "c", "d")
  pure val protectedTabs = Set("keep", "acp")
  val limit = if (r.kind == "import") 2 else 3
  action init = r' = {
    mounted: true, dialog: true, kind: "", queue: Set(), running: Set(),
    done: Set(), failed: Set(), committed: Set(), duplicate: false,
    dispatched: 0, atExit: -1, read: -1, dirty: false, saved: 0, visible: 0,
  }
  action capture(kind: str): bool = all {
    r.mounted, r.kind == "",
    val targets = if (kind == "close") paths.union(protectedTabs).exclude(protectedTabs)
      else paths.union(Set("a"))
    r' = r.with("kind", kind).with("queue", targets),
  }
  action dismiss = all { r.mounted, r' = r.with("dialog", not(r.dialog)) }
  action dispatch(id: str): bool = all {
    r.mounted, r.queue.contains(id), r.running.size() < limit,
    r' = r.with("running", r.running.union(Set(id))).with("queue", r.queue.exclude(Set(id)))
      .with("dispatched", r.dispatched + 1).with("duplicate", r.duplicate or r.committed.contains(id)),
  }
  action finish(id: str, result: str): bool = all {
    r.running.contains(id),
    val done = r.with("running", r.running.exclude(Set(id)))
      .with("committed", if (result == "failed") r.committed else r.committed.union(Set(id)))
    r' = if (result == "ok") done.with("done", r.done.union(Set(id)))
      else done.with("failed", r.failed.union(Set(id))),
  }
  // A lost acknowledgement is indistinguishable from a failed create.
  // Re-read before requeueing. A live match resolves without another write.
  action recheck = all {
    r.mounted, r.dialog, r.kind == "import", r.failed.size() > 0,
    r.queue.size() == 0, r.running.size() == 0,
    r' = r.with("queue", r.failed.exclude(r.committed)).with("failed", Set())
      .with("done", r.done.union(r.failed.intersect(r.committed))),
  }
  // The editor merges the confirmed provider immediately. Hints coalesce
  // into one more list read, which can fail without rolling back that merge.
  action hint = all {
    r.mounted,
    r' = if (r.read < 0) r.with("read", r.saved) else r.with("dirty", true),
  }
  action save = all {
    r.mounted,
    val version = r.saved + 1
    r' = r.with("saved", version).with("visible", version)
      .with("read", if (r.read < 0) version else r.read).with("dirty", r.read >= 0),
  }
  action reply(ok: bool): bool = all {
    r.read >= 0,
    r' = r.with("visible", if (ok and r.mounted and not(r.dirty)) r.read else r.visible)
      .with("read", if (r.dirty and r.mounted) r.saved else -1).with("dirty", false),
  }
  action leave = r' = r.with("mounted", false).with("dialog", false)
    .with("visible", 0).with("atExit", r.dispatched)
  action step = any {
    capture("import"), capture("close"), dismiss, recheck, leave, hint, save, reply(true), reply(false),
    nondet id = paths.oneOf()
    nondet result = Set("ok", "failed", "lost").oneOf()
    any { dispatch(id), finish(id, result) },
  }

  val inv_limit = r.running.size() <= limit
  val inv_captured = r.kind == "" or (r.queue.union(r.running).union(r.failed).union(r.done) == paths
    and r.queue.size() + r.running.size() + r.done.size() + r.failed.size() == 4)
  val inv_commit = not(r.duplicate) and r.done.exclude(r.committed).size() == 0
  val inv_scope = r.mounted or (r.dispatched == r.atExit and r.visible == 0)
  val inv_provider = not(r.mounted) or r.visible == r.saved

  run lost_import = init.then(capture("import")).then(dispatch("a")).then(dismiss).then(dispatch("b"))
    .then(finish("b", "ok")).expect(r.done == Set("b") and r.running == Set("a"))
    .then(finish("a", "lost")).then(dispatch("c")).then(dispatch("d"))
    .then(finish("d", "failed")).then(finish("c", "ok")).then(dismiss).then(recheck)
    .expect(r.done == Set("a", "b", "c") and r.queue == Set("d") and r.dispatched == 4)
  run independent_close = init.then(capture("close")).then(dispatch("a")).then(dispatch("b"))
    .then(dispatch("c")).then(finish("b", "ok")).then(dispatch("d")).then(finish("d", "failed"))
    .expect(r.running == Set("a", "c") and r.done == Set("b") and r.failed == Set("d"))
  run scope_exit = init.then(capture("import")).then(dispatch("a")).then(leave).then(finish("a", "ok"))
    .expect(r.dispatched == 1 and r.running == Set())
  run retained_save = init.then(hint).then(hint).then(save).then(reply(true))
    .expect(r.visible == 1 and r.read == 1).then(reply(false)).expect(r.visible == 1)
  run old_list = init.then(save).then(leave).then(reply(true)).expect(r.visible == 0)
}
