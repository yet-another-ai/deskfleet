// Two Sessions are at event 400 of 600. The next round already owns both
// continuations when it suspends to send a third Session's first page.
module daemon_history_round {
  type Round = {
    op: str, held: bool, first: bool, second: bool, bound: int,
    firstSent: int, secondSent: int, retry: bool, attempts: int,
  }
  var r: Round

  action init = r' = {
    op: "init", held: true, first: true, second: true, bound: 600,
    firstSent: 400, secondSent: 400, retry: false, attempts: 1,
  }

  action removeFirst = all {
    r.held, r.first,
    r' = r.with("op", "removeFirst").with("first", false),
  }
  action removeSecond = all {
    r.held, r.second,
    r' = r.with("op", "removeSecond").with("second", false),
  }
  action advanceTail = all {
    r.held, r.second, r.bound < 603,
    r' = r.with("op", "append").with("bound", r.bound + 1),
  }
  action settle(ok: bool): bool = all {
    r.held,
    r' = r.with("op", if (ok) "accept" else "fail").with("held", false).with("retry", not(ok))
      .with("firstSent", if (r.first) 600 else 400)
      .with("secondSent", if (r.second) 600 else 400),
  }
  action drain = all {
    not(r.held),
    r' = r.with("op", "drain").with("secondSent", if (r.second) r.bound else 400)
      .with("attempts", if (r.retry) 2 else r.attempts).with("retry", false),
  }
  action step = any { removeFirst, removeSecond, advanceTail, settle(true), settle(false), drain }

  val inv_retired = (r.first or r.firstSent == 400) and (r.second or r.secondSent == 400)
  val inv_progress = r.held or ((not(r.first) or r.firstSent == 600) and (not(r.second) or r.secondSent >= 600))
  val inv_bound = r.op == "drain" or r.secondSent <= 600
  val inv_recapture = r.op != "drain" or not(r.second) or r.secondSent == r.bound
  val inv_isolation = r.attempts == 1 or (r.attempts == 2 and not(r.retry))

  run delete_neighbor = init.then(removeFirst).then(settle(true)).expect(r.secondSent == 600)
  run write_behind_fixed_page = init.then(advanceTail).then(removeFirst).then(settle(false))
    .expect(r.secondSent == 600).then(drain).expect(r.secondSent == 601 and r.attempts == 2)
  run drop_pending = init.then(advanceTail).then(removeSecond).then(settle(true)).then(drain)
    .expect(r.secondSent == 400 and r.firstSent == 600)
}
