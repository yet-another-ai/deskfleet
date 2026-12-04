// One outstanding /api/me request, logout cleanup or mutation preflight across two
// changes of local session identity. Transport status and durable login
// changes both consult the generation that admitted the operation.
module client_account_generation {
  type Account = { generation: int, principal: int, visible: int, admin: bool, pending: str,
    owner: int, captured: int, crossed_write: bool }
  var a: Account
  action init = a' = { generation: 1, principal: 1, visible: 1, admin: false,
    pending: "none", owner: 0, captured: 0, crossed_write: false }
  action begin(kind: str): bool = all {
    a.pending == "none", a.principal != 0,
    a' = a.with("pending", kind).with("owner", a.generation).with("captured", a.principal),
  }
  action change(user: int): bool = all {
    a.generation < 3, a.principal != user,
    a' = a.with("generation", a.generation + 1).with("principal", user).with("visible", user).with("admin", false),
  }
  action status_ok = all {
    a.pending == "status",
    a' = if (a.owner == a.generation) a.with("visible", a.captured).with("admin", a.captured == 1).with("pending", "none")
      else a.with("pending", "none"),
  }
  action unauthorized = all {
    a.pending == "status",
    a' = if (a.owner == a.generation) a.with("principal", 0).with("visible", 0).with("admin", false).with("pending", "none")
      else a.with("pending", "none"),
  }
  action dispatch_write = all {
    Set("preflight", "logout").contains(a.pending), a.owner == a.generation,
    a' = a.with("crossed_write", a.captured != a.principal).with("pending", "none"),
  }
  action discard_preflight = all {
    Set("preflight", "logout").contains(a.pending), a.owner != a.generation, a' = a.with("pending", "none"),
  }
  action step = any { begin("status"), begin("preflight"), begin("logout"), change(0), change(1), change(2),
    status_ok, unauthorized, dispatch_write, discard_preflight, a' = a }
  val inv_display_matches_principal = a.visible == a.principal and (not(a.admin) or a.principal == 1)
  val inv_write_uses_admitting_account = not(a.crossed_write)
  run logout_ignores_old_success = init.then(begin("status")).then(change(0)).then(status_ok)
    .expect(a.visible == 0 and not(a.admin))
  run replacement_ignores_old_unauthorized = init.then(begin("status")).then(change(2)).then(unauthorized)
    .expect(a.visible == 2)
  run replacement_during_logout_cleanup = init.then(begin("logout")).then(change(2)).then(dispatch_write.fail())
  run account_switch_during_preflight = init.then(begin("preflight")).then(change(2)).then(dispatch_write.fail())
}
