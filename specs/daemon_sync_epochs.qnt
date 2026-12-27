// An admitted Session and a held inventory POST. A second Session is created
// before that request settles. Each ordinary write includes a 40ms scheduler
// window. A response can arrive after cancellation, even across reconnects.
module daemon_sync_epochs {
  type Epochs = {
    op: str, online: bool, held: bool, retired: bool, version: int,
    admitted: bool, visible: int, resumed: bool, expired: bool,
  }
  var r: Epochs

  action init = r' = {
    op: "init", online: true, held: true, retired: false, version: 0,
    admitted: false, visible: 0, resumed: false, expired: false,
  }

  action write = all {
    val newer = r.version + 1
    r' = r.with("op", "write").with("version", newer)
      .with("visible", if (r.online and r.admitted) newer else r.visible),
  }

  action disconnect = all {
    r.version > 0, r.online,
    r' = r.with("op", "disconnect").with("online", false).with("retired", r.held),
  }

  // A fresh handshake and a head each take one normal dispatch window.
  action reconnect = all {
    not(r.online),
    r' = r.with("op", "reconnect").with("online", true).with("resumed", true)
      .with("admitted", true).with("visible", r.version),
  }

  // Let the replacement deadline elapse, then allow both dispatch windows.
  action deadline = all {
    r.online, r.version > 0, r.held, not(r.retired),
    r' = r.with("op", "deadline").with("retired", true).with("expired", true)
      .with("admitted", true).with("visible", r.version),
  }

  // A current completion, including failure, can release the waiting change.
  // A retired completion is never allowed to acknowledge the new inventory.
  action settle(ok: bool): bool = all {
    r.version > 0, r.held,
    val dispatch = r.online and not(r.retired)
    r' = r.with("op", if (ok) "accept" else "reject")
      .with("held", false).with("retired", false)
      .with("admitted", r.admitted or dispatch)
      .with("visible", if (dispatch) r.version else r.visible),
  }

  action step = any { write, disconnect, reconnect, deadline, settle(true), settle(false) }

  val inv_admission = r.visible == 0 or r.admitted
  val inv_fenced = not(r.retired) or r.held
  val inv_order = r.visible <= r.version
  val inv_progress = not(r.online) or (r.held and not(r.retired)) or r.visible == r.version
  val inv_bounded = not(r.online and (r.resumed or r.expired)) or r.visible == r.version

  run old_transport_never_returns = init.then(write).then(disconnect).then(write)
    .then(reconnect).expect(r.held and r.visible == 2)
  run superseded_response = init.then(write).then(deadline).then(settle(true)).then(write)
    .expect(r.visible == 2)
  run offline_reply = init.then(write).then(disconnect).then(settle(true))
    .expect(not(r.admitted)).then(reconnect).expect(r.visible == 1)
  run late_failure = init.then(write).then(disconnect).then(reconnect)
    .then(settle(false)).then(write).expect(r.visible == 2)
}
