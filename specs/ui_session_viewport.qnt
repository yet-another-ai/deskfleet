// SessionConversationPane with one retained row. "origin" is the first
// document pixel in this window. "reader" is the document pixel at the
// top of the viewport before the asynchronous read. Neither is inferred
// from the virtualizer's estimate or the browser's clamped write.
module ui_session_viewport {
  type View = {
    phase: str, kind: str, origin: int, reader: int,
    logical: int, top: int, limit: int, baseline: int, following: bool,
  }
  var v: View
  pure def clamp(y: int, limit: int): int = if (y < 0) 0 else if (y > limit) limit else y
  pure val estimated = 3072
  action init = v' = {
    phase: "open", kind: "", origin: 0, reader: 0,
    logical: 0, top: 0, limit: 35, baseline: 0, following: false,
  }

  // At the top of a 635px page in a 600px viewport, or at the bottom
  // of a detached page whose last response has more chunks to come.
  action request(kind: str): bool = all {
    v.phase == "open",
    val y = if (kind == "earlier") 0 else 3558
    v' = v.with("phase", "reading").with("kind", kind)
      .with("reader", y).with("logical", y).with("top", y)
      .with("limit", if (kind == "earlier") 35 else y),
  }
  action reverse = all {
    v.phase == "reading",
    val y = if (v.kind == "earlier") v.top + 17 else v.top - 17
    v' = v.with("phase", "cancelled").with("reader", y).with("top", y),
  }
  // mayPublish retires a reversed read. Otherwise the Vue adapter tries
  // to move the anchor before Vue patches the list's height.
  action publish = all {
    v.phase == "reading" or v.phase == "cancelled",
    val target = if (v.kind == "earlier") v.logical + estimated else v.logical
    v' = if (v.phase == "cancelled") v.with("phase", "done")
      else v.with("phase", "patch").with("baseline", v.top).with("logical", target).with("top", clamp(target, v.limit)),
  }

  // Actual measured growth can be smaller or larger than the estimate.
  // An extension of the same response adds height *below* the reader.
  action measure(growth: int): bool = all {
    v.phase == "patch",
    val prepend = v.kind == "earlier"
    val target = if (prepend) v.logical + growth - estimated else v.logical
    v' = v.with("phase", "measured").with("origin", if (prepend) -growth else 0)
      .with("limit", v.limit + growth).with("logical", target),
  }
  // A later plan removal changes the response key. Its message survives,
  // but the virtualizer can compensate the entire growth as a new row.
  action rekey(removed: int): bool = all {
    v.phase == "patch", v.kind == "later",
    v' = v.with("phase", "measured").with("kind", "rekey").with("origin", removed)
      .with("limit", v.limit + 950).with("logical", v.logical + 950),
  }
  // On a rekey, settle against the saved message position corrected for
  // the removed prefix. Otherwise retry the virtualizer's intended offset.
  action settle = all {
    v.phase == "measured",
    val y = clamp(if (v.kind == "rekey") v.baseline - v.origin else v.logical, v.limit)
    v' = v.with("phase", "queued").with("top", y).with("baseline", y),
  }

  // On open the first measurements can enqueue scroll before the pane
  // receives its first resize. The pane still owns following the live end.
  action mount = all {
    v.phase == "open",
    v' = v.with("phase", "queued").with("kind", "live").with("following", true)
      .with("reader", 46).with("top", 46).with("baseline", 46).with("limit", 10507),
  }
  // One native event can include the layout write and a new wheel delta.
  action scroll(delta: int): bool = all {
    v.phase == "queued",
    val y = clamp(v.top + delta, v.limit)
    val layout = y == v.baseline
    val follow = if (layout) v.following else y == v.limit
    v' = v.with("phase", "done").with("following", follow)
      .with("top", if (layout and follow) v.limit else y)
      .with("reader", if (v.kind == "live" and delta == 0) v.limit
        else v.origin + clamp(v.reader - v.origin + delta, v.limit)),
  }
  action step = any {
    request("earlier"), request("later"), reverse, publish,
    measure(2820), measure(3880), measure(677), rekey(0), rekey(64), settle, mount,
    scroll(0), scroll(-70), scroll(17),
    all { v.phase == "done", v' = v },
  }

  val inv_browser_range = 0 <= v.top and v.top <= v.limit
  val inv_visible_pixel = if (v.phase == "done" or (v.phase == "queued" and v.kind != "live"))
    v.origin + v.top == v.reader else true
  val inv_detached_join = v.phase != "queued" or v.kind == "live" or not(v.following)

  run clamped_prepend = init.then(request("earlier")).then(publish)
    .expect(v.top == 35 and v.logical == 3072).then(measure(2820)).then(settle)
    .then(scroll(0)).expect(v.top == 2820 and not(v.following))
  run reverse_during_read = init.then(request("earlier")).then(reverse).then(publish)
    .expect(v.phase == "done" and v.limit == 35 and v.top == 17)
  run reverse_after_patch = init.then(request("earlier")).then(publish)
    .then(measure(3880)).then(settle).then(scroll(17)).expect(v.top == 3897)
  run same_response = init.then(request("later")).then(publish)
    .then(measure(677)).then(settle).then(scroll(0)).expect(v.top == 3558 and v.limit == 4235)
  run rekey_response = init.then(request("later")).then(publish).then(rekey(64))
    .expect(v.logical == v.limit).then(settle).expect(v.top == 3494)
    .then(scroll(17)).expect(v.top == 3511 and not(v.following))
  run initial_layout = init.then(mount).then(scroll(0)).expect(v.following and v.top == v.limit)
  run combined_wheel = init.then(mount).then(scroll(17)).expect(not(v.following) and v.top == 63)
}
