// One registration. The publisher coalesces dirty work, the server assigns
// contiguous positions, and the reader observes one frozen page at a time.
// No publish requires a hint. The matching test drives the real client.
module client_sync_convergence {
  type State = {
    op: str, dirty: bool, head: int, floor: int, epoch: int,
    applied: int, generation: int, cut: int, capture: int, reset: bool,
    previous: int, priorEpoch: int, retained: int,
  }
  var r: State
  action init = r' = {
    op: "init", dirty: false, head: 0, floor: 0, epoch: 1,
    applied: 0, generation: 1, cut: -1, capture: 0, reset: false,
    previous: 0, priorEpoch: 1, retained: 0,
  }
  action write = all {
    r.head < 6,
    r' = r.with("op", "write").with("dirty", true),
  }
  action publish = all {
    r.dirty,
    r' = r.with("op", "publish").with("dirty", false).with("head", r.head + 1),
  }
  action prune = all {
    r.floor < r.head,
    r' = r.with("op", "prune").with("floor", r.head),
  }
  action replace = all {
    r.epoch < 3, r.cut < 0,
    r' = r.with("op", "replace").with("epoch", r.epoch + 1)
      .with("head", 0).with("floor", 0).with("dirty", false),
  }
  val stale = r.generation != r.epoch or r.applied != r.head
  // Begin a read. Failure is not an acknowledgement. A cut remains
  // immutable even if a newer commit arrives before application.
  action probe = all {
    r.cut < 0, stale,
    r' = r.with("op", "probe").with("cut", r.head).with("capture", r.epoch)
      .with("reset", r.generation != r.epoch or r.applied < r.floor)
      .with("previous", r.applied).with("priorEpoch", r.generation).with("retained", r.floor),
  }
  action rejectPage = all {
    r.cut >= 0,
    r' = r.with("op", "fail").with("cut", -1),
  }
  action applyPage = all {
    r.cut >= 0,
    r' = r.with("op", "apply").with("cut", -1).with("applied", r.cut).with("generation", r.capture),
  }
  action restart = r' = r.with("op", "restart").with("cut", -1)
    .with("applied", r.head).with("generation", r.epoch)
  // One fair, failure-free round with no intervening writes. A second
  // probe after an older in-flight read can be needed even without a hint.
  action recover = all {
    val target = if (r.dirty) r.head + 1 else r.head
    val seen = if (r.cut >= 0) r.cut else r.applied
    val source = if (r.cut >= 0) r.capture else r.generation
    val rebuild = source != r.epoch or seen < r.floor
    val count = if (target > seen) target - seen else 0
    val cursor = if (rebuild) target else seen + count
    r' = r.with("op", "recover").with("dirty", false).with("head", target)
      .with("generation", if (rebuild) r.epoch else source).with("applied", cursor).with("cut", -1),
  }
  action duplicate = all {
    not(stale), r.cut < 0,
    r' = r.with("op", "duplicate"),
  }
  action step = any { write, publish, prune, replace, probe, rejectPage, applyPage, restart, recover, duplicate }

  val inv_watermarks = r.floor <= r.head and (r.generation != r.epoch or r.applied <= r.head)
  val inv_unacknowledged = (r.cut < 0 and r.op != "fail") or
    (r.applied == r.previous and r.generation == r.priorEpoch)
  val inv_contiguous = r.cut < 0 or (r.capture == r.epoch and r.cut <= r.head and
    (r.reset or (r.capture == r.generation and r.retained <= r.applied and r.applied < r.cut)))
  val inv_quiet_round = r.op != "recover" or (not(stale) and not(r.dirty) and r.cut < 0)

  run lostFinalNotification = init.then(write).then(publish).then(probe).then(applyPage).expect(not(stale))
  run pruneDuringRead = init.then(write).then(publish).then(probe).then(write).then(publish)
    .then(prune).then(applyPage).then(probe).expect(r.reset).then(applyPage).expect(not(stale))
  run lostAck = init.then(write).then(publish).then(probe).then(rejectPage).then(probe)
    .then(applyPage).then(duplicate).expect(not(stale))
  run oldSnapshot = init.then(write).then(publish).then(probe).then(write).then(publish)
    .then(applyPage).expect(stale).then(recover).expect(not(stale))
  run replacement = init.then(write).then(recover).then(replace).then(write).then(publish)
    .then(probe).expect(r.reset).then(applyPage).expect(not(stale))
  run restartMidRead = init.then(write).then(publish).then(probe).then(restart).then(recover).expect(not(stale))
}
