// Android Emulator startup, single-stop, and daemon shutdown lifecycle.
// Models atomic generation-checked commits into `SPAWNED` so `stop_all_emulators`
// cannot race with an in-flight `start_once` and leak a headless QEMU process.
module native_emulator_lifecycle {
  type State = {
    op: str,
    generation: int,
    startup: str,
    start_gen: int,
    spawned_alive: bool,
    committed: bool,
    committed_alive: bool,
    shutting_down: bool,
    draining: bool,
    shutdown_done: bool,
    last_stop_ok: bool,
    stop_kill_failed: bool,
  }
  var r: State

  action init = r' = {
    op: "init",
    generation: 0,
    startup: "idle",
    start_gen: 0,
    spawned_alive: false,
    committed: false,
    committed_alive: false,
    shutting_down: false,
    draining: false,
    shutdown_done: false,
    last_stop_ok: false,
    stop_kill_failed: false,
  }

  action begin_start = all {
    r.startup == "idle",
    not(r.committed),
    not(r.committed_alive),
    not(r.shutting_down),
    r' = r.with("op", "begin_start")
      .with("startup", "spawning")
      .with("start_gen", r.generation)
      .with("last_stop_ok", false),
  }

  action spawn_ok = all {
    r.startup == "spawning",
    not(r.spawned_alive),
    r' = r.with("op", "spawn_ok")
      .with("startup", "ready")
      .with("spawned_alive", true),
  }

  action spawn_failed = all {
    r.startup == "spawning",
    not(r.spawned_alive),
    r' = r.with("op", "spawn_failed")
      .with("startup", "idle"),
  }

  // gRPC readiness failure kills the spawned QEMU handle before returning Err.
  action connect_failed = all {
    r.startup == "ready",
    r.spawned_alive,
    r' = r.with("op", "connect_failed")
      .with("startup", "idle")
      .with("spawned_alive", false),
  }

  // Atomic check-and-insert under `SPAWNED.lock()`: if shutdown advanced
  // `generation`, reject the commit and kill the spawned process outside the lock.
  action commit_spawned = all {
    r.startup == "ready",
    r.spawned_alive,
    if (r.generation == r.start_gen) {
      r' = r.with("op", "commit_spawned")
        .with("startup", "idle")
        .with("spawned_alive", false)
        .with("committed", true)
        .with("committed_alive", true)
    } else {
      r' = r.with("op", "commit_spawned")
        .with("startup", "idle")
        .with("spawned_alive", false)
    },
  }

  // `stop_emulator`: returns Ok only when either gRPC shutdown or fallback
  // process kill actually terminated the emulator.
  action stop_one(grpc_ok: bool, kill_ok: bool): bool = all {
    r.committed,
    not(r.shutting_down),
    val stopped = grpc_ok or kill_ok
    val action_op =
      if (grpc_ok) "stop_one_grpc_ok"
      else if (kill_ok) "stop_one_kill_ok"
      else "stop_one_failed"
    r' = r.with("op", action_op)
      .with("committed", false)
      .with("committed_alive", if (stopped) false else r.committed_alive)
      .with("last_stop_ok", stopped)
      .with("stop_kill_failed", r.stop_kill_failed or not(stopped)),
  }

  // Atomic `drain_for_shutdown()` under `SPAWNED.lock()`.
  action begin_stop_all = all {
    not(r.shutting_down),
    val has_live = r.committed and r.committed_alive
    r' = r.with("op", "begin_stop_all")
      .with("generation", r.generation + 1)
      .with("shutting_down", true)
      .with("committed", false)
      .with("committed_alive", if (r.committed) false else r.committed_alive)
      .with("draining", has_live)
      .with("shutdown_done", not(has_live))
      .with("last_stop_ok", false),
  }

  action finish_stop_all = all {
    r.shutting_down,
    r.draining,
    r' = r.with("op", "finish_stop_all")
      .with("draining", false)
      .with("shutdown_done", true),
  }

  action step = any {
    begin_start,
    spawn_ok,
    spawn_failed,
    connect_failed,
    commit_spawned,
    stop_one(true, true),
    stop_one(false, true),
    stop_one(false, false),
    begin_stop_all,
    finish_stop_all,
    r' = r.with("op", "stutter"),
  }

  val inv_no_leaked_process_after_shutdown =
    not(r.shutdown_done and r.startup == "idle")
      or (not(r.committed) and not(r.spawned_alive) and not(r.draining) and (r.stop_kill_failed or not(r.committed_alive)))
  val inv_idle_startup_holds_no_process =
    r.startup != "idle" or not(r.spawned_alive)
  val inv_committed_implies_not_shutdown_done =
    not(r.shutdown_done) or not(r.committed)
  val inv_stop_ok_means_process_dead =
    not(r.last_stop_ok) or (not(r.committed) and not(r.committed_alive))

  run shutdown_during_inflight_startup_prevents_leak =
    init.then(begin_start).then(spawn_ok).then(begin_stop_all)
      .expect(r.shutdown_done and r.spawned_alive)
      .then(commit_spawned)
      .expect(r.shutdown_done and not(r.committed) and not(r.spawned_alive))

  run shutdown_drains_committed_emulator =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .expect(r.committed and r.committed_alive)
      .then(begin_stop_all)
      .expect(r.draining and not(r.committed))
      .then(finish_stop_all)
      .expect(r.shutdown_done and not(r.draining) and not(r.committed_alive))

  run failed_connect_cleans_up_spawned_process =
    init.then(begin_start).then(spawn_ok).then(connect_failed)
      .expect(r.startup == "idle" and not(r.spawned_alive) and not(r.committed))

  run failed_grpc_and_failed_kill_reports_error =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .then(stop_one(false, false))
      .expect(not(r.last_stop_ok) and r.committed_alive)

  run failed_grpc_with_successful_kill_stops_emulator =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .then(stop_one(false, true))
      .expect(r.last_stop_ok and not(r.committed) and not(r.committed_alive))
}
