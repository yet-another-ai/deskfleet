// In the short turn, events 1..5 are acceptance, dispatch, answer,
// delivery receipt and completion. Central can have just 0 or 3 of them.
// For the long turn, replace the answer with 26 chunks. The two windows
// must meet at a chunk boundary because the entire turn cannot fit.
module client_session_history {
  type Reader = {
    op: str, phase: str, snapshot: int, available: int,
    first: int, last: int, cursor: int,
  }
  var r: Reader

  action init = r' = {
    op: "init", phase: "closed", snapshot: 5, available: 0,
    first: 0, last: 0, cursor: 0,
  }
  // Live events 8 and 9 can reach the journal before 7. A reader who
  // pages up then sees only 1..6, even though there is more to read.
  val waiting = r.phase == "waiting" or r.phase == "jumping"
  val gap = r.phase == "gap" or waiting or r.phase == "reversed" or r.phase == "failed"
  val detached = gap or r.last < r.cursor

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
      r.with("op", "page").with("first", start).with("phase", "ready")
        .with("last", r.available).with("cursor", r.available),
  }
  action empty = all {
    r.phase == "tail", r.first > r.available,
    r' = r.with("op", "empty").with("phase", "forward"),
  }
  action forward(found: bool): bool = all {
    r.phase == "forward",
    r' = if (found)
      r.with("op", "recover").with("phase", "ready").with("first", 1)
        .with("last", r.available).with("cursor", r.available)
    else
      r.with("op", "missing").with("phase", "error"),
  }
  // The disk preview has rows, but no verified position to page from.
  action fill = all {
    r.phase == "preview",
    r' = r.with("op", "fill"),
  }
  action latest_preview = all {
    r.phase == "preview",
    r' = r.with("op", "latest"),
  }
  action reconnect = all {
    r.phase == "error" or r.phase == "preview" or (r.phase == "ready" and r.available < r.snapshot),
    r' = r.with("op", "reconnect").with("phase", "ready").with("available", r.snapshot)
      .with("last", r.snapshot).with("cursor", r.snapshot).with("first", if (r.cursor == 0) 1 else r.first),
  }
  // Eight two-event pages cover 15..30. The dispatch is outside the
  // window, while the receipt and final answer are inside it.
  action long_turn = all {
    r.phase == "closed",
    r' = r.with("op", "long").with("phase", "ready").with("snapshot", 30)
      .with("available", 30).with("first", 15).with("last", 30).with("cursor", 30),
  }
  // Two input/answer/completion triples fit together. The first answer
  // has a paged body. The reader is anchored at the second input.
  action anchored_tail = all {
    r.phase == "closed",
    r' = r.with("op", "anchored").with("phase", "ready").with("snapshot", 6)
      .with("available", 6).with("first", 4).with("last", 6).with("cursor", 6),
  }
  action earlier = all {
    r.phase == "ready", r.first > 1, not(detached),
    r' = r.with("op", "earlier").with("first", 1)
      .with("last", if (r.snapshot == 30) r.first - 1 else r.last),
  }
  action later = all {
    r.phase == "ready", detached,
    r' = r.with("op", "later").with("first", if (r.snapshot == 30) r.last + 1 else r.first)
      .with("last", r.cursor),
  }
  action receive_gap = all {
    r.phase == "ready", r.snapshot == 6, r.first == 4,
    r' = r.with("op", "buffer").with("phase", "buffering"),
  }
  action live_repair = all {
    r.phase == "buffering" or waiting,
    r' = r.with("op", "live").with("phase", "released").with("snapshot", 9)
      .with("available", 9).with("cursor", 9).with("last", 9)
      .with("first", if (r.phase == "jumping") 4 else r.first),
  }
  // The live notification released the reader, but its RPC is still on
  // the wire. A second gap can fail before the previous success arrives.
  action next_gap_fails = all {
    r.phase == "released",
    r' = r.with("op", "new_error").with("phase", "new_error"),
  }
  action settle_released = all {
    r.phase == "released" or r.phase == "new_error",
    r' = if (r.phase == "released") r.with("op", "late_error").with("phase", "ready")
      else r.with("op", "late_success").with("phase", "retryable"),
  }
  action prepend_during_gap = all {
    r.phase == "buffering",
    r' = r.with("op", "gap").with("phase", "gap").with("first", 1),
  }
  action wait_for_gap = all {
    r.phase == "gap",
    r' = r.with("op", "wait").with("phase", "waiting"),
  }
  // An explicit jump can replace the pending edge request. Neither
  // operation owns the underlying live repair or can skip event 7.
  action jump = all {
    r.phase == "gap" or r.phase == "waiting",
    r' = r.with("op", "jump").with("phase", "jumping"),
  }
  action reverse = all {
    waiting,
    r' = r.with("op", "reverse").with("phase", "reversed"),
  }
  action fail_repair = all {
    waiting,
    r' = r.with("op", "fail").with("phase", "failed"),
  }
  action repair = all {
    waiting or r.phase == "reversed" or r.phase == "failed",
    r' = r.with("op", if (r.phase == "failed") "retry" else "repair")
      .with("phase", "ready").with("snapshot", 9).with("available", 9).with("cursor", 9)
      .with("first", if (r.phase == "jumping") 4 else r.first).with("last", if (waiting) 9 else r.last),
  }
  action step = any {
    open(0), open(3), open(5), long_turn, anchored_tail, page(1), page(2), page(5),
    empty, forward(true), forward(false), fill, latest_preview, reconnect, earlier, later,
    receive_gap, live_repair, next_gap_fails, settle_released,
    prepend_during_gap, wait_for_gap, jump, reverse, fail_repair, repair,
    all { r.phase == "ready" or r.phase == "retryable", r' = r.with("op", "idle") },
  }

  val inv_no_phantom_progress = r.last <= r.cursor and r.cursor <= r.available and r.available <= r.snapshot
    and (r.cursor == 0 or (r.first > 0 and r.first <= r.last))
  val inv_atomic_read = if (Set("closed", "preview", "tail", "forward", "error").contains(r.phase))
    r.cursor == 0 else r.cursor == r.available
  val inv_released_read = r.op != "late_success" or (r.phase == "retryable" and r.cursor == 9 and r.last == 9)
  val inv_short_answer_visible = r.snapshot != 5 or r.phase != "ready"
    or (r.first <= 3 and r.last >= 3 and not(detached))
  val inv_gap = not(gap) or (r.snapshot == 6 and r.first == 1 and r.last == 6 and r.cursor == 6)
  val inv_buffered = r.phase != "buffering" or (r.first == 4 and r.last == 6 and r.cursor == 6)
  val inv_detached_window = not(detached) or gap or (r.first == 1 and
    ((r.snapshot == 30 and r.last == 14) or (r.snapshot == 9 and r.last == 6)))
  val inv_anchored_prepend = r.snapshot != 6 or r.op != "earlier" or (r.first == 1 and r.last == 6)

  run controls_hide_answer = init.then(open(5)).then(page(2)).then(page(2))
    .expect(r.first == 2 and r.cursor == 5)
  run empty_suffix_then_forward = init.then(open(5)).then(empty).then(forward(true))
    .expect(r.first == 1 and r.cursor == 5)
  run missing_range_then_retry = init.then(open(5)).then(empty).then(forward(false))
    .expect(r.cursor == 0).then(reconnect).expect(r.cursor == 5)
  run partial_replica_then_reconnect = init.then(open(3)).then(page(2)).then(earlier)
    .expect(not(detached) and r.cursor == 3).then(reconnect).expect(r.cursor == 5)
  run disk_before_replication = init.then(open(0)).then(fill).then(latest_preview).expect(r.cursor == 0)
    .then(reconnect).expect(r.cursor == 5)
  run long_turn_across_input_anchor = init.then(long_turn).then(earlier)
    .expect(r.last == 14 and detached).then(later).expect(r.first == 15 and not(detached))
  run anchored_prepend_keeps_both_turns = init.then(anchored_tail).then(earlier)
    .expect(r.first == 1 and r.last == 6 and not(detached))
  run live_event_fills_gap_before_read = init.then(anchored_tail).then(receive_gap)
    .expect(r.last == 6 and not(detached)).then(live_repair).expect(r.last == 9 and not(detached))
    .then(settle_released).expect(r.phase == "ready")
  run late_success_preserves_next_failure = init.then(anchored_tail).then(receive_gap)
    .then(live_repair).then(next_gap_fails).then(settle_released)
    .expect(r.phase == "retryable" and r.last == 9)
  run live_event_releases_pending_jump = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap)
    .then(jump).then(live_repair).expect(r.last == 9 and not(detached))
  run later_waits_for_live_gap = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap).then(wait_for_gap)
    .expect(r.cursor == 6 and detached).then(repair).expect(r.last == 9 and not(detached))
  run reverse_before_live_repair = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap).then(wait_for_gap)
    .then(reverse).then(repair).expect(r.last == 6 and r.cursor == 9 and detached)
    .then(later).expect(r.last == 9 and not(detached))
  run latest_supersedes_waiting_edge = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap)
    .then(wait_for_gap).then(jump).expect(detached).then(repair)
    .expect(r.first == 4 and r.last == 9 and not(detached))
  run reverse_during_jump = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap).then(jump)
    .then(reverse).then(repair).expect(r.first == 1 and r.last == 6 and detached)
  run latest_failure_keeps_reader = init.then(anchored_tail).then(receive_gap).then(prepend_during_gap).then(jump)
    .then(fail_repair).expect(r.last == 6 and detached).then(repair).expect(detached)
    .then(later).expect(r.last == 9 and not(detached))
}
