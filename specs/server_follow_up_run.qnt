// One existing SQLite run, one background snapshot held across user commands.
// Every completed write merges the latest row in a transaction on the catalog.
module server_follow_up_run {
  type Record = { rank: int, delivered: bool, archived: bool }
  type State = {
    row: Record, pending: bool, observed: Record, user_archived: bool,
    highest_rank: int, delivery_seen: bool,
  }
  var s: State
  action init = {
    val row = { rank: 0, delivered: false, archived: false }
    s' = { row: row, pending: false, observed: row, user_archived: false,
      highest_rank: 0, delivery_seen: false }
  }
  action set_archive(archived: bool): bool = {
    s' = s.with("row", s.row.with("archived", archived)).with("user_archived", archived)
  }
  action snapshot = all {
    not(s.pending), s' = s.with("observed", s.row).with("pending", true),
  }
  action progress(rank: int, delivered: bool): bool = all {
    rank >= 0, rank <= 2,
    s' = s.with("row", s.row.with("rank", if (rank > s.row.rank) rank else s.row.rank)
        .with("delivered", s.row.delivered or (rank >= s.row.rank and delivered)))
      .with("highest_rank", if (rank > s.highest_rank) rank else s.highest_rank)
      .with("delivery_seen", s.delivery_seen or (rank >= s.highest_rank and delivered)),
  }
  // Late writers can supply their entire earlier run, including its archive bit.
  // The merge reads archive metadata from the committed row.
  action finish_snapshot = all {
    s.pending,
    s' = s.with("pending", false)
      .with("row", { rank: if (s.observed.rank > s.row.rank) s.observed.rank else s.row.rank,
        delivered: s.row.delivered or s.observed.delivered, archived: s.row.archived }),
  }
  action step = any {
    set_archive(true), set_archive(false), snapshot, finish_snapshot,
    progress(0, false), progress(1, false), progress(2, true),
  }
  val inv_last_archive_command_wins = s.row.archived == s.user_archived
  val inv_no_lost_progress = s.row.rank == s.highest_rank and s.row.delivered == s.delivery_seen

  run restore_survives_late_archived_snapshot =
    init.then(set_archive(true)).then(snapshot).then(set_archive(false))
      .then(finish_snapshot).expect(not(s.row.archived))
  run archive_and_delivery_survive_late_active_snapshot =
    init.then(snapshot).then(progress(2, true)).then(set_archive(true))
      .then(finish_snapshot).expect(s.row.archived and s.row.rank == 2 and s.row.delivered)
  run completion_survives_late_claim =
    init.then(progress(2, true)).then(progress(0, false))
      .expect(s.row.rank == 2 and s.row.delivered)
}
