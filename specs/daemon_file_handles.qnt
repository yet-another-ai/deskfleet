// One read or single-file upload slot shared by two authenticated delegations.
module daemon_file_handles {
  var s: { phase: str, owner: int, consent: bool, last_actor: int, last_owner: int, closed: bool }
  action init = s' = { phase: "idle", owner: 0, consent: true, last_actor: 0, last_owner: 0, closed: false }
  action acquire(who: int, phase: str): bool = all {
    not(s.closed), s.consent, s.phase == "idle", s' = s.with("owner", who).with("phase", phase),
  }
  action use_handle(who: int, method: str): bool = {
    val cleanup = (method == "closeRead" and s.phase == "reading") or
      (method == "abort" and Set("writing", "finished").contains(s.phase))
    val advance = (s.phase == "reading" and method == "read") or
      (s.phase == "writing" and Set("write", "finish").contains(method)) or
      (s.phase == "finished" and method == "commit")
    val allowed = not(s.closed) and s.owner == who and (cleanup or (s.consent and advance))
    val released = cleanup or method == "commit"
    s' = if (allowed) s.with("last_actor", who).with("last_owner", s.owner)
      .with("phase", if (released) "idle" else if (method == "finish") "finished" else s.phase)
      .with("owner", if (released) 0 else s.owner)
      else s
  }
  action change_consent = all { not(s.closed), s' = s.with("consent", not(s.consent)) }
  action shutdown = s' = s.with("closed", true).with("phase", "idle").with("owner", 0)
  action step = {
    nondet who = Set(1, 2).oneOf()
    nondet method = Set("read", "closeRead", "write", "finish", "commit", "abort").oneOf()
    any { acquire(who, "reading"), acquire(who, "writing"), use_handle(who, method), change_consent, shutdown }
  }
  val inv_handle_ownership = ((s.phase == "idle") == (s.owner == 0)) and (not(s.closed) or s.owner == 0) and s.last_actor == s.last_owner
  run owner_read_after_consent_change = init.then(acquire(1, "reading")).then(use_handle(1, "read"))
    .then(change_consent).then(use_handle(2, "closeRead")).expect(s.phase == "reading")
    .then(use_handle(1, "closeRead")).expect(s.phase == "idle")
  run independent_upload = init.then(acquire(2, "writing")).then(use_handle(2, "finish"))
    .then(use_handle(1, "commit")).expect(s.phase == "finished").then(use_handle(2, "commit")).expect(s.phase == "idle")
  run cleanup_after_revocation = init.then(acquire(1, "writing")).then(change_consent)
    .then(use_handle(1, "finish")).expect(s.phase == "writing").then(use_handle(1, "abort")).expect(s.phase == "idle")
}
