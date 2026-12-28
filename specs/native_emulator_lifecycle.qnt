// Android Emulator startup, single-stop, and daemon shutdown lifecycle.
// Models atomic generation-checked commits into `SPAWNED` so `stop_all_emulators`
// cannot race with an in-flight `start_once` and leak a headless QEMU process.
module native_emulator_lifecycle {
  type State = {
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
  }
  var s: State

  action init = s' = {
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
  }

  action begin_start = all {
    s.startup == "idle",
    not(s.committed),
    not(s.committed_alive),
    not(s.shutting_down),
    s' = s.with("startup", "spawning")
      .with("start_gen", s.generation)
      .with("last_stop_ok", false),
  }

  action spawn_ok = all {
    s.startup == "spawning",
    not(s.spawned_alive),
    s' = s.with("startup", "ready").with("spawned_alive", true),
  }

  action spawn_failed = all {
    s.startup == "spawning",
    not(s.spawned_alive),
    s' = s.with("startup", "idle"),
  }

  // gRPC readiness failure kills the spawned QEMU handle before returning Err.
  action connect_failed = all {
    s.startup == "ready",
    s.spawned_alive,
    s' = s.with("startup", "idle").with("spawned_alive", false),
  }

  // Atomic check-and-insert under `SPAWNED.lock()`: if shutdown advanced
  // `generation`, reject the commit and kill the spawned process outside the lock.
  action commit_spawned = all {
    s.startup == "ready",
    s.spawned_alive,
    if (s.generation == s.start_gen) {
      s' = s.with("startup", "idle")
        .with("spawned_alive", false)
        .with("committed", true)
        .with("committed_alive", true)
    } else {
      s' = s.with("startup", "idle")
        .with("spawned_alive", false)
    },
  }

  // `stop_emulator`: returns Ok only when either gRPC shutdown or fallback
  // process kill actually terminated the emulator.
  action stop_one(grpc_ok: bool, kill_ok: bool): bool = all {
    s.committed,
    not(s.shutting_down),
    val stopped = grpc_ok or kill_ok
    s' = s.with("committed", false)
      .with("committed_alive", if (stopped) false else s.committed_alive)
      .with("last_stop_ok", stopped),
  }

  // Atomic `drain_for_shutdown()` under `SPAWNED.lock()`.
  action begin_stop_all = all {
    not(s.shutting_down),
    val has_live = s.committed and s.committed_alive
    s' = s.with("generation", s.generation + 1)
      .with("shutting_down", true)
      .with("committed", false)
      .with("committed_alive", false)
      .with("draining", has_live)
      .with("shutdown_done", not(has_live))
      .with("last_stop_ok", false),
  }

  action finish_stop_all = all {
    s.shutting_down,
    s.draining,
    s' = s.with("draining", false).with("shutdown_done", true),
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
    s' = s,
  }

  val inv_no_leaked_process_after_shutdown =
    not(s.shutdown_done and s.startup == "idle")
      or (not(s.committed) and not(s.committed_alive) and not(s.spawned_alive) and not(s.draining))
  val inv_idle_startup_holds_no_process =
    s.startup != "idle" or not(s.spawned_alive)
  val inv_committed_implies_not_shutdown_done =
    not(s.shutdown_done) or not(s.committed)
  val inv_stop_ok_means_process_dead =
    not(s.last_stop_ok) or (not(s.committed) and not(s.committed_alive))

  run shutdown_during_inflight_startup_prevents_leak =
    init.then(begin_start).then(spawn_ok).then(begin_stop_all)
      .expect(s.shutdown_done and s.spawned_alive)
      .then(commit_spawned)
      .expect(s.shutdown_done and not(s.committed) and not(s.spawned_alive))

  run shutdown_drains_committed_emulator =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .expect(s.committed and s.committed_alive)
      .then(begin_stop_all)
      .expect(s.draining and not(s.committed))
      .then(finish_stop_all)
      .expect(s.shutdown_done and not(s.draining) and not(s.committed_alive))

  run failed_connect_cleans_up_spawned_process =
    init.then(begin_start).then(spawn_ok).then(connect_failed)
      .expect(s.startup == "idle" and not(s.spawned_alive) and not(s.committed))

  run failed_grpc_and_failed_kill_reports_error =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .then(stop_one(false, false))
      .expect(not(s.last_stop_ok) and s.committed_alive)

  run failed_grpc_with_successful_kill_stops_emulator =
    init.then(begin_start).then(spawn_ok).then(commit_spawned)
      .then(stop_one(false, true))
      .expect(s.last_stop_ok and not(s.committed) and not(s.committed_alive))
}
