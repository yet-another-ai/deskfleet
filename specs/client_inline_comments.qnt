// Two owners reuse Session 1. Replay for registered and local-only Machines.
// A composer may switch owners while a peer's storage event is in flight.
// Each owner has one thread with a distinct body for each author.
// The empty string denotes no pending draft.
module client_inline_comments {
  type State = {
    op: str, owner: str, visible: str, a: str, b: str,
    eventOwner: str, snapshot: str,
  }
  var r: State
  action init = r' = { op: "init", owner: "a", visible: "", a: "", b: "", eventOwner: "", snapshot: "" }

  pure def stored(s: State, id: str): str = if (id == "a") s.a else s.b
  pure def save(s: State, body: str): State =
    if (s.owner == "a") s.with("a", body) else s.with("b", body)
  pure def localBody(id: str): str = if (id == "a") "local-a" else "local-b"
  pure def own(id: str, body: str): bool = body == "" or body == id or body == localBody(id)

  action switchOwner = {
    val id = if (r.owner == "a") "b" else "a"
    r' = r.with("op", "switch").with("owner", id).with("visible", stored(r, id))
  }
  action reload = r' = r.with("op", "reload").with("visible", stored(r, r.owner))
  action edit = {
    val body = localBody(r.owner)
    r' = save(r.with("op", "edit").with("visible", body), body)
  }
  action submit = all {
    r.visible != "",
    r' = save(r.with("op", "submit").with("visible", ""), ""),
  }
  action peer = {
    val body = if (stored(r, r.owner) == "") r.owner else ""
    all {
      r.eventOwner == "",
      r' = save(r.with("op", "peer").with("eventOwner", r.owner).with("snapshot", body), body),
    }
  }
  action deliver = {
    val relevant = r.eventOwner == r.owner and r.snapshot == stored(r, r.owner)
    all {
      r.eventOwner != "",
      r' = r.with("op", "deliver").with("eventOwner", "").with("snapshot", "")
        .with("visible", if (relevant) r.snapshot else r.visible),
    }
  }
  action step = any { switchOwner, reload, edit, submit, peer, deliver }

  val inv_owner = own("a", r.a) and own("b", r.b) and own(r.owner, r.visible)
  val inv_current = r.visible == stored(r, r.owner) or
    (r.eventOwner == r.owner and r.snapshot == stored(r, r.owner))

  run delayedOtherOwner = init.then(peer).then(switchOwner).then(edit).then(deliver)
    .expect(r.visible == "local-b").then(switchOwner).expect(r.visible == "a")
  run staleRemoval = init.then(edit).then(peer).then(edit).then(deliver).expect(r.visible == "local-a")
  run staleSave = init.then(peer).then(reload).then(submit).then(deliver).expect(r.visible == "")
  run peerLifecycle = init.then(peer).then(deliver).expect(r.visible == "a")
    .then(peer).then(deliver).expect(r.visible == "")
}
