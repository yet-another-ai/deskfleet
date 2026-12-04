// One status read or guarded mutation, one explicit login exchange and one old
// credential. A credential generation owns session traffic. Only an explicit
// auth intent supersedes a login exchange. Two explicit commands can overlap.
module client_account_generation {
  pure val max_commands = 2
  type Account = { generation: int, principal: int, visible: int, admin: bool, pending: str,
    owner: int, captured: int, crossed_write: bool, intent: int, login: int, logout: int,
    installed_login: int, completed_logout: int }
  var a: Account
  action init = a' = { generation: 1, principal: 1, visible: 1, admin: false,
    pending: "none", owner: 0, captured: 0, crossed_write: false, intent: 0, login: 0, logout: 0,
    installed_login: 0, completed_logout: 0 }

  def account_for(user: int): Account = a.with("generation", a.generation + 1)
    .with("principal", user).with("visible", user).with("admin", false).with("installed_login", 0)
  action begin(kind: str): bool = all {
    a.pending == "none", a.principal != 0,
    kind != "logout" or a.intent < max_commands,
    val request = a.with("pending", kind).with("owner", a.generation).with("captured", a.principal)
    a' = if (kind == "logout") request.with("intent", a.intent + 1).with("logout", a.intent + 1) else request,
  }
  // An already completed explicit logout or account switch in the original scenarios.
  action change(user: int): bool = all {
    a.intent < max_commands, a.principal != user,
    a' = account_for(user).with("intent", a.intent + 1)
      .with("completed_logout", if (user == 0) a.intent + 1 else a.completed_logout),
  }
  action status_ok = all {
    a.pending == "status",
    a' = if (a.owner == a.generation) a.with("visible", a.captured).with("admin", a.captured == 1).with("pending", "none")
      else a.with("pending", "none"),
  }
  action unauthorized = all {
    a.pending == "status",
    a' = if (a.owner == a.generation) account_for(0).with("pending", "none") else a.with("pending", "none"),
  }
  action dispatch_write = all {
    Set("preflight", "logout").contains(a.pending), a.owner == a.generation,
    a' = a.with("crossed_write", a.captured != a.principal)
      .with("pending", if (a.pending == "logout") "logout_sent" else "none"),
  }
  action discard_preflight = all {
    Set("preflight", "logout").contains(a.pending), a.owner != a.generation, a' = a.with("pending", "none"),
  }
  action logout_result = all {
    a.pending == "logout_sent",
    a' = if (a.owner == a.generation) account_for(0).with("pending", "none").with("completed_logout", a.logout)
      else a.with("pending", "none"),
  }
  action start_login = all {
    a.login == 0, a.intent < max_commands,
    a' = a.with("intent", a.intent + 1).with("login", a.intent + 1),
  }
  // A successful exchange and its durable local commit. The old credential
  // can expire while the exchange is in flight.
  action login_result = all {
    a.login != 0,
    a' = if (a.login == a.intent) account_for(2).with("installed_login", a.login).with("login", 0)
      else a.with("login", 0),
  }

  action step = any { begin("status"), begin("preflight"), begin("logout"), change(0), change(1), change(2),
    status_ok, unauthorized, dispatch_write, discard_preflight, logout_result, start_login, login_result, a' = a }
  val inv_display_matches_principal = a.visible == a.principal and (not(a.admin) or a.principal == 1)
  val inv_write_uses_admitting_account = not(a.crossed_write)
  val inv_logout_retires_previous_login = a.installed_login == 0 or a.installed_login > a.completed_logout
  run logout_ignores_old_success = init.then(begin("status")).then(change(0)).then(status_ok)
    .expect(a.visible == 0 and not(a.admin))
  run replacement_ignores_old_unauthorized = init.then(begin("status")).then(change(2)).then(unauthorized)
    .expect(a.visible == 2)
  run replacement_during_logout_cleanup = init.then(begin("logout")).then(change(2)).then(dispatch_write.fail())
  run account_switch_during_preflight = init.then(begin("preflight")).then(change(2)).then(dispatch_write.fail())

  run login_survives_old_unauthorized = init.then(begin("status")).then(start_login).then(unauthorized)
    .expect(a.principal == 0).then(login_result).expect(a.principal == 2)
  run login_survives_earlier_logout = init.then(begin("logout")).then(dispatch_write).then(start_login)
    .then(logout_result).expect(a.principal == 0).then(login_result).expect(a.principal == 2)
  run logout_cancels_earlier_login = init.then(start_login).then(begin("logout")).then(dispatch_write)
    .then(logout_result).then(login_result).expect(a.principal == 0 and a.installed_login == 0)
}
