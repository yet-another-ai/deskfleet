// Two Sessions sharing a Machine. A route changes the mounted composer, never
// the owner of a pending reference read or input receipt. Each draft revision
// has distinct text. Model one unresolved command per Session, with edits
// allowed while waiting and repeated attempts for the same command.
module client_session_submission {
  type Slot = {
    revision: int, draft: int, preparing: int, pending: int, lost: bool,
    starts: int, failures: int, sent: int, acknowledged: int,
  }
  type Composer = { op: str, selected: str, target: str, a: Slot, b: Slot }
  var r: Composer

  pure val initial = {
    revision: 1, draft: 1, preparing: 0, pending: 0, lost: false,
    starts: 0, failures: 0, sent: 0, acknowledged: 0,
  }
  action init = r' = { op: "init", selected: "a", target: "a", a: initial, b: initial }
  def slot(id: str): Slot = if (id == "a") r.a else r.b
  action publish(id: str, op: str, s: Slot): bool = {
    val updated = r.with("op", op).with("target", id)
    r' = if (id == "a") updated.with("a", s) else updated.with("b", s)
  }
  action navigate = r' = r.with("op", "navigate").with("selected", if (r.selected == "a") "b" else "a")
  action edit = {
    val s = slot(r.selected)
    publish(r.selected, "edit", s.with("revision", s.revision + 1).with("draft", s.revision + 1))
  }
  action send = {
    val s = slot(r.selected)
    all {
      s.draft > 0, s.pending == 0 or s.pending == s.draft,
      // A blocked gesture is still replayed against the real composer.
      publish(r.selected, "send", if (s.preparing > 0 or s.pending > 0) s
        else s.with("preparing", s.draft).with("starts", s.starts + 1)),
    }
  }
  action resolve(id: str, ok: bool): bool = {
    val s = slot(id)
    val cleared = s.with("preparing", 0)
    all {
      s.preparing > 0,
      if (ok) publish(id, "resolve", cleared.with("pending", s.preparing).with("sent", s.sent + 1))
      else publish(id, "fail", cleared.with("failures", s.failures + 1)),
    }
  }
  action lose(id: str): bool = all {
    slot(id).pending > 0, not(slot(id).lost),
    publish(id, "lose", slot(id).with("lost", true)),
  }
  action acknowledge(id: str): bool = {
    val s = slot(id)
    all {
      s.pending > 0,
      publish(id, if (s.lost) "check" else "ack", s.with("pending", 0).with("lost", false)
        .with("acknowledged", s.pending).with("draft", if (s.draft == s.pending) 0 else s.draft)),
    }
  }
  action settle(id: str): bool = any { resolve(id, true), resolve(id, false), lose(id), acknowledge(id) }
  action step = any { navigate, edit, send, settle("a"), settle("b") }

  pure def ownership(s: Slot): bool = and {
    s.starts == s.failures + s.sent + (if (s.preparing > 0) 1 else 0),
    s.preparing == 0 or (s.pending == 0 and s.preparing > s.acknowledged),
    s.pending == 0 or s.pending > s.acknowledged,
    not(s.lost) or s.pending > 0,
  }
  pure def preserved(s: Slot): bool =
    s.draft == (if (s.revision == s.acknowledged) 0 else s.revision)
  val inv_one_owner = ownership(r.a) and ownership(r.b)
  val inv_only_clear_submitted_draft = preserved(r.a) and preserved(r.b)

  run remount_while_preparing = init.then(send).then(navigate).then(navigate).then(send)
    .then(resolve("a", true)).then(send).expect(r.a.starts == 1 and r.a.sent == 1)
  run independent_sessions = init.then(send).then(navigate).then(send)
    .then(resolve("b", true)).then(acknowledge("b")).expect(r.a.preparing == 1 and r.b.draft == 0)
  run failed_resolution_releases = init.then(send).then(resolve("a", false)).then(send)
    .then(resolve("a", true)).then(acknowledge("a")).expect(r.a.sent == 1 and r.a.draft == 0)
  run edit_during_resolution = init.then(send).then(edit).then(resolve("a", true))
    .then(acknowledge("a")).expect(r.a.draft == 2)
  run lost_reply_reuses_identity = init.then(send).then(resolve("a", true)).then(lose("a"))
    .then(send).then(edit).then(acknowledge("a")).expect(r.a.sent == 1 and r.a.draft == 2)
}
