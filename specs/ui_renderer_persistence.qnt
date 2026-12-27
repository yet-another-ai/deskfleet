// One persisted sequence (a read marker, delegated completion, or known
// session archive state) in two independent identities. Local requests
// coalesce, another window may write before our timer or pagehide fires.
module ui_renderer_persistence {
  type State = {
    scope: int, dirty: bool, staged: int, writes: int,
    a: int, b: int, expectedA: int, expectedB: int,
  }
  var r: State
  action init = r' = {
    scope: 0, dirty: false, staged: 0, writes: 0,
    a: 0, b: 0, expectedA: 0, expectedB: 0,
  }
  pure def newer(x: int, y: int): int = if (x > y) x else y
  action stage(seq: int): bool = {
    val seen = if (r.dirty) r.staged else if (r.scope == 0) r.a else r.b
    all {
      seq > seen,
      r' = r.with("dirty", true).with("staged", seq)
        .with("expectedA", if (r.scope == 0) newer(seq, r.expectedA) else r.expectedA)
        .with("expectedB", if (r.scope == 1) newer(seq, r.expectedB) else r.expectedB),
    }
  }
  action otherWindow = r' = r.with("a", r.a + 1).with("expectedA", newer(r.expectedA, r.a + 1))
  action flush(changeScope: bool): bool = {
    val saved = if (not(r.dirty)) r
      else if (r.scope == 0) r.with("a", newer(r.a, r.staged))
      else r.with("b", newer(r.b, r.staged))
    r' = saved.with("scope", if (changeScope) 1 - r.scope else r.scope)
      .with("writes", if (r.a != saved.a or r.b != saved.b) r.writes + 1 else r.writes)
      .with("dirty", false).with("staged", 0)
  }
  action step = any { stage(1), stage(2), stage(3), otherWindow, flush(true), flush(false) }
  val inv_a = (if (r.dirty and r.scope == 0) newer(r.a, r.staged) else r.a) == r.expectedA
  val inv_b = (if (r.dirty and r.scope == 1) newer(r.b, r.staged) else r.b) == r.expectedB
  val inv_clean = r.dirty or r.staged == 0

  run coalesced_writes = init.then(stage(1)).then(stage(2)).then(flush(false)).then(flush(false))
    .expect(r.a == 2 and r.writes == 1)
  run newer_external_record = init.then(stage(1)).then(otherWindow).then(otherWindow).then(flush(false))
    .expect(r.a == 2 and not(r.dirty) and r.writes == 0)
  run switch_identity = init.then(stage(3)).then(flush(true)).then(stage(1)).then(flush(false))
    .expect(r.a == 3 and r.b == 1 and r.writes == 2)
}
