// One invocation of the bundled ACP helper. Account.watch may also publish
// snapshots for a different attempt. OAuth exchange and persistence belong to DSH.
module dsh_login_attempt {
  type Login = { phase: str, relaying: bool, success_owner: int, stopped: bool }
  var login: Login
  action init = login' = { phase: "starting", relaying: false, success_owner: 0, stopped: false }
  action started = all { login.phase == "starting", login' = login.with("phase", "watching") }
  action paste_callback = all {
    login.phase == "watching", not(login.relaying), not(login.stopped),
    login' = login.with("relaying", true),
  }
  action relay_settles = all { login.relaying, login' = login.with("relaying", false) }
  action cancel = login' = login.with("stopped", true)
  action snapshot(id: int, phase: str): bool = all {
    login.phase == "watching", not(login.stopped),
    login' = if (id != 1) login
      else if (phase == "succeeded") login.with("phase", "succeeded").with("success_owner", id)
      else if (phase.in(Set("failed", "expired", "cancelled"))) login.with("phase", "ended")
      else login,
  }
  action stop_watching = all {
    login.phase == "watching", login.stopped, login' = login.with("phase", "ended"),
  }
  action step = any { started, paste_callback, relay_settles, cancel, stop_watching,
    snapshot(1, "succeeded"), snapshot(2, "succeeded"), snapshot(1, "exchanging"),
    snapshot(1, "failed"), snapshot(1, "expired"), snapshot(1, "cancelled") }
  val inv_success_requires_own_snapshot = login.phase != "succeeded" or login.success_owner == 1
  val inv_cancelled_watch_has_no_success = login.phase != "ended" or login.success_owner == 0
  run unrelated_update_leaves_login_waiting = init.then(started).then(snapshot(2, "succeeded"))
    .expect(login.phase == "watching").then(snapshot(1, "succeeded")).expect(login.phase == "succeeded")
  run pasted_callback_can_retry_after_relay_settles = init.then(started).then(paste_callback)
    .then(relay_settles).then(paste_callback).expect(login.phase == "watching" and login.relaying)
  run cancel_during_callback_ignores_late_success = init.then(started).then(paste_callback)
    .then(cancel).then(stop_watching).then(relay_settles).then(snapshot(1, "succeeded").fail())
}
