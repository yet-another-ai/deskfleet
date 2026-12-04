// Team Objective DAG orchestration: implementation + independent verification +
// an independent branch, covering branch-level retry/reroute, scoped revise,
// stop fencing, per-attempt target machine preservation, and acceptance.
module server_team_objective {
  type State = {
    revision: int,
    stopped: bool,
    accepted: bool,
    blocker_branch: str,
    // Branch "impl" (required, no deps)
    impl_machine: str,
    impl_ctx: str,
    impl_stopped: bool,
    impl_active: bool,
    impl_attempt_machine: str,
    impl_artifact: int,
    impl_ev_machine: str,
    impl_stop_target: str,
    impl_last_cmd: str,
    impl_last_cmd_machine: str,
    impl_last_cmd_session_machine: str,
    // Branch "verify" (required, depends on "impl")
    ver_machine: str,
    ver_stopped: bool,
    ver_active: bool,
    ver_attempt_machine: str,
    ver_artifact: int,
    // Branch "side" (independent, required=false)
    side_machine: str,
    side_ctx: str,
    side_stopped: bool,
    side_active: bool,
    side_artifact: int,
    // Safety monitors
    reused_wrong_machine_session: bool,
    stop_sent_to_wrong_machine: bool,
    accepted_without_matching_verify: bool,
    concurrent_dir_violation: bool,
    reopened_terminal: bool,
  }

  var s: State

  action init = s' = {
    revision: 1,
    stopped: false,
    accepted: false,
    blocker_branch: "none",
    impl_machine: "m1",
    impl_ctx: "worktree",
    impl_stopped: false,
    impl_active: true,
    impl_attempt_machine: "m1",
    impl_artifact: 0,
    impl_ev_machine: "none",
    impl_stop_target: "none",
    impl_last_cmd: "create",
    impl_last_cmd_machine: "m1",
    impl_last_cmd_session_machine: "none",
    ver_machine: "m2",
    ver_stopped: false,
    ver_active: false,
    ver_attempt_machine: "none",
    ver_artifact: 0,
    side_machine: "m1",
    side_ctx: "worktree",
    side_stopped: false,
    side_active: true,
    side_artifact: 0,
    reused_wrong_machine_session: false,
    stop_sent_to_wrong_machine: false,
    accepted_without_matching_verify: false,
    concurrent_dir_violation: false,
    reopened_terminal: false,
  }

  val is_working =
    not(s.stopped)
    and not(s.accepted)
    and s.blocker_branch == "none"
    and not(s.impl_stopped)
    and not(s.ver_stopped)
    and not(s.impl_artifact > 0 and s.ver_artifact == s.impl_artifact)

  val is_awaiting_owner =
    not(s.stopped)
    and not(s.accepted)
    and s.blocker_branch == "none"
    and not(s.impl_stopped)
    and not(s.ver_stopped)
    and s.impl_artifact > 0
    and s.ver_artifact == s.impl_artifact

  // Implementer delivers a revision; verify schedules immediately when ready.
  action observe_impl_delivered(rev: int): bool = all {
    is_working,
    s.impl_active,
    s.impl_artifact == 0,
    rev > 0,
    s' = s
      .with("impl_artifact", rev)
      .with("impl_ev_machine", s.impl_attempt_machine)
      .with("ver_active", not(s.ver_stopped))
      .with("ver_attempt_machine", if (not(s.ver_stopped)) s.ver_machine else s.ver_attempt_machine)
      .with("ver_artifact", 0),
  }

  // Implementer returns a malformed report, setting blocker_branch = "impl".
  action observe_impl_malformed = all {
    is_working,
    s.impl_active,
    s.impl_artifact == 0,
    s' = s.with("blocker_branch", "impl"),
  }

  // Side branch completes independently.
  action observe_side_delivered = all {
    not(s.stopped),
    not(s.accepted),
    s.blocker_branch == "none",
    s.side_active,
    s.side_artifact == 0,
    s' = s.with("side_artifact", 1),
  }

  // Independent reviewer verifies the exact delivered revision on a distinct machine.
  action observe_verify_ok = all {
    is_working,
    s.ver_active,
    s.ver_artifact == 0,
    s.impl_artifact > 0,
    s.ver_attempt_machine != s.impl_ev_machine,
    s' = s.with("ver_artifact", s.impl_artifact),
  }

  // Reviewer rejects the delivered revision -> invalidates impl & verify, schedules new impl.
  action observe_verify_rejected = all {
    is_working,
    s.ver_active,
    s.ver_artifact == 0,
    s.impl_artifact > 0,
    val reuse_same = s.impl_ev_machine == s.impl_machine
    s' = s
      .with("impl_active", true)
      .with("impl_artifact", 0)
      .with("impl_attempt_machine", s.impl_machine)
      .with("impl_last_cmd", if (reuse_same) "send" else "create")
      .with("impl_last_cmd_machine", s.impl_machine)
      .with("impl_last_cmd_session_machine", if (reuse_same) s.impl_ev_machine else "none")
      .with("reused_wrong_machine_session", s.reused_wrong_machine_session or (reuse_same and s.impl_ev_machine != s.impl_machine))
      .with("ver_active", false)
      .with("ver_artifact", 0),
  }

  // Retry impl (optionally rerouting to target_machine and/or context).
  // Cancels any pending attempt on its original attempt_machine, never on the new machine.
  // Rejects concurrent directory collision with side on the same machine.
  action retry_impl(target_machine: str, target_ctx: str): bool = all {
    not(s.stopped),
    not(s.accepted),
    not(target_ctx == "directory" and s.side_ctx == "directory" and target_machine == s.side_machine),
    val had_in_flight = s.impl_active and s.impl_artifact == 0
    val cancel_machine = if (had_in_flight) s.impl_attempt_machine else "none"
    val can_reuse = s.impl_ev_machine == target_machine and target_ctx == s.impl_ctx
    val clear_blocker = s.blocker_branch == "none" or s.blocker_branch == "impl" or s.blocker_branch == "verify"
    val next_blocker = if (clear_blocker) "none" else s.blocker_branch
    s' = s
      .with("impl_machine", target_machine)
      .with("impl_ctx", target_ctx)
      .with("impl_stopped", false)
      .with("impl_active", next_blocker == "none")
      .with("impl_attempt_machine", if (next_blocker == "none") target_machine else "none")
      .with("impl_artifact", 0)
      .with("impl_stop_target", cancel_machine)
      .with("stop_sent_to_wrong_machine", s.stop_sent_to_wrong_machine or (had_in_flight and cancel_machine != s.impl_attempt_machine))
      .with("impl_last_cmd", if (can_reuse) "send" else "create")
      .with("impl_last_cmd_machine", target_machine)
      .with("impl_last_cmd_session_machine", if (can_reuse) s.impl_ev_machine else "none")
      .with("reused_wrong_machine_session", s.reused_wrong_machine_session or (can_reuse and s.impl_ev_machine != target_machine))
      .with("ver_stopped", false)
      .with("ver_active", false)
      .with("ver_artifact", 0)
      .with("blocker_branch", next_blocker)
      .with("concurrent_dir_violation", s.concurrent_dir_violation or (target_ctx == "directory" and s.side_ctx == "directory" and target_machine == s.side_machine)),
  }

  // Attempting to retry verify while prerequisite impl is stopped must be rejected.
  action retry_verify = all {
    not(s.stopped),
    not(s.accepted),
    not(s.impl_stopped),
    s.impl_artifact > 0,
    val clear_blocker = s.blocker_branch == "none" or s.blocker_branch == "verify"
    val next_blocker = if (clear_blocker) "none" else s.blocker_branch
    s' = s
      .with("ver_stopped", false)
      .with("ver_active", next_blocker == "none")
      .with("ver_attempt_machine", if (next_blocker == "none") s.ver_machine else "none")
      .with("ver_artifact", 0)
      .with("blocker_branch", next_blocker),
  }

  // Scoped revise affecting only "side": must preserve impl & verify evidence.
  action revise_side_only = all {
    not(s.stopped),
    not(s.accepted),
    val clear_blocker = s.blocker_branch == "none" or s.blocker_branch == "side"
    val next_blocker = if (clear_blocker) "none" else s.blocker_branch
    s' = s
      .with("revision", s.revision + 1)
      .with("side_active", next_blocker == "none")
      .with("side_artifact", 0)
      .with("blocker_branch", next_blocker),
  }

  // Stop only branch "impl": also fences dependent "verify", leaves "side" runnable.
  action stop_impl = all {
    not(s.accepted),
    s' = s
      .with("impl_stopped", true)
      .with("impl_active", false)
      .with("ver_stopped", true)
      .with("ver_active", false),
  }

  // Stop the entire objective.
  action stop_all = all {
    not(s.accepted),
    s' = s
      .with("stopped", true)
      .with("impl_stopped", true)
      .with("impl_active", false)
      .with("ver_stopped", true)
      .with("ver_active", false)
      .with("side_stopped", true)
      .with("side_active", false),
  }

  // Accept objective once required impl & matching verify both succeeded.
  action accept = all {
    is_awaiting_owner,
    s' = s
      .with("accepted", true)
      .with("accepted_without_matching_verify", s.accepted_without_matching_verify or not(s.impl_artifact > 0 and s.ver_artifact == s.impl_artifact)),
  }

  action step = any {
    observe_impl_delivered(1),
    observe_impl_delivered(2),
    observe_impl_malformed,
    observe_side_delivered,
    observe_verify_ok,
    observe_verify_rejected,
    retry_impl("m1", "worktree"),
    retry_impl("m2", "worktree"),
    retry_impl("m1", "directory"),
    retry_verify,
    revise_side_only,
    stop_impl,
    stop_all,
    accept,
    s' = s,
  }

  val inv_no_wrong_machine_session_reuse = not(s.reused_wrong_machine_session)
  val inv_stop_sent_to_attempt_machine = not(s.stop_sent_to_wrong_machine)
  val inv_accept_requires_matching_verify = not(s.accepted_without_matching_verify)
  val inv_no_concurrent_directory_conflict = not(s.concurrent_dir_violation)
  val inv_terminal_exclusivity = not(s.stopped and s.accepted)

  run reroute_cancels_old_machine_and_preserves_side = init
    .then(observe_side_delivered)
    .then(retry_impl("m2", "worktree"))
    .expect(s.impl_stop_target == "m1" and s.impl_last_cmd == "create" and s.side_artifact == 1)

  run reject_then_verify_then_accept = init
    .then(observe_impl_delivered(1))
    .then(observe_verify_rejected)
    .then(observe_impl_delivered(2))
    .then(observe_verify_ok)
    .then(accept)
    .expect(s.accepted and s.ver_artifact == 2)

  run stopped_prerequisite_blocks_verify_retry = init
    .then(stop_impl)
    .then(retry_verify.fail())

  run retry_impl_recovers_after_stop_impl = init
    .then(stop_impl)
    .then(retry_impl("m1", "worktree"))
    .then(observe_impl_delivered(1))
    .then(observe_verify_ok)
    .then(accept)
    .expect(s.accepted)

  run revise_side_preserves_impl_blocker = init
    .then(observe_impl_malformed)
    .then(revise_side_only)
    .expect(s.blocker_branch == "impl")
    .then(retry_impl("m1", "worktree"))
    .expect(s.blocker_branch == "none" and s.impl_active)

  run scoped_revise_preserves_impl_and_verify = init
    .then(observe_impl_delivered(1))
    .then(observe_verify_ok)
    .then(observe_side_delivered)
    .then(revise_side_only)
    .expect(s.impl_artifact == 1 and s.ver_artifact == 1 and s.side_artifact == 0)
}
