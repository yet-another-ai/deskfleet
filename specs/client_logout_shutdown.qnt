// Desktop bearer auth. At init, exchange B has already entered persist() while
// A is still installed. One logout and one disposal suffice for this race.
// The HTTP result and the subsequent keyring clear are separate transitions.
module client_logout_shutdown {
  type State = {
    write_pending: bool, keyring: str, account: str, logout: str,
    requested: str, revoked: str, disposed: bool, shutdown_done: bool,
    publications: int, publications_at_dispose: int, connected: bool,
  }
  var s: State

  action init = s' = {
    write_pending: true, keyring: "A", account: "A", logout: "idle",
    requested: "", revoked: "", disposed: false, shutdown_done: false,
    publications: 0, publications_at_dispose: 0, connected: true,
  }

  action admit_logout = all {
    not(s.disposed), s.logout == "idle",
    s' = s.with("logout", "waiting"),
  }

  // Commit the in-flight persist, including the private account used for the
  // bearer header. A disposed client has already disconnected its listeners.
  action finish_write = all {
    s.write_pending,
    s' = s.with("write_pending", false).with("keyring", "B").with("account", "B")
      .with("connected", not(s.disposed))
      .with("publications", if (s.disposed) s.publications else s.publications + 1),
  }

  // #revokeAccount waits for #accountWrite. The bearer variant clears locally
  // in finally even if the server request fails. Only success revokes remotely.
  action server_result(success: bool): bool = all {
    s.logout == "waiting", not(s.write_pending),
    s' = s.with("requested", s.account).with("revoked", if (success) s.account else "")
      .with("logout", "clearing"),
  }
  // Completion of durable removal settles the logout, which releases the
  // shutdown waiter on both success and HTTP failure.
  action finish_clear = all {
    s.logout == "clearing",
    s' = s.with("keyring", "").with("account", "").with("logout", "settled")
      .with("connected", false)
      .with("publications", if (s.disposed) s.publications else s.publications + 1),
  }

  action dispose = all {
    not(s.disposed),
    s' = s.with("disposed", true).with("connected", false)
      .with("publications_at_dispose", s.publications),
  }
  action finish_shutdown = all {
    s.disposed, not(s.shutdown_done), Set("idle", "settled").contains(s.logout),
    s' = s.with("shutdown_done", true),
  }

  action step = any {
    admit_logout, finish_write, server_result(true), server_result(false),
    finish_clear, dispose, finish_shutdown, s' = s,
  }

  val inv_targets_committed_bearer = s.requested == "" or s.requested == "B"
  val inv_settled_clears_keyring = s.logout != "settled" or (s.keyring == "" and s.requested == "B")
  val inv_ordinary_disposal_retains_credentials =
    s.logout != "idle" or (s.keyring == (if (s.write_pending) "A" else "B") and s.revoked == "")
  val inv_disposed_client_is_quiet =
    not(s.disposed) or (not(s.connected) and s.publications == s.publications_at_dispose)
  val inv_shutdown_joins_logout =
    not(s.shutdown_done) or (s.disposed and Set("idle", "settled").contains(s.logout))

  run dispose_while_keyring_is_writing = init.then(admit_logout).then(dispose).then(finish_write)
    .then(server_result(true)).then(finish_clear).then(finish_shutdown)
    .expect(s.shutdown_done and s.revoked == "B" and s.keyring == "" and s.publications == 0)
  run waiting_logout_blocks_shutdown = init.then(admit_logout).then(dispose).then(finish_shutdown.fail())
  run awaiting_durable_clear_blocks_shutdown = init.then(finish_write).then(admit_logout)
    .then(server_result(true)).then(dispose).then(finish_shutdown.fail())
  run failed_revocation_still_clears_locally = init.then(admit_logout).then(finish_write)
    .then(server_result(false)).then(dispose).then(finish_clear).then(finish_shutdown)
    .expect(s.shutdown_done and s.keyring == "" and s.requested == "B" and s.revoked == "")
  run ordinary_disposal_retains_the_keyring = init.then(dispose).then(finish_shutdown)
    .expect(s.keyring == "A").then(finish_write).expect(s.keyring == "B" and not(s.connected))
    .then(admit_logout.fail())
}
