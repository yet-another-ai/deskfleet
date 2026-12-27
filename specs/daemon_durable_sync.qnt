// Central already knows sequence 1. A local write commits without any
// notification. The head and history use independent transports. History
// succeeds while the head is delayed, including across a new handshake.
module daemon_durable_sync {
  type Outbox = {
    op: str, version: int, dirty: bool, pending: int, head: int, history: int,
  }
  var r: Outbox
  action init = r' = {
    op: "init", version: 1, dirty: false, pending: 0, head: 1, history: 1,
  }
  action commit = all {
    r.version < 5,
    r' = r.with("op", "commit").with("version", r.version + 1).with("dirty", true),
  }
  action discover = all {
    r.dirty, r.pending == 0, r.head < r.version,
    r' = r.with("op", "discover").with("pending", r.version).with("history", r.version),
  }
  action delayed = all {
    r.pending > 0,
    r' = r.with("op", "delayed").with("history", r.version),
  }
  action deliver = all {
    r.pending > 0,
    r' = r.with("op", "deliver").with("head", r.pending).with("pending", 0),
  }
  // A current history handshake does not acknowledge a missing head.
  action reconnect = all {
    r.pending > 0, r.history == r.version,
    r' = r.with("op", "reconnect").with("pending", 0).with("head", r.version),
  }
  action confirm(racing: bool): bool = all {
    r.dirty, r.pending == 0, r.head == r.version, r.history == r.version,
    not(racing) or r.version < 5,
    val current = if (racing) r.version + 1 else r.version
    r' = r.with("op", if (racing) "race" else "confirm")
      .with("dirty", current != r.version).with("version", current),
  }
  action idle = all { not(r.dirty), r' = r.with("op", "idle") }
  action step = any { commit, discover, delayed, deliver, reconnect, confirm(true), confirm(false), idle }

  val inv_retained_until_both_acks = r.dirty or (r.head == r.version and r.history == r.version)
  val inv_issued_watermark = r.head <= r.history and r.pending <= r.history and r.history <= r.version
  val inv_racing_write = r.op != "race" or (r.dirty and r.head < r.version)

  run lost_notification = init.then(commit).then(discover).then(delayed)
    .then(deliver).then(confirm(false)).expect(not(r.dirty))
  run two_commits_one_version = init.then(commit).then(commit).then(discover)
    .then(deliver).then(confirm(false)).expect(r.head == 3 and not(r.dirty))
  run late_head = init.then(commit).then(discover).then(commit).then(delayed)
    .then(deliver).expect(r.dirty and r.head == 2 and r.history == 3)
  run restart_during_send = init.then(commit).then(discover).then(commit).then(delayed)
    .then(reconnect).then(confirm(false)).expect(not(r.dirty) and r.head == 3)
  run compare_and_delete = init.then(commit).then(discover).then(deliver).then(confirm(true))
    .then(discover).then(deliver).then(confirm(false)).expect(not(r.dirty) and r.head == 3)
}
