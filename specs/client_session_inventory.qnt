// One Session has two metadata versions at sequence 1 (running, permission)
// and a question at sequence 2. A second Session belongs to full lists only.
// Each lane has one outstanding request. Replies can complete in either order.
module client_session_inventory {
  type Inventory = {
    op: str, ticket: int, full: int, scoped: int, before: int, applied: int,
    reply: int, row: int, other: bool, archived: bool,
    priorRow: int, priorTicket: int, issued: int,
  }
  var r: Inventory
  pure def seq(row: int): int = if (row == 3) 2 else if (row == 0) 0 else 1

  action init = r' = {
    op: "init", ticket: 0, full: 0, scoped: 0, before: 0, applied: 0,
    reply: 0, row: 0, other: false, archived: false,
    priorRow: 0, priorTicket: 0, issued: 0,
  }
  action listAll = all {
    r.full == 0,
    r' = r.with("op", "all").with("ticket", r.ticket + 1)
      .with("full", r.ticket + 1).with("before", r.row),
  }
  action listOne = all {
    r.scoped == 0,
    r' = r.with("op", "one").with("ticket", r.ticket + 1).with("scoped", r.ticket + 1),
  }
  action deliver(wide: bool, value: int): bool = all {
    (if (wide) r.full else r.scoped) > 0,
    // A scoped miss never proves absence. A full miss also needs a
    // stable event sequence and no newer read of the same Session.
    val issued = if (wide) r.full else r.scoped
    val removed = wide and value == 0 and r.before > 0 and seq(r.before) == seq(r.row) and issued > r.applied
    val newer = seq(value) > seq(r.row) and (r.row > 0 or issued > r.applied)
    val accept = removed or newer or (value > 0 and seq(value) == seq(r.row) and issued > r.applied)
    val settled = if (wide) r.with("op", "full").with("full", 0).with("other", true)
      else r.with("op", "scoped").with("scoped", 0)
    r' = settled.with("reply", value)
      .with("priorRow", r.row).with("priorTicket", r.applied).with("issued", issued)
      .with("row", if (accept) value else r.row)
      .with("applied", if (accept) issued else r.applied)
      .with("archived", r.archived and not(removed or newer)),
  }
  action archive = all {
    r.row > 0, not(r.archived),
    r' = r.with("op", "archive").with("archived", true),
  }
  action step = any {
    listAll, listOne, archive,
    deliver(true, 0), deliver(true, 1), deliver(true, 2), deliver(true, 3),
    deliver(false, 0), deliver(false, 1), deliver(false, 2), deliver(false, 3),
  }

  val inv_archive_requires_session = not(r.archived) or r.row > 0
  val inv_known_order = r.applied <= r.ticket and (r.row == 0 or r.applied > 0)
  val inv_independent_lanes = r.full == 0 or r.full != r.scoped
  // Check what the last reply actually changed, including rejected replies.
  val inv_sequence_floor = r.row == 0 or seq(r.row) >= seq(r.priorRow)
  val inv_stale_reply = r.issued >= r.priorTicket or
    (r.priorRow > 0 and seq(r.reply) > seq(r.priorRow)) or r.row == r.priorRow
  val inv_confirmed_removal = not(r.op == "full" or r.op == "scoped") or r.row != 0 or r.priorRow == 0 or
    (r.op == "full" and r.reply == 0 and seq(r.before) == seq(r.priorRow) and r.issued > r.priorTicket)

  run stale_hint_after_inventory = init.then(listOne).then(listAll)
    .then(deliver(true, 2)).then(deliver(false, 1)).expect(r.row == 2)
  run stale_inventory_after_hint = init.then(listAll).then(listOne)
    .then(deliver(false, 2)).then(deliver(true, 1)).expect(r.row == 2 and r.other)
  run newer_hint_survives_absence = init.then(listAll).then(deliver(true, 1))
    .then(listAll).then(listOne).then(deliver(true, 0)).then(deliver(false, 3)).expect(r.row == 3)
  run stale_hint_after_absence = init.then(listAll).then(deliver(true, 1))
    .then(listOne).then(listAll).then(deliver(true, 0)).then(deliver(false, 1)).expect(r.row == 0)
  run absence_after_stale_hint = init.then(listAll).then(deliver(true, 1))
    .then(listOne).then(listAll).then(deliver(false, 2)).then(deliver(true, 0)).expect(r.row == 0)
  run sequence_beats_request_order = init.then(listOne).then(listAll)
    .then(deliver(false, 3)).then(deliver(true, 2)).expect(r.row == 3)
  run filtered_miss_preserves_membership = init.then(listAll).then(deliver(true, 3))
    .then(listOne).then(deliver(false, 0)).expect(r.row == 3 and r.other)
  run archived_activity_is_silent = init.then(listOne).then(deliver(false, 1))
    .then(archive).then(listAll).then(deliver(true, 2)).expect(r.archived)
}
