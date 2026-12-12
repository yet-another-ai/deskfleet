// One Agent or Terminal WebRTC channel, two successive connection attempts.
// Prepare and offer may return after retirement. "closes" counts requests to
// release an attempt's grant, not acknowledgements from the signaling service.
module client_message_channel {
  pure val ids = Set(1, 2)
  type Attempt = { phase: str, opened: bool, result: str, timer: bool, closes: int }
  type State = { owner: int, visible: str, attempts: int -> Attempt, stale_ok: bool }
  var s: State

  pure val unused: Attempt = { phase: "unused", opened: false, result: "none", timer: false, closes: 0 }
  action init = s' = { owner: 0, visible: "idle", attempts: Map(1 -> unused, 2 -> unused), stale_ok: true }

  pure def update_attempt(st: State, id: int, a: Attempt): State = st.with("attempts", st.attempts.set(id, a))
  action begin = {
    val id = if (s.attempts.get(1) == unused) 1 else 2
    all {
      s.owner == 0, s.attempts.get(id) == unused,
      s' = update_attempt(s, id, unused.with("phase", "prepare").with("result", "pending").with("timer", true))
        .with("owner", id).with("visible", "connecting"),
    }
  }

  pure def retire(st: State, id: int, visible: str): State = {
    val a = st.attempts.get(id)
    val ownsGrant = Set("offer", "answered").contains(a.phase)
    update_attempt(st, id, a.with("timer", false).with("closes", a.closes + (if (ownsGrant) 1 else 0))
      .with("result", if (a.result == "pending") "rejected" else a.result))
      .with("owner", 0).with("visible", visible)
  }
  action close = all { s.owner != 0, s' = retire(s, s.owner, "idle") }
  action setup_due(id: int): bool = all {
    s.owner == id, s.attempts.get(id).timer, s' = retire(s, id, "error"),
  }

  // Check what the callback actually changed. It may finish cleanup on its
  // original attempt while the caller sees a different attempt or no owner.
  action callback(id: int, after: State): bool = {
    val preserved = s.owner == id or (after.owner == s.owner and after.visible == s.visible and
      (if (s.owner == 0) true else after.attempts.get(s.owner) == s.attempts.get(s.owner)))
    s' = after.with("stale_ok", preserved)
  }
  action prepare_result(id: int, issued: bool): bool = {
    val a = s.attempts.get(id)
    val denied = update_attempt(s, id, a.with("phase", "denied"))
    all {
      a.phase == "prepare",
      callback(id, if (not(issued)) (if (s.owner == id) retire(denied, id, "error") else denied)
        else if (s.owner == id) update_attempt(s, id, a.with("phase", "offer"))
        else update_attempt(s, id, a.with("phase", "lateGrant").with("closes", a.closes + 1))),
    }
  }
  pure def progress(st: State, id: int, a: Attempt): State =
    if (a.opened and a.phase == "answered")
      update_attempt(st, id, a.with("result", "resolved").with("timer", false)).with("visible", "connected")
    else update_attempt(st, id, a)
  action answer(id: int): bool = {
    val a = s.attempts.get(id)
    all {
      a.phase == "offer",
      callback(id, if (s.owner == id) progress(s, id, a.with("phase", "answered"))
        else update_attempt(s, id, a.with("phase", "lateAnswer").with("closes", a.closes + 1))),
    }
  }
  action channel_open(id: int): bool = {
    val a = s.attempts.get(id)
    all {
      Set("offer", "answered").contains(a.phase),
      callback(id, if (s.owner == id) progress(s, id, a.with("opened", true)) else s),
    }
  }
  action channel_failure(id: int): bool = all {
    Set("offer", "answered").contains(s.attempts.get(id).phase),
    callback(id, if (s.owner == id) retire(s, id, "error") else s),
  }
  action step = {
    nondet id = ids.oneOf()
    any { begin, close, setup_due(id), prepare_result(id, true), prepare_result(id, false),
      answer(id), channel_open(id), channel_failure(id), s' = s }
  }

  val inv_deadline = ids.forall(id => {
    val a = s.attempts.get(id)
    a.timer == (s.owner == id and a.result == "pending") and (a.result != "pending" or s.owner == id)
  })
  val inv_ready = ids.forall(id => {
    val a = s.attempts.get(id)
    a.result != "resolved" or (a.opened and a.phase == "answered")
  })
  val inv_grant_release = ids.forall(id => {
    val a = s.attempts.get(id)
    val closes = if (a.phase == "lateAnswer") 2
      else if (a.phase == "lateGrant" or (s.owner != id and Set("offer", "answered").contains(a.phase))) 1
      else 0
    a.closes == closes
  })
  val inv_stale_callback = s.stale_ok

  run timeout_before_grant = init.then(begin).then(setup_due(1))
    .expect(s.attempts.get(1).result == "rejected" and s.visible == "error")
    .then(begin).then(prepare_result(1, true))
    .expect(s.owner == 2 and s.visible == "connecting" and s.attempts.get(1).closes == 1)
  run late_answer_after_replacement = init.then(begin).then(prepare_result(1, true)).then(close)
    .then(begin).then(prepare_result(2, true)).then(channel_open(2))
    .expect(s.visible == "connecting").then(answer(2)).then(answer(1))
    .expect(s.owner == 2 and s.visible == "connected" and s.attempts.get(1).closes == 2)
  run answer_waits_for_channel = init.then(begin).then(prepare_result(1, true)).then(answer(1))
    .expect(s.visible == "connecting").then(channel_open(1))
    .expect(s.visible == "connected").then(setup_due(1).fail())
  run stale_denial_preserves_replacement = init.then(begin).then(close).then(begin)
    .then(prepare_result(1, false)).expect(s.owner == 2 and s.visible == "connecting")
}
