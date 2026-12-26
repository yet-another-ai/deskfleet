// One completed turn. Events 1..5 are acceptance, dispatch, answer,
// delivery receipt and completion. Central can have just 0 or 3 of them.
// For the long turn, replace the answer with 26 chunks. Two reader
// windows overlap, but neither can hold both ends.
module client_session_history {
  type Reader = {
    op: str, phase: str, snapshot: int, available: int,
    first: int, cursor: int, detached: bool,
  }
  var r: Reader

  action init = r' = {
    op: "init", phase: "closed", snapshot: 5, available: 0,
    first: 0, cursor: 0, detached: false,
  }

  // first is the lower edge of the staged suffix. An empty interval
  // carries no evidence that any event was read.
  action open(ack: int): bool = all {
    r.phase == "closed",
    r' = r.with("op", "open").with("available", ack).with("first", ack + 1)
      .with("phase", if (ack == 0) "preview" else "tail"),
  }
  action page(width: int): bool = all {
    r.phase == "tail",
    val start = if (r.first > width) r.first - width else 1
    r' = if (start > 2)
      r.with("op", "page").with("first", start)
    else
      r.with("op", "page").with("first", start).with("phase", "ready").with("cursor", r.available),
  }
  action empty = all {
    r.phase == "tail", r.first > r.available,
    r' = r.with("op", "empty").with("phase", "forward"),
  }
  action forward(found: bool): bool = all {
    r.phase == "forward",
    r' = if (found)
      r.with("op", "recover").with("phase", "ready").with("first", 1).with("cursor", r.available)
    else
      r.with("op", "missing").with("phase", "error"),
  }
  // The disk preview has rows, but no verified position to page from.
  action fill = all {
    r.phase == "preview",
    r' = r.with("op", "fill"),
  }
  action reconnect = all {
    r.phase == "error" or r.phase == "preview" or (r.phase == "ready" and r.available < r.snapshot),
    r' = r.with("op", "reconnect").with("phase", "ready").with("available", r.snapshot)
      .with("cursor", r.snapshot).with("first", if (r.cursor == 0) 1 else r.first),
  }
  // Eight two-event pages cover 15..30. The dispatch is outside the
  // window, while the receipt and final answer are inside it.
  action long_turn = all {
    r.phase == "closed",
    r' = r.with("op", "long").with("phase", "ready").with("snapshot", 30)
      .with("available", 30).with("first", 15).with("cursor", 30),
  }
  action earlier = all {
    r.phase == "ready", r.first > 1, not(r.detached),
    r' = r.with("op", "earlier").with("first", 1).with("detached", r.snapshot == 30),
  }
  action later = all {
    r.detached,
    r' = r.with("op", "later").with("detached", false).with("first", 15),
  }
  action step = any {
    open(0), open(3), open(5), long_turn, page(1), page(2), page(5),
    empty, forward(true), forward(false), fill, reconnect, earlier, later,
    all { r.phase == "ready", r' = r.with("op", "idle") },
  }

  val inv_no_phantom_progress = r.cursor <= r.available and r.available <= r.snapshot
    and (r.cursor == 0 or (r.first > 0 and r.first <= r.cursor))
  val inv_atomic_read = if (r.phase == "ready") r.cursor == r.available else r.cursor == 0
  val inv_short_answer_visible = r.snapshot != 5 or r.phase != "ready"
    or (r.first <= 3 and r.cursor >= 3 and not(r.detached))
  val inv_detached_only_for_long_turn = not(r.detached) or (r.snapshot == 30 and r.first == 1)

  run controls_hide_answer = init.then(open(5)).then(page(2)).then(page(2))
    .expect(r.first == 2 and r.cursor == 5)
  run empty_suffix_then_forward = init.then(open(5)).then(empty).then(forward(true))
    .expect(r.first == 1 and r.cursor == 5)
  run missing_range_then_retry = init.then(open(5)).then(empty).then(forward(false))
    .expect(r.cursor == 0).then(reconnect).expect(r.cursor == 5)
  run partial_replica_then_reconnect = init.then(open(3)).then(page(2)).then(earlier)
    .expect(not(r.detached) and r.cursor == 3).then(reconnect).expect(r.cursor == 5)
  run disk_before_replication = init.then(open(0)).then(fill).expect(r.cursor == 0)
    .then(reconnect).expect(r.cursor == 5)
  run long_turn_across_input_anchor = init.then(long_turn).then(earlier)
    .expect(r.detached).then(later).expect(not(r.detached))
}
