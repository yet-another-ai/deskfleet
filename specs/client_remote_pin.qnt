// A saved pin outlives a Machine's presence on the Team roster. A pending
// read belongs only to the registration that started it. A catalog hint
// during the read requests one trailing read, even if the hint is repeated.
module client_remote_pin {
  type Pin = {
    op: str, listed: bool, pinned: bool, revision: int, title: int,
    request: int, archive: bool, retired: bool, queued: bool, reads: int,
  }
  var r: Pin

  action init = r' = {
    op: "init", listed: true, pinned: true, revision: 1, title: 1,
    request: 0, archive: false, retired: false, queued: false, reads: 1,
  }
  val nextRev = r.revision + 1
  action hold(archive: bool): bool = all {
    r.listed, r.pinned, r.request == 0,
    r' = r.with("op", "hold").with("archive", archive).with("revision", nextRev)
      .with("request", nextRev).with("reads", r.reads + 1),
  }
  action hint = {
    val busy = r.request > 0 and not(r.retired)
    val read = r.listed and r.pinned and not(busy)
    r' = r.with("op", "hint").with("revision", nextRev).with("queued", busy)
      .with("reads", if (read) r.reads + 1 else r.reads)
      .with("title", if (read) nextRev else r.title)
  }
  action leave = all {
    r.listed,
    r' = r.with("op", "leave").with("listed", false)
      .with("retired", r.request > 0).with("queued", false),
  }
  action rejoin = all {
    not(r.listed),
    r' = r.with("op", "rejoin").with("listed", true).with("revision", nextRev)
      .with("title", if (r.pinned) nextRev else r.title)
      .with("reads", if (r.pinned) r.reads + 1 else r.reads),
  }
  action settle = all {
    r.request > 0,
    val drop = not(r.retired) and r.archive and not(r.queued)
    r' = r.with("op", "settle").with("request", 0).with("retired", false)
      .with("pinned", r.pinned and not(drop)).with("queued", false)
      .with("title", if (r.retired or drop) r.title else r.revision)
      .with("reads", if (r.queued) r.reads + 1 else r.reads),
  }
  action step = any { hold(true), hold(false), hint, leave, rejoin, settle }

  val inv_title_observed = r.title > 0 and r.title <= r.revision
  val inv_queued_owner = not(r.queued) or (r.listed and r.pinned and r.request > 0 and not(r.retired))
  val inv_current_pin = not(r.listed and r.pinned) or (r.request > 0 and not(r.retired)) or r.title == r.revision

  run late_archive_after_removal = init.then(hold(true)).then(leave).then(settle).expect(r.pinned)
  run rejoin_before_response = init.then(hold(false)).then(leave).then(rejoin)
    .then(settle).expect(r.title == 3 and r.reads == 3)
  run cancel_queued_refresh = init.then(hold(false)).then(hint).then(leave).then(settle)
    .expect(r.reads == 2 and r.title == 1)
  run restored_during_read = init.then(hold(true)).then(hint).then(hint).then(settle)
    .expect(r.pinned and r.title == 4 and r.reads == 3)
  run archive_stays_unpinned = init.then(hold(true)).then(settle).then(hint).expect(not(r.pinned))
}
