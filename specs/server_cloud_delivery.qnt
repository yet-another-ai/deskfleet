// One hosted Session, two Team identities and one operation key. The first
// receipt lookup can precede archive. Dispatch reacquires the Session lock
// and rechecks both the saved result and active status before calling Eve.
module server_cloud_delivery {
  type State = { phase: str, receipt: str, pending: bool, deliveries: int,
    delivered_while_inactive: bool, was_deleted: bool }
  var s: State
  action init = s' = { phase: "active", receipt: "none", pending: false,
    deliveries: 0, delivered_while_inactive: false, was_deleted: false }
  action archive = all { s.phase != "deleted", s' = s.with("phase", "archived") }
  action restore = all { s.phase != "deleted", s' = s.with("phase", "active") }
  action remove(owner: bool): bool = all {
    owner, s' = s.with("phase", "deleted").with("was_deleted", true),
  }
  // Quota admits a new receipt. Its owner can retry a matching reservation.
  action reserve(owner: bool, admitted: bool, matching: bool): bool = all {
    owner, s.phase == "active", matching, s.receipt != "saved",
    s.receipt == "reserved" or admitted,
    s' = s.with("receipt", "reserved").with("pending", true),
  }
  action dispatch = all {
    s.pending, s.phase == "active", s.receipt == "reserved",
    s' = s.with("receipt", "saved").with("pending", false).with("deliveries", s.deliveries + 1)
      .with("delivered_while_inactive", s.phase != "active"),
  }
  action interrupted = all { s.pending, s' = s.with("pending", false) }
  // An archived Session can return a completed operation without forwarding it.
  action replay(owner: bool, matching: bool): bool = all {
    owner, matching, s.phase != "deleted", s.receipt == "saved", s' = s,
  }
  action step = any { archive, restore, remove(true), remove(false), reserve(true, true, true),
    reserve(true, false, true), reserve(true, true, false), reserve(false, true, true), dispatch,
    interrupted, replay(true, true), replay(false, true), replay(true, false), s' = s }
  val inv_dispatch_requires_active = not(s.delivered_while_inactive)
  val inv_receipt_prevents_redispatch = s.deliveries <= 1 and ((s.receipt == "saved") == (s.deliveries == 1))
  val inv_tombstone_final = not(s.was_deleted) or s.phase == "deleted"
  run archive_during_delivery = init.then(reserve(true, true, true)).then(archive).then(dispatch.fail())
  run saved_reply_after_archive = init.then(reserve(true, true, true)).then(dispatch).then(archive)
    .then(replay(true, true)).then(replay(true, false).fail())
  run foreign_receipt_is_private = init.then(reserve(true, true, true)).then(dispatch).then(replay(false, true).fail())
  run foreign_delete_is_denied = init.then(remove(false).fail())
  run owner_replays_delete = init.then(remove(true)).then(remove(true)).then(restore.fail())
  run retry_existing_reservation = init.then(reserve(true, true, true)).then(interrupted)
    .then(reserve(true, false, true)).then(dispatch).expect(s.deliveries == 1)
}
