// One maintenance request under SetupLock. Each version has a distinct signed
// binary. Failure during recovery is represented by remaining in recovery.
module native_service_update {
  type Update = { phase: str, candidate: int, installed: int, floor: int, backup: int }
  var u: Update
  action init = u' = { phase: "idle", candidate: 0, installed: 1, floor: 1, backup: 0 }
  action stage(version: int): bool = all {
    u.phase == "idle", version.in(1.to(3)), u' = u.with("phase", "staged").with("candidate", version),
  }
  action verify_manifest = all { u.phase == "staged", u' = u.with("phase", "verified") }
  action reject = all { u.phase.in(Set("staged", "verified")), u' = u.with("phase", "idle") }
  action identical = all {
    u.phase == "verified", u.candidate == u.installed, u.candidate >= u.floor,
    u' = u.with("phase", "idle").with("floor", u.candidate),
  }
  action prepare = all {
    u.phase == "verified", u.candidate != u.installed, u.candidate > u.floor,
    u' = u.with("phase", "prepared").with("backup", u.installed),
  }
  action replace = all {
    u.phase == "prepared", u' = u.with("phase", "replaced").with("installed", u.candidate),
  }
  action begin_rollback = all {
    u.phase.in(Set("prepared", "replaced")), u' = u.with("phase", "recovering"),
  }
  action restore = all {
    u.phase == "recovering",
    u' = u.with("phase", "idle").with("installed", u.backup).with("backup", 0),
  }
  action persist_record = all {
    u.phase == "replaced", u' = u.with("phase", "recorded").with("floor", u.installed),
  }
  action commit_files = all {
    u.phase == "recorded", u' = u.with("phase", "idle").with("backup", 0),
  }
  action step = any { stage(1), stage(2), stage(3), verify_manifest, reject, identical,
    prepare, replace, begin_rollback, restore, persist_record, commit_files }
  val inv_floor_has_installed_binary = u.floor <= u.installed
  val inv_uncommitted_install_has_backup =
    not(u.phase.in(Set("prepared", "replaced", "recovering"))) or u.backup == u.floor
  val inv_idle_agrees_with_record = u.phase != "idle" or u.installed == u.floor
  run failed_record_write_restores_binary = init.then(stage(2)).then(verify_manifest)
    .then(prepare).then(replace).then(begin_rollback).then(restore)
    .expect(u.installed == 1 and u.floor == 1)
  run same_binary_retry_is_idempotent = init.then(stage(2)).then(verify_manifest)
    .then(prepare).then(replace).then(persist_record).then(commit_files)
    .then(stage(2)).then(verify_manifest).then(identical).expect(u.floor == 2)
  run older_signed_binary_cannot_replace = init.then(stage(2)).then(verify_manifest)
    .then(prepare).then(replace).then(persist_record).then(commit_files)
    .then(stage(1)).then(verify_manifest).then(prepare.fail())
}
