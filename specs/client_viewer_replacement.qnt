// One native window has already requested its first desktop grant. Model two
// subsequent Connect/Disconnect intents and the first replacement attempt.
// native-desktop-session.ts serializes transitions; native-desktop-attempt.ts
// waits for pendingGrant before closing the old grant. Stop acknowledgement and
// grant release may arrive in either order. SDP, codecs and media are abstracted.
module client_viewer_replacement {
  type State = {
    command: int, wantConnect: bool, completed: int, worker: int,
    closed: bool, oldAttempt: bool, grant: str, stop: str, opened: int,
  }
  var s: State

  action init = s' = {
    command: 0, wantConnect: true, completed: 0, worker: 0, closed: false,
    oldAttempt: true, grant: "pending", stop: "idle", opened: 0,
  }

  // The controller invalidates callbacks immediately, even while the previous
  // transition is awaiting release. A second command can change its intention.
  action command(connect: bool): bool = all {
    not(s.closed), s.command < 2, s.opened == 0,
    s' = s.with("command", s.command + 1).with("wantConnect", connect),
  }

  action begin = all {
    not(s.closed), s.worker == 0, s.completed < s.command,
    s' = s.with("worker", s.completed + 1)
      .with("stop", if (s.oldAttempt) "pending" else s.stop)
      .with("grant", if (s.grant == "releaseFailed") "held" else s.grant),
  }

  action grant_result(issued: bool): bool = all {
    s.grant == "pending",
    s' = s.with("grant", if (issued) "held" else "absent"),
  }

  action release_result(success: bool): bool = all {
    s.grant == "held", s.worker != 0 or s.closed,
    s' = s.with("grant", if (success) "released" else "releaseFailed"),
  }

  action stop_result(success: bool): bool = all {
    s.stop == "pending",
    s' = s.with("stop", if (success) "ack" else "failed"),
  }

  action finish = {
    val cleanupOk = not(s.oldAttempt) or
      (s.stop == "ack" and Set("released", "absent").contains(s.grant))
    all {
      s.worker != 0,
      not(s.oldAttempt) or (Set("ack", "failed").contains(s.stop) and
        Set("released", "absent", "releaseFailed").contains(s.grant)),
      s' = s.with("completed", s.worker).with("worker", 0)
        .with("oldAttempt", s.oldAttempt and not(cleanupOk))
        .with("opened", if (cleanupOk and not(s.closed) and
          s.worker == s.command and s.wantConnect) s.worker else 0),
    }
  }

  // Closing the native window is immediate. The central release can finish later.
  action close = all {
    not(s.closed), s.opened == 0,
    s' = s.with("closed", true).with("stop", if (s.stop == "pending") "failed" else s.stop),
  }

  action step = any {
    command(true), command(false), begin, grant_result(true), grant_result(false),
    release_result(true), release_result(false), stop_result(true), stop_result(false),
    finish, close, s' = s,
  }

  val inv_owned_replacement = s.opened == 0 or
    (not(s.closed) and s.wantConnect and s.opened == s.command)
  val inv_old_resources_retired = s.opened == 0 or
    (not(s.oldAttempt) and s.stop == "ack" and Set("released", "absent").contains(s.grant))

  run delayed_grant_must_be_released = init.then(command(true)).then(begin)
    .then(stop_result(true)).then(grant_result(true)).then(finish.fail())

  run success_after_both_completions = init.then(command(true)).then(begin)
    .then(grant_result(true)).then(release_result(true)).then(stop_result(true))
    .then(finish).expect(s.opened == 1)

  run disconnect_supersedes_queued_connect = init.then(command(true)).then(begin)
    .then(command(false)).then(grant_result(false)).then(stop_result(true))
    .then(finish).then(begin).then(finish)
    .expect(s.completed == 2 and not(s.oldAttempt) and s.opened == 0)

  run retry_failed_release = init.then(grant_result(true)).then(command(true)).then(begin)
    .then(stop_result(true)).then(release_result(false)).then(finish)
    .expect(s.oldAttempt and s.opened == 0)
    .then(command(true)).then(begin).then(release_result(true)).then(stop_result(true))
    .then(finish).expect(s.opened == 2)

  run close_while_releasing = init.then(command(true)).then(begin).then(close)
    .then(grant_result(true)).then(release_result(true)).then(finish)
    .expect(s.closed and s.opened == 0)
}
