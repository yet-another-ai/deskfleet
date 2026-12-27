// A search spans an optional history read and several DOM slices. Query
// replacement, scrolling, and a virtual row replacement can race any yield.
// Two ranges stand for the highlight cap. No partial batch is published.
module ui_renderer {
  type State = {
    query: int, open: bool, row: int, phase: str, owner: int, element: int,
    ranges: int, shown: int, markedRow: int, displayed: int,
    moved: bool, movedBy: int, reader: int,
  }
  var r: State
  action init = r' = {
    query: 0, open: true, row: 0, phase: "idle", owner: -1, element: -1,
    ranges: 0, shown: -1, markedRow: -1, displayed: 0,
    moved: false, movedBy: -1, reader: 0,
  }
  action search = all {
    r.open,
    r' = r.with("phase", "read").with("owner", r.query).with("ranges", 0)
      .with("moved", false),
  }
  action changeQuery(keepOpen: bool): bool = r' =
    r.with("query", r.query + 1).with("open", keepOpen).with("shown", -1)
      .with("markedRow", -1).with("displayed", 0).with("moved", false)
  action reverse = r' = r.with("query", r.query + 1).with("moved", false)
    .with("shown", -1).with("markedRow", -1).with("displayed", 0)
    .with("reader", r.reader + 1)
  action replaceRow = r' = r.with("row", r.row + 1).with("shown", -1)
    .with("markedRow", -1).with("displayed", 0).with("moved", false)
  action page = all {
    r.phase == "read",
    r' = if (r.owner != r.query) r.with("phase", "idle")
      else r.with("phase", "walk").with("element", r.row)
        .with("moved", true).with("movedBy", r.owner).with("reader", 0),
  }
  action walkSlice = all {
    r.phase == "walk", r.ranges < 2,
    r' = if (r.owner != r.query or r.element != r.row) r.with("phase", "idle")
      else r.with("ranges", r.ranges + 1),
  }
  action paint = all {
    r.phase == "walk", r.ranges == 2,
    r' = if (r.owner != r.query or r.element != r.row) r.with("phase", "idle")
      else r.with("phase", "idle").with("shown", r.owner).with("markedRow", r.element)
        .with("displayed", r.ranges).with("moved", true).with("movedBy", r.owner),
  }
  action step = any { search, changeQuery(true), changeQuery(false), reverse, replaceRow, page, walkSlice, paint }
  val inv_current = r.shown == -1 or (r.open and r.shown == r.query and r.markedRow == r.row)
  val inv_reader = not(r.moved) or (r.open and r.movedBy == r.query and r.reader == 0)
  val inv_bounded = r.ranges <= 2 and (r.displayed == 0 or r.displayed == 2)

  run closed_read = init.then(search).then(changeQuery(false)).then(page)
    .expect(not(r.moved) and r.phase == "idle")
  run reverse_page = init.then(search).then(reverse).then(page).expect(r.reader == 1)
  run edited_during_walk = init.then(search).then(page).then(walkSlice).then(changeQuery(true)).then(walkSlice)
    .expect(r.displayed == 0 and not(r.moved))
  run detached_before_paint = init.then(search).then(page).then(walkSlice).then(walkSlice).then(replaceRow).then(paint)
    .expect(r.shown == -1 and not(r.moved))
  run dense_highlights = init.then(search).then(page).then(walkSlice).expect(r.shown == -1)
    .then(walkSlice).then(paint).expect(r.shown == 0 and r.displayed == 2)
}
