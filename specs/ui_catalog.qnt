// One registration's startup reads, archive window, editor and two archived
// Sessions. Versions stand for distinct name/path/trust tuples. The latest
// draft and the last confirmed tuple are independent of presentation.
module ui_catalog {
  type State = {
    mounted: bool, presence: bool, inventory: bool, summaries: bool, retained: bool,
    available: int, offset: int, rendered: int,
    latest: int, draft: int, sent: int, committed: int, name: int, trust: int, failed: int,
    intent: int, restore: str, owner: int, deletion: str, navigated: int, revoked: bool,
    menu: str, row: int, menuOwner: int,
  }
  var r: State
  action init = r' = {
    mounted: true, presence: false, inventory: false, summaries: false, retained: true,
    available: 0, offset: 0, rendered: 0,
    latest: 0, draft: 0, sent: 0, committed: 0, name: 0, trust: 0, failed: 0,
    intent: 0, restore: "idle", owner: -1, deletion: "idle", navigated: -1, revoked: false,
    menu: "idle", row: 0, menuOwner: -1,
  }
  // Independent summaries can arrive before either the roster or inventory.
  // A missing row in summaries alone does not confirm its deletion.
  action roster = all { r.mounted, r' = r.with("presence", true) }
  action inventory = all { r.mounted, r' = r.with("inventory", true).with("retained", not(r.summaries)) }
  action summaries = all {
    not(r.summaries),
    r' = if (r.mounted) r.with("summaries", true).with("retained", not(r.inventory))
      .with("available", 10000).with("rendered", 64) else r,
  }
  action scroll(offset: int): bool = all {
    r.mounted, offset < r.available,
    val remaining = r.available - offset
    r' = r.with("offset", offset).with("rendered", if (remaining < 64) remaining else 64),
  }
  action edit = all {
    r.mounted,
    r' = r.with("latest", r.latest + 1).with("draft", r.latest + 1),
  }
  action submit = all {
    r.mounted, r.sent == 0, r.draft > r.committed,
    r' = r.with("sent", r.draft).with("name", r.draft).with("failed", 0),
  }
  action settle(ok: bool): bool = all {
    r.sent > 0,
    val done = r.with("sent", 0)
    r' = if (not(r.mounted)) done
      else if (ok) done.with("committed", r.sent).with("trust", r.sent)
      else done.with("name", r.committed).with("failed", r.sent),
  }
  action request_restore = all {
    r.mounted, r.restore == "idle",
    r' = r.with("intent", r.intent + 1).with("restore", "checking").with("owner", r.intent + 1),
  }
  action quota(allowed: bool): bool = all {
    r.restore == "checking",
    r' = r.with("restore", if (allowed and r.mounted and r.owner == r.intent) "confirm" else "cancelled"),
  }
  action confirm_restore = all {
    r.mounted, r.restore == "confirm", r.owner == r.intent,
    r' = r.with("restore", "sent"),
  }
  action confirm_delete = all {
    r.mounted, r.deletion == "idle", r.restore != "confirm",
    r' = r.with("deletion", "sent").with("intent", r.intent + 1),
  }
  action deleted(ok: bool): bool = all {
    r.deletion == "sent",
    r' = r.with("deletion", if (ok) "removed" else "error"),
  }
  action restored = all {
    r.restore == "sent",
    r' = r.with("restore", "done")
      .with("navigated", if (r.mounted and r.owner == r.intent) r.intent else -1)
      .with("revoked", not(r.mounted) or r.owner != r.intent),
  }
  // The archive page owns one navigation target. Each context menu owns
  // its confirmation even when a different row invalidates navigation.
  action menu_restore = all {
    r.mounted, r.restore != "confirm", r.menu == "idle",
    r' = r.with("intent", r.intent + 1).with("menu", "checking").with("menuOwner", r.row),
  }
  action choose_row(same: bool): bool = all {
    r.mounted, r.restore != "confirm", r.menu != "confirm",
    r' = r.with("intent", r.intent + 1).with("row", if (same) r.row + 1 else r.row),
  }
  action menu_quota = all {
    r.menu == "checking",
    r' = r.with("menu", if (r.mounted and r.menuOwner == r.row) "confirm" else "cancelled"),
  }
  action leave = r' = r.with("mounted", false).with("rendered", 0).with("name", 0)
    .with("restore", if (r.restore == "confirm") "cancelled" else r.restore)
    .with("menu", if (r.menu == "confirm") "cancelled" else r.menu)
  action step = any {
    roster, inventory, summaries, scroll(2000), scroll(9998), edit, submit, settle(true), settle(false),
    request_restore, quota(false), quota(true), confirm_restore, confirm_delete, deleted(true), deleted(false), restored, leave,
    menu_restore, choose_row(true), choose_row(false), menu_quota,
  }
  val inv_omission = r.retained or (r.inventory and r.summaries)
  val inv_window = r.rendered <= 64 and r.rendered + r.offset <= r.available
    and (r.mounted or (r.rendered == 0 and r.name == 0))
  val inv_draft = r.latest == r.draft and r.trust == r.committed and r.committed <= r.latest
  val inv_presentation = not(r.mounted) or r.name == (if (r.sent > 0) r.sent else r.committed)
  val inv_route = r.navigated == -1 or (not(r.revoked) and r.navigated == r.owner and r.restore == "done")
  val inv_dialog = r.restore != "confirm" or (r.mounted and r.intent == r.owner)
  val inv_menu_owner = r.menu != "confirm" or (r.mounted and r.menuOwner == r.row)
  val inv_menu_progress = r.menu != "cancelled" or not(r.mounted) or r.menuOwner != r.row

  run before_roster = init.then(summaries).expect(r.retained and r.rendered > 0)
    .then(scroll(9998)).expect(r.rendered == 2).then(inventory).expect(not(r.retained))
  run old_machine = init.then(leave).then(summaries).expect(r.rendered == 0)
  run newer_draft = init.then(edit).then(submit).then(edit).expect(r.name == 1 and r.trust == 0)
    .then(settle(false)).expect(r.failed == 1 and r.name == 0 and r.draft == 2)
    .then(submit).then(settle(true)).expect(r.name == 2 and r.trust == 2)
  run independent_rows = init.then(confirm_delete).then(request_restore).then(quota(true))
    .then(deleted(false)).expect(r.restore == "confirm" and r.deletion == "error")
    .then(confirm_restore).then(restored).expect(r.navigated == 2)
  run stale_quota = init.then(request_restore).then(confirm_delete).then(quota(true))
    .expect(r.restore == "cancelled")
  run stale_restore = init.then(request_restore).then(quota(true)).then(confirm_restore)
    .then(confirm_delete).then(restored).expect(r.navigated == -1 and r.deletion == "sent")
  run other_menu = init.then(menu_restore).then(choose_row(false)).then(menu_quota)
    .expect(r.menu == "confirm")
  run reused_menu = init.then(menu_restore).then(choose_row(true)).then(choose_row(true))
    .then(menu_quota).expect(r.menu == "cancelled")
  run menu_retires_navigation = init.then(request_restore).then(quota(true)).then(confirm_restore)
    .then(menu_restore).then(restored).then(menu_quota).expect(r.navigated == -1 and r.menu == "confirm")
}
