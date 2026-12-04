// One reserve operation ID at one Team registration. A natural Session ID can
// become known through either confirmation or synchronized history.
module server_session_admission {
  type Seat = { status: str, session: int, first_binding: int, released: bool }
  var seat: Seat
  action init = seat' = { status: "absent", session: 0, first_binding: 0, released: false }
  action reserve = all { seat.status == "absent", seat' = seat.with("status", "reserved") }
  action bind_history(id: int): bool = all {
    seat.status == "reserved", seat.session == 0,
    seat' = seat.with("session", id).with("first_binding", id),
  }
  action confirm(id: int): bool = all {
    seat.status.in(Set("reserved", "committed")), seat.session == 0 or seat.session == id,
    seat' = seat.with("session", id).with("first_binding", if (seat.first_binding == 0) id else seat.first_binding).with("status", "committed"),
  }
  action cancel = all {
    seat.status.in(Set("reserved", "released")), seat' = seat.with("status", "released").with("released", true),
  }
  action release(id: int, generation_matches: bool): bool = all {
    seat.status != "absent", seat.session == id, generation_matches,
    seat' = seat.with("status", "released").with("released", true),
  }
  // Idempotent lookup and confirming an already-released matching binding return the stored row.
  action replay = all { seat.status != "absent", seat' = seat }
  action step = any { reserve, bind_history(1), bind_history(2), confirm(1), confirm(2),
    cancel, release(1, true), release(2, true), replay }
  val inv_binding_is_stable = seat.session == seat.first_binding
  val inv_released_is_terminal = not(seat.released) or seat.status == "released"
  val inv_commit_has_session = seat.status != "committed" or seat.session != 0
  run history_then_confirmation = init.then(reserve).then(bind_history(1)).then(confirm(1))
    .expect(seat.status == "committed").then(confirm(2).fail())
  run deletion_is_generation_scoped = init.then(reserve).then(confirm(1)).then(release(1, false).fail())
  run released_replay_does_not_reopen = init.then(reserve).then(confirm(1)).then(release(1, true))
    .then(replay).expect(seat.status == "released")
}
