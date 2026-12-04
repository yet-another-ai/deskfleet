// Manual archive, restore and delete for a ready directory/worktree Session.
// Each action is one durable boundary or the associated host-side I/O.
// Failures can leave archiving/deleting durable for a retry.
module daemon_session_archive {
  var s: { phase: str, closed: bool, worktree_archived: bool, admission_released: bool }
  action init = s' = { phase: "active", closed: false, worktree_archived: false, admission_released: false }
  action archive = all { s.phase == "active", s' = s.with("phase", "archiving") }
  action drain = all { Set("archiving", "deleting").contains(s.phase), s' = s.with("closed", true) }
  action archive_checkout = all {
    s.phase == "archiving", s.closed, s' = s.with("worktree_archived", true),
  }
  action commit_archive = all {
    s.phase == "archiving", s.closed, s.worktree_archived, s' = s.with("phase", "archived"),
  }
  // Normal restore can leave a stopped Session. Provider startup is separate.
  action restore = all { s.phase == "archived", s' = s.with("phase", "active").with("worktree_archived", false) }
  action resume = all { s.phase == "active", s' = s.with("closed", false) }
  action begin_delete = all {
    Set("active", "archived", "archiving").contains(s.phase), s' = s.with("phase", "deleting"),
  }
  action destroy = all { s.phase == "deleting", s.closed, s' = s.with("phase", "absent") }
  action release_admission = all { s.phase == "absent", s' = s.with("admission_released", true) }
  action step = any {
    archive, drain, archive_checkout, commit_archive, restore, resume, begin_delete, destroy, release_admission, s' = s,
  }
  val inv_resources_drained = (s.phase != "archived" or (s.closed and s.worktree_archived)) and
    (not(s.admission_released) or s.phase == "absent") and (s.phase != "absent" or s.closed)

  run stop_then_archive = init.then(archive).then(drain).then(archive_checkout).then(commit_archive)
    .expect(s.phase == "archived").then(restore).then(resume).expect(s.phase == "active" and not(s.closed))
  run interrupted_archive_can_be_deleted = init.then(archive).then(drain).then(begin_delete)
    .then(destroy).then(release_admission).expect(s.phase == "absent")
}
