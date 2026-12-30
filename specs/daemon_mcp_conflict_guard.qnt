// Two Sessions, one registration, one Workspace and one machine resource.
// A request can pause during provisioning (no Session ID yet) or submission.
// The guard publishes both reservations together before any such pause.
// An unpublished admission (claim not yet visible) is modeled separately so
// the async TOCTOU window stays explicit; fixed dispatch uses atomic begin.
module daemon_mcp_conflict_guard {
  type Slot = { ctx: str, phase: str, lock: bool, allowDir: bool, forceLock: bool, receipt: bool }
  type State = { op: str, who: str, request: Slot, a: Slot, b: Slot }

  pure val empty = { ctx: "directory", phase: "absent", lock: false, allowDir: false, forceLock: false, receipt: false }
  pure def pending(s: Slot): bool = s.phase == "creating" or s.phase == "sending"
  pure def active(s: Slot): bool = pending(s) or s.phase == "busy"
  pure def owner(st: State, id: str): Slot = if (id == "a") st.a else st.b
  pure def other(st: State, id: str): Slot = if (id == "a") st.b else st.a
  pure def update(st: State, id: str, op: str, slot: Slot): State = {
    val labeled = st.with("op", op).with("who", id)
    if (id == "a") labeled.with("a", slot) else labeled.with("b", slot)
  }
  pure def idle(s: Slot): Slot =
    s.with("phase", "idle").with("lock", false).with("allowDir", false).with("forceLock", false)
  // Only published holders (creating/sending/busy) conflict. An admitted-but-
  // unpublished peer is invisible — the bug the sync publish closes.
  pure def decision(request: Slot, peer: Slot, replay: bool): str = {
    val dirConflict = request.ctx == "directory" and peer.ctx == "directory" and not(request.allowDir)
    val lockConflict = request.lock and peer.lock and not(request.forceLock)
    if (replay) "retry"
    else if (active(peer) and (dirConflict or lockConflict)) "blocked"
    else "begin"
  }

  var r: State
  action init = r' = { op: "init", who: "", request: empty, a: empty, b: empty }

  // Promptless creates publish no reservation. A later send must acquire one.
  action promptless(id: str): bool = all {
    owner(r, id).phase == "absent",
    r' = update(r, id, "promptless", idle(empty)),
  }

  // Broken window: record intent without publishing. Peers still see the old phase.
  action admit(id: str, ctx: str, lock: bool, allowDir: bool, forceLock: bool): bool = {
    val s = owner(r, id)
    val candidate = { ctx: ctx, phase: "admitted", lock: lock, allowDir: allowDir, forceLock: forceLock, receipt: s.receipt }
    all {
      s.phase == "absent" or (s.phase == "idle" and s.ctx == ctx),
      r' = update(r.with("request", candidate), id, "admit", s.with("phase", "admitted")),
    }
  }

  // Publish a previously admitted request. Decision sees only active peers.
  action publish(id: str): bool = {
    val s = owner(r, id)
    val peer = other(r, id)
    val phase = if (s.receipt) "sending" else "creating"
    val candidate = r.request.with("phase", phase).with("receipt", s.receipt)
    val op = decision(candidate, peer, false)
    // Absent creates roll back to empty; a Session that already has a submit
    // receipt returns to idle without holding the unpublished lock.
    val rollback = if (s.receipt) idle(s) else empty
    all {
      s.phase == "admitted",
      r' = update(r.with("request", candidate), id, op, if (op == "blocked") rollback else candidate),
    }
  }

  // Fixed path: conflict decision and reservation publish in one step.
  action begin(id: str, ctx: str, lock: bool, allowDir: bool, forceLock: bool): bool = {
    val s = owner(r, id)
    val peer = other(r, id)
    val phase = if (s.phase == "absent") "creating" else "sending"
    val candidate = { ctx: ctx, phase: phase, lock: lock, allowDir: allowDir, forceLock: forceLock, receipt: s.receipt }
    val op = decision(candidate, peer, false)
    all {
      s.phase == "absent" or (s.phase == "idle" and s.ctx == ctx),
      r' = update(r.with("request", candidate), id, op, if (op == "blocked") s else candidate),
    }
  }

  action settle(id: str, ok: bool): bool = {
    val s = owner(r, id)
    val rollback = if (s.phase == "creating") empty else idle(s)
    all {
      pending(s),
      r' = if (ok) update(r, id, "commit", s.with("phase", "busy").with("receipt", true))
           else update(r, id, "rollback", rollback),
    }
  }

  action finish(id: str, op: str): bool = all {
    owner(r, id).phase == "busy",
    r' = update(r, id, op, idle(owner(r, id))),
  }

  // Replaying a durable submit receipt is legal even after a peer took over.
  action retry(id: str): bool = all {
    owner(r, id).receipt,
    r' = update(r, id, decision(owner(r, id), other(r, id), true), owner(r, id)),
  }

  // Random exploration covers the fixed atomic begin path only. Named runs
  // below exercise admit/publish to document the unpublished-claim window.
  action step = {
    nondet id = Set("a", "b").oneOf()
    any {
      promptless(id),
      begin(id, "directory", false, false, false),
      begin(id, "worktree", true, false, false),
      begin(id, "directory", true, false, false),
      begin(id, "directory", true, true, false),
      begin(id, "worktree", true, false, true),
      settle(id, true),
      settle(id, false),
      finish(id, "complete"),
      finish(id, "stop"),
      retry(id),
    }
  }

  // Only a current holder's explicit override permits overlap.
  val inv_directory_mutual_exclusion =
    not(active(r.a) and active(r.b) and r.a.ctx == "directory" and r.b.ctx == "directory")
      or r.a.allowDir or r.b.allowDir
  val inv_resource_lock_mutual_exclusion =
    not(r.a.lock and r.b.lock) or r.a.forceLock or r.b.forceLock
  val inv_idle_holds_no_lock =
    (active(r.a) or not(r.a.lock)) and (active(r.b) or not(r.b.lock))
  val inv_idempotent_retry_never_blocks =
    (r.a.receipt implies decision(r.a, r.b, true) == "retry") and
    (r.b.receipt implies decision(r.b, r.a, true) == "retry")

  run promptless_dir_sessions_cannot_collide_on_send = init
    .then(promptless("a")).then(promptless("b"))
    .then(begin("a", "directory", false, false, false))
    .then(begin("b", "directory", false, false, false))
    .then(settle("a", true))
    .then(begin("b", "directory", false, false, false))
    .expect(r.op == "blocked" and r.b.phase == "idle")

  run promptless_dir_session_proceeds_after_s1_completes = init
    .then(promptless("a")).then(promptless("b"))
    .then(begin("a", "directory", false, false, false)).then(settle("a", true))
    .then(finish("a", "complete"))
    .then(begin("b", "directory", false, false, false)).then(settle("b", true))
    .expect(r.b.phase == "busy" and not(active(r.a)))

  run worktree_sessions_block_conflicting_desktop_lock = init
    .then(begin("a", "worktree", true, false, false))
    .then(begin("b", "worktree", true, false, false))
    .then(settle("a", true))
    .then(begin("b", "worktree", true, false, false))
    .expect(r.op == "blocked" and r.b.phase == "absent")

  run worktree_sessions_release_desktop_lock_on_stop = init
    .then(begin("a", "worktree", true, false, false)).then(settle("a", true))
    .then(finish("a", "stop"))
    .then(begin("b", "worktree", true, false, false)).then(settle("b", true))
    .expect(r.b.lock and not(r.a.lock))

  run idempotent_retry_succeeds_while_holding_lock = init
    .then(begin("a", "worktree", true, false, false)).then(settle("a", true))
    .then(retry("a"))
    .then(finish("a", "complete"))
    .then(begin("b", "worktree", true, false, false))
    .then(retry("a"))
    .expect(not(r.a.lock) and r.b.lock)

  run rollback_releases_both_reservations = init
    .then(begin("a", "directory", true, false, false))
    .then(begin("b", "directory", true, true, false))
    .then(begin("b", "directory", true, false, true))
    .then(settle("a", false))
    .then(begin("b", "directory", true, false, false)).then(settle("b", true))
    .expect(r.b.lock and not(active(r.a)))

  run unrelated_reservations_can_overlap = init
    .then(begin("a", "directory", false, false, false))
    .then(begin("b", "worktree", true, false, false)).then(settle("b", true))
    .then(settle("a", true))
    .expect(active(r.a) and active(r.b))

  // Async window: after a peer has published, a late publish is blocked.
  // admit alone does not reserve; fixed dispatch uses atomic begin instead.
  run publish_after_peer_begin_blocks = init
    .then(begin("a", "worktree", true, false, false))
    .then(admit("b", "worktree", true, false, false))
    .then(publish("b"))
    .expect(r.op == "blocked" and r.b.phase == "absent")
}
