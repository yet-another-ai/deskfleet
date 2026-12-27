// Two clients of one Team see the same two machines. Each has its own link,
// roster and one outstanding operation. The three successful I/O completions
// are separate steps so recovery, disposal and presence can race each await.
module recovery_admission {
  type Client = {
    phase: str, epoch: int, roster_epoch: int, stale: bool,
    a: bool, b: bool, pending: str, machine: str, late: int,
    reads: int, sent: int, rejected: int, unsafe: bool,
    remaining: int, due: int, peer_live: bool, work_running: bool,
  }
  type State = {
    op: str, actor: str, target: str, left: Client, right: Client,
    online_a: bool, online_b: bool,
  }
  var r: State
  pure val initial = {
    phase: "ready", epoch: 0, roster_epoch: 0, stale: false,
    a: true, b: true, pending: "", machine: "", late: 0,
    reads: 0, sent: 0, rejected: 0, unsafe: false,
    remaining: 0, due: 0, peer_live: true, work_running: true,
  }
  action init = r' = {
    op: "init", actor: "", target: "", left: initial, right: initial,
    online_a: true, online_b: true,
  }
  def client(who: str): Client = if (who == "left") r.left else r.right
  def online(id: str): bool = if (id == "a") r.online_a else r.online_b
  def update(who: str, label: str, id: str, c: Client): State = {
    val updated = r.with("actor", who).with("op", label).with("target", id)
    if (who == "left") updated.with("left", c) else updated.with("right", c)
  }
  pure def stop(c: Client): Client = c.with("remaining", 0).with("due", 0)
  pure def reject(c: Client): Client =
    c.with("pending", "").with("rejected", c.rejected + 1)
  // Cancel an outstanding GET immediately, but let its transport complete
  // later. An in-flight CSRF read still has to check the epoch before POST.
  def interrupt(who: str, label: str, phase: str): State = {
    val c = client(who)
    val monitored = if (c.pending == "queued" and phase == "probing") c else stop(c)
    val updated = monitored.with("phase", phase).with("epoch", c.epoch + 1)
    update(who, label, "", if (c.pending == "reading")
      reject(updated).with("late", c.late + 1)
      else if (c.pending == "preparing") updated.with("pending", "canceled")
      else if (c.pending == "queued" and phase != "probing") reject(updated)
      else updated)
  }
  action resume(who: str): bool = all {
    client(who).epoch < 2, Set("ready", "probing").contains(client(who).phase),
    r' = interrupt(who, "resume", "probing"),
  }
  action dispose(who: str): bool = all {
    client(who).phase != "disposed",
    r' = interrupt(who, "dispose", "disposed"),
  }
  action probe_miss(who: str): bool = all {
    client(who).phase == "probing",
    r' = interrupt(who, "probe_miss", "down"),
  }
  action reconnect(who: str): bool = all {
    client(who).phase == "down",
    r' = update(who, "reconnect", "", client(who).with("phase", "ready")),
  }

  // Initial API-only clients retain their startup behavior. After a recovery
  // every new operation needs a current, non-stale roster or a new GET.
  def admit(c: Client): Client =
    if (c.roster_epoch == c.epoch and not(c.stale)) c.with("pending", "preparing")
    else c.with("pending", "reading").with("reads", c.reads + 1)
      .with("a", r.online_a).with("b", r.online_b).with("stale", false)
  action request(who: str, id: str): bool = {
    val c = client(who)
    val start = c.with("machine", id)
    val queued = start.with("pending", "queued")
    // A continuously healthy target requested on a live probe owes a POST
    // within three healthy completions. Count independently of 'pending'.
    val tracked = if (online(id)) queued.with("remaining", 3).with("due", c.sent + 1) else queued
    all {
      c.pending == "", c.remaining == 0,
      r' = update(who, "request", id, if (c.phase == "probing") tracked
        else if (c.phase == "ready") admit(start) else reject(start)),
    }
  }
  pure def tick(c: Client): Client =
    if (c.remaining > 0) c.with("remaining", c.remaining - 1) else c
  // An authenticated pong only starts the queued admission read.
  action probe_ok(who: str): bool = {
    val c = client(who)
    val ready = tick(c).with("phase", "ready")
    all {
      c.phase == "probing",
      r' = update(who, "probe_ok", "", if (c.pending == "queued") admit(ready) else ready),
    }
  }
  action roster_finish(who: str): bool = {
    val c = client(who)
    all {
      c.pending == "reading",
      r' = update(who, "roster_finish", "", tick(c).with("pending", "preparing")
        .with("roster_epoch", c.epoch)),
    }
  }
  action roster_failed(who: str): bool = {
    val c = client(who)
    all {
      c.pending == "reading",
      r' = update(who, "roster_failed", "", reject(stop(c)).with("stale", true)),
    }
  }
  action late_roster_finish(who: str): bool = {
    val c = client(who)
    all {
      c.late > 0,
      r' = update(who, "late_roster_finish", "", c.with("late", c.late - 1)),
    }
  }
  // CSRF acquisition has completed. Sample the actual fetch admission here.
  action before_fetch(who: str): bool = {
    val c = client(who)
    val available = if (c.machine == "a") c.a else c.b
    val sent = tick(c).with("sent", c.sent + 1).with("pending", "")
      .with("unsafe", c.unsafe or c.phase != "ready" or c.roster_epoch != c.epoch or not(available))
    all {
      Set("preparing", "canceled").contains(c.pending),
      r' = update(who, "before_fetch", "", if (c.pending == "preparing" and available)
        sent else reject(tick(c))),
    }
  }

  // The route may change before either client hears about it. A client may
  // use its snapshot until notified. Never cancel A's deadline for B's churn.
  pure def changed(c: Client, id: str): Client = if (c.machine == id) stop(c) else c
  action route_change(id: str): bool = {
    val updated = r.with("op", "route_change").with("actor", "").with("target", id)
      .with("left", changed(r.left, id)).with("right", changed(r.right, id))
    r' = if (id == "a") updated.with("online_a", not(r.online_a))
      else updated.with("online_b", not(r.online_b))
  }
  // The most recent presence wins over a captured GET response. When no
  // roster exists yet, the next read observes the current route directly.
  action presence(who: str, id: str): bool = {
    val c = client(who)
    val patched = if (id == "a") c.with("a", r.online_a) else c.with("b", r.online_b)
    all {
      c.phase == "ready", c.epoch > 0,
      r' = update(who, "presence", id, patched),
    }
  }
  action machines_changed(who: str): bool = {
    val c = client(who)
    all {
      c.phase == "ready", c.epoch > 0,
      r' = update(who, "machines_changed", "", c.with("stale", true)),
    }
  }
  action step_for(who: str): bool = {
    nondet id = oneOf(Set("a", "b"))
    any {
      request(who, id), resume(who), probe_ok(who), probe_miss(who), reconnect(who),
      roster_finish(who), roster_failed(who), late_roster_finish(who), before_fetch(who),
      route_change(id), presence(who, id), machines_changed(who), dispose(who),
    }
  }
  action step = {
    nondet who = oneOf(Set("left", "right"))
    step_for(who)
  }
  // All invariants are symmetric conjunctions of local predicates. The
  // only shared input is route_change, included for both machines here.
  // Dropping the other client's local steps preserves this projection.
  action verify_step = step_for("left")
  val inv_current_roster_before_dispatch = not(r.left.unsafe or r.right.unsafe)
  val inv_existing_work_survives =
    r.left.peer_live and r.right.peer_live and r.left.work_running and r.right.work_running
  // Check each intermediate obligation too. A queue lost at the probe
  // cannot pass by disabling the next successful completion forever.
  pure def progress(c: Client): bool =
    if (c.remaining == 3) c.pending == "queued" and c.phase == "probing"
    else if (c.remaining == 2) c.pending == "reading" and c.phase == "ready"
    else if (c.remaining == 1) c.pending == "preparing" and c.phase == "ready"
    else c.sent >= c.due
  val inv_healthy_progress = progress(r.left) and progress(r.right)
  pure def valid(c: Client): bool = all {
    Set("ready", "probing", "down", "disposed").contains(c.phase),
    c.epoch >= 0, c.epoch <= 4, c.roster_epoch >= 0, c.roster_epoch <= c.epoch,
    c.late >= 0, c.late <= c.reads, c.remaining >= 0, c.remaining <= 3,
    c.pending == "queued" implies c.phase == "probing",
    c.pending == "reading" implies c.phase == "ready",
    c.pending == "preparing" implies (c.phase == "ready" and c.roster_epoch == c.epoch),
  }
  val inv_domain = valid(r.left) and valid(r.right)

  run visible_native_resume_queues_healthy_work = {
    init.then(resume("left")).then(request("left", "a"))
      .expect(r.left.pending == "queued" and r.left.reads == 0 and r.left.sent == 0)
      .then(probe_ok("left"))
      .expect(r.left.pending == "reading" and r.left.reads == 1 and r.left.sent == 0)
      .then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 1 and r.left.rejected == 0)
  }
  run sibling_churn_and_slow_client_do_not_starve_healthy_work = {
    init.then(resume("right")).then(request("right", "b"))
      .then(resume("left")).then(request("left", "a")).then(probe_ok("left"))
      .then(route_change("b")).then(presence("left", "b")).then(machines_changed("left"))
      .then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 1 and r.left.rejected == 0 and r.right.pending == "queued")
      .then(probe_ok("right")).then(roster_finish("right")).then(before_fetch("right"))
      .expect(r.right.sent == 0 and r.right.rejected == 1)
  }
  run fresh_offline_roster_rejects_new_work = {
    init.then(route_change("a")).then(resume("left")).then(probe_ok("left"))
      .then(request("left", "a")).then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 0 and r.left.rejected == 1)
  }
  run presence_overrides_old_get_and_stale_cache_is_refetched = {
    init.then(resume("left")).then(probe_ok("left")).then(request("left", "a"))
      .then(route_change("a")).then(presence("left", "a")).then(machines_changed("left"))
      .then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 0 and r.left.rejected == 1)
      .then(request("left", "b")).expect(r.left.reads == 2)
      .then(roster_finish("left")).then(before_fetch("left")).expect(r.left.sent == 1)
  }
  run late_online_response_cannot_overwrite_new_offline_roster = {
    init.then(resume("left")).then(probe_ok("left")).then(request("left", "a"))
      .then(resume("left")).then(route_change("a")).then(request("left", "a"))
      .then(probe_ok("left")).then(roster_finish("left")).then(late_roster_finish("left"))
      .then(before_fetch("left"))
      .expect(r.left.sent == 0 and r.left.rejected == 2 and r.left.roster_epoch == 2)
  }
  run failed_read_can_be_retried_without_replaying_a_write = {
    init.then(resume("left")).then(probe_ok("left")).then(request("left", "a"))
      .then(roster_failed("left")).then(request("left", "a"))
      .then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 1 and r.left.rejected == 1 and r.left.reads == 2)
  }
  run disposal_fences_late_roster_and_new_work = {
    init.then(resume("left")).then(probe_ok("left")).then(request("left", "a"))
      .then(dispose("left")).then(late_roster_finish("left")).then(request("left", "a"))
      .expect(r.left.sent == 0 and r.left.rejected == 2)
  }
  run resume_between_roster_and_fetch_fences_the_post = {
    init.then(resume("left")).then(probe_ok("left")).then(request("left", "a"))
      .then(roster_finish("left")).then(resume("left")).then(before_fetch("left"))
      .expect(r.left.sent == 0 and r.left.rejected == 1)
  }
  run repeated_resume_keeps_the_waiter = {
    init.then(resume("left")).then(request("left", "a")).then(resume("left"))
      .then(probe_ok("left")).then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 1 and r.left.rejected == 0)
  }
  run probe_loss_settles_once_and_preserves_existing_work = {
    init.then(resume("left")).then(request("left", "a")).then(probe_miss("left"))
      .then(request("left", "a")).then(reconnect("left"))
      .expect(r.left.rejected == 2 and r.left.sent == 0 and r.left.peer_live and r.left.work_running)
      .then(request("left", "a")).then(roster_finish("left")).then(before_fetch("left"))
      .expect(r.left.sent == 1 and r.left.rejected == 2)
  }
}
