// A permanent home Workspace and one project. Positive values identify
// successive names and paths. Zero means the project does not exist.
module client_workspace_catalog {
  type Catalog = {
    op: str, revision: int, project: int, confirmed: int, visible: int,
    creation: int, selected: str, read: int, captured: int,
  }
  var r: Catalog
  val nextRev = r.revision + 1

  action init = r' = {
    op: "init", revision: 1, project: 0, confirmed: 1, visible: 0,
    creation: -1, selected: "home", read: 0, captured: 0,
  }

  // The daemon can publish a mutation before the RPC reply arrives.
  action create = all {
    r.creation == -1,
    r' = r.with("op", "create").with("revision", nextRev).with("project", nextRev).with("creation", nextRev),
  }
  action choose_machine = all {
    r.creation > 0,
    r' = r.with("op", "choose").with("selected", "machine"),
  }
  action receipt = all {
    r.creation > 0,
    val fresh = r.creation > r.confirmed
    val visible = if (fresh) r.creation else r.visible
    r' = r.with("op", "receipt").with("creation", 0).with("visible", visible)
      .with("confirmed", if (fresh) r.creation else r.confirmed)
      .with("selected", if (visible > 0 and r.selected == "home") "project" else r.selected),
  }
  action rename = all {
    r.visible > 0,
    r' = r.with("op", "rename").with("revision", nextRev).with("project", nextRev)
      .with("confirmed", nextRev).with("visible", nextRev),
  }
  action remove = all {
    r.visible > 0,
    r' = r.with("op", "delete").with("revision", nextRev).with("project", 0)
      .with("confirmed", nextRev).with("visible", 0)
      .with("selected", if (r.selected == "project") "home" else r.selected),
  }
  action peer_rename = all {
    r.project > 0,
    r' = r.with("op", "peer").with("revision", nextRev).with("project", nextRev),
  }
  action read = all {
    r.read == 0,
    r' = r.with("op", "read").with("revision", nextRev).with("read", nextRev).with("captured", r.project),
  }
  action reply = all {
    r.read > 0,
    val fresh = r.read > r.confirmed
    r' = r.with("op", "reply").with("read", 0)
      .with("confirmed", if (fresh) r.read else r.confirmed)
      .with("visible", if (fresh) r.captured else r.visible),
  }
  // A failed read overtaken by a confirmed write must reconcile again
  // before reporting an outage. The replacement read succeeds here.
  action stale_failure = all {
    r.read > 0, r.read < r.confirmed,
    r' = r.with("op", "fail").with("read", 0).with("revision", nextRev)
      .with("confirmed", nextRev).with("visible", r.project),
  }
  action step = any { create, choose_machine, receipt, rename, remove, peer_rename, read, reply, stale_failure }

  val inv_confirmed_revision = r.visible <= r.confirmed and r.confirmed <= r.revision
  val inv_no_rollback = r.project > r.confirmed or r.visible == r.project
  val inv_selected_exists = r.selected != "project" or r.visible > 0

  run read_before_creation = init.then(read).then(create).then(receipt).then(reply)
    .expect(r.visible == 3 and r.selected == "project")
  run read_before_rename = init.then(create).then(receipt).then(read).then(rename).then(reply)
    .expect(r.visible == 4)
  run read_before_deletion = init.then(create).then(receipt).then(read).then(remove).then(reply)
    .expect(r.visible == 0 and r.selected == "home")
  run late_create_after_rename = init.then(create).then(read).then(reply).then(rename).then(receipt)
    .expect(r.visible == 4)
  run late_create_after_selection = init.then(create).then(choose_machine).then(receipt)
    .expect(r.visible == 2 and r.selected == "machine")
  run newer_peer_inventory = init.then(create).then(receipt).then(peer_rename).then(read).then(reply)
    .expect(r.visible == 3)
  run failed_read_after_write = init.then(read).then(create).then(receipt).then(peer_rename).then(stale_failure)
    .expect(r.visible == 4)
}
