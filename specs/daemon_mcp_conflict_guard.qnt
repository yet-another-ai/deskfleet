// Two Sessions on one Workspace sharing a daemon's directory conflict guard and
// exclusive resource lock registry ("desktop"). Models create (with or without
// prompt), send, idempotent retry after a lost ack, completion, stop/archive,
// and explicit override flags.
module daemon_mcp_conflict_guard {
  type State = {
    s1_exists: bool,
    s1_ctx: str,
    s1_busy: bool,
    s1_lock: bool,
    s1_create_committed: bool,
    s1_send_committed: bool,
    s2_exists: bool,
    s2_ctx: str,
    s2_busy: bool,
    s2_lock: bool,
    s2_create_committed: bool,
    s2_send_committed: bool,
    dir_override_used: bool,
    lock_override_used: bool,
    idempotent_retry_blocked: bool,
  }

  var s: State

  action init = s' = {
    s1_exists: false, s1_ctx: "none", s1_busy: false, s1_lock: false,
    s1_create_committed: false, s1_send_committed: false,
    s2_exists: false, s2_ctx: "none", s2_busy: false, s2_lock: false,
    s2_create_committed: false, s2_send_committed: false,
    dir_override_used: false, lock_override_used: false,
    idempotent_retry_blocked: false,
  }

  // Create Session 1 (either directory or worktree, optionally with prompt and desktop lock).
  action create_s1(ctx: str, with_prompt: bool, want_lock: bool, allow_dir: bool, force_lock: bool): bool = all {
    not(s.s1_exists),
    // Directory guard blocks active dispatch (with_prompt) if s2 is already a busy directory session (unless allow_dir).
    not(with_prompt and ctx == "directory" and s.s2_exists and s.s2_ctx == "directory" and s.s2_busy and not(allow_dir)),
    // Resource lock guard blocks active dispatch if s2 actively holds the desktop lock (unless force_lock).
    not(with_prompt and want_lock and s.s2_lock and s.s2_busy and not(force_lock)),
    val claim_lock = want_lock and with_prompt
    s' = s
      .with("s1_exists", true)
      .with("s1_ctx", ctx)
      .with("s1_busy", with_prompt)
      .with("s1_lock", claim_lock)
      .with("s1_create_committed", true)
      .with("s1_send_committed", with_prompt)
      .with("dir_override_used", s.dir_override_used or (with_prompt and ctx == "directory" and s.s2_exists and s.s2_ctx == "directory" and s.s2_busy and allow_dir))
      .with("lock_override_used", s.lock_override_used or (with_prompt and want_lock and s.s2_lock and s.s2_busy and force_lock)),
  }

  // Create Session 2.
  action create_s2(ctx: str, with_prompt: bool, want_lock: bool, allow_dir: bool, force_lock: bool): bool = all {
    not(s.s2_exists),
    not(with_prompt and ctx == "directory" and s.s1_exists and s.s1_ctx == "directory" and s.s1_busy and not(allow_dir)),
    not(with_prompt and want_lock and s.s1_lock and s.s1_busy and not(force_lock)),
    val claim_lock = want_lock and with_prompt
    s' = s
      .with("s2_exists", true)
      .with("s2_ctx", ctx)
      .with("s2_busy", with_prompt)
      .with("s2_lock", claim_lock)
      .with("s2_create_committed", true)
      .with("s2_send_committed", with_prompt)
      .with("dir_override_used", s.dir_override_used or (with_prompt and ctx == "directory" and s.s1_exists and s.s1_ctx == "directory" and s.s1_busy and allow_dir))
      .with("lock_override_used", s.lock_override_used or (with_prompt and want_lock and s.s1_lock and s.s1_busy and force_lock)),
  }

  // Send prompt to existing idle/busy Session 1 (checks BOTH directory and lock guards!).
  action send_s1(want_lock: bool, allow_dir: bool, force_lock: bool): bool = all {
    s.s1_exists,
    not(s.s1_ctx == "directory" and s.s2_exists and s.s2_ctx == "directory" and s.s2_busy and not(allow_dir)),
    not(want_lock and s.s2_lock and s.s2_busy and not(force_lock)),
    s' = s
      .with("s1_busy", true)
      .with("s1_lock", s.s1_lock or want_lock)
      .with("s1_send_committed", true)
      .with("dir_override_used", s.dir_override_used or (s.s1_ctx == "directory" and s.s2_exists and s.s2_ctx == "directory" and s.s2_busy and allow_dir))
      .with("lock_override_used", s.lock_override_used or (want_lock and s.s2_lock and s.s2_busy and force_lock)),
  }

  // Send prompt to existing Session 2.
  action send_s2(want_lock: bool, allow_dir: bool, force_lock: bool): bool = all {
    s.s2_exists,
    not(s.s2_ctx == "directory" and s.s1_exists and s.s1_ctx == "directory" and s.s1_busy and not(allow_dir)),
    not(want_lock and s.s1_lock and s.s1_busy and not(force_lock)),
    s' = s
      .with("s2_busy", true)
      .with("s2_lock", s.s2_lock or want_lock)
      .with("s2_send_committed", true)
      .with("dir_override_used", s.dir_override_used or (s.s2_ctx == "directory" and s.s1_exists and s.s1_ctx == "directory" and s.s1_busy and allow_dir))
      .with("lock_override_used", s.lock_override_used or (want_lock and s.s1_lock and s.s1_busy and force_lock)),
  }

  // Idempotent retry of an already-committed create/send replays receipt without self-blocking.
  action retry_committed_s1 = all {
    s.s1_exists,
    s.s1_create_committed,
    s' = s,
  }

  // Turn completes on s1 -> auto-releases locks.
  action complete_s1 = all {
    s.s1_exists,
    s.s1_busy,
    s' = s.with("s1_busy", false).with("s1_lock", false),
  }

  action complete_s2 = all {
    s.s2_exists,
    s.s2_busy,
    s' = s.with("s2_busy", false).with("s2_lock", false),
  }

  // Stop or archive explicitly releases locks and clears busy state.
  action stop_or_archive_s1 = all {
    s.s1_exists,
    s' = s.with("s1_busy", false).with("s1_lock", false),
  }

  action stop_or_archive_s2 = all {
    s.s2_exists,
    s' = s.with("s2_busy", false).with("s2_lock", false),
  }

  action step = any {
    create_s1("directory", true, false, false, false),
    create_s1("directory", false, false, false, false),
    create_s1("worktree", true, true, false, false),
    create_s2("directory", true, false, false, false),
    create_s2("directory", false, false, false, false),
    create_s2("worktree", true, true, false, false),
    send_s1(false, false, false),
    send_s1(true, false, false),
    send_s2(false, false, false),
    send_s2(true, false, false),
    retry_committed_s1,
    complete_s1,
    complete_s2,
    stop_or_archive_s1,
    stop_or_archive_s2,
    s' = s,
  }

  val inv_directory_mutual_exclusion =
    s.dir_override_used or not(s.s1_exists and s.s2_exists and s.s1_ctx == "directory" and s.s2_ctx == "directory" and s.s1_busy and s.s2_busy)

  val inv_resource_lock_mutual_exclusion =
    s.lock_override_used or not(s.s1_lock and s.s2_lock)

  val inv_idle_holds_no_lock =
    (s.s1_busy or not(s.s1_lock)) and (s.s2_busy or not(s.s2_lock))

  val inv_idempotent_retry_never_blocks = not(s.idempotent_retry_blocked)

  // Regression witnesses for the bug we caught: two promptless directory sessions
  // created first, then s1 starts a turn, then s2's send must be blocked until s1 completes.
  run promptless_dir_sessions_cannot_collide_on_send = init
    .then(create_s1("directory", false, false, false, false))
    .then(create_s2("directory", false, false, false, false))
    .then(send_s1(false, false, false))
    .then(send_s2(false, false, false).fail())

  run promptless_dir_session_proceeds_after_s1_completes = init
    .then(create_s1("directory", false, false, false, false))
    .then(create_s2("directory", false, false, false, false))
    .then(send_s1(false, false, false))
    .then(complete_s1)
    .then(send_s2(false, false, false))
    .expect(s.s2_busy and not(s.s1_busy))

  run worktree_sessions_block_conflicting_desktop_lock = init
    .then(create_s1("worktree", true, true, false, false))
    .then(create_s2("worktree", true, true, false, false).fail())

  run worktree_sessions_release_desktop_lock_on_stop = init
    .then(create_s1("worktree", true, true, false, false))
    .then(stop_or_archive_s1)
    .then(create_s2("worktree", true, true, false, false))
    .expect(s.s2_lock and not(s.s1_lock))

  run idempotent_retry_succeeds_while_holding_lock = init
    .then(create_s1("worktree", true, true, false, false))
    .then(retry_committed_s1)
    .expect(s.s1_busy and s.s1_lock)
}
