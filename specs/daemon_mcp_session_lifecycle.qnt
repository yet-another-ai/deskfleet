// MCP Session lifecycle state machine: cancel, stop, archive, restore, fork,
// and delete under remote consent (allowSessions), delegation scope, and
// local self-protection rules.
module daemon_mcp_session_lifecycle {
  type State = {
    archive_state: str, // "active" | "archived" | "deleted"
    has_active_turn: bool,
    provider_running: bool,
    allow_sessions: bool,
    fork_count: int,
    self_destroyed: bool,
    unauthorized_mutation: bool,
    cancelled_without_turn: bool,
    resurrected_after_delete: bool,
  }

  var s: State

  action init = s' = {
    archive_state: "active",
    has_active_turn: true,
    provider_running: true,
    allow_sessions: true,
    fork_count: 0,
    self_destroyed: false,
    unauthorized_mutation: false,
    cancelled_without_turn: false,
    resurrected_after_delete: false,
  }

  action revoke_consent = s' = s.with("allow_sessions", false)
  action grant_consent = s' = s.with("allow_sessions", true)

  action start_turn = all {
    s.archive_state == "active",
    not(s.has_active_turn),
    s' = s.with("has_active_turn", true).with("provider_running", true),
  }

  action mcp_cancel(is_self: bool, in_scope: bool): bool = all {
    not(is_self),
    in_scope,
    s.allow_sessions,
    s.archive_state == "active",
    s.has_active_turn,
    s' = s
      .with("has_active_turn", false)
      .with("self_destroyed", s.self_destroyed or is_self)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions))
      .with("cancelled_without_turn", s.cancelled_without_turn or not(s.has_active_turn)),
  }

  action mcp_stop(is_self: bool, in_scope: bool): bool = all {
    not(is_self),
    in_scope,
    s.allow_sessions,
    s.archive_state == "active",
    s' = s
      .with("has_active_turn", false)
      .with("provider_running", false)
      .with("self_destroyed", s.self_destroyed or is_self)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions)),
  }

  action mcp_archive(is_self: bool, in_scope: bool): bool = all {
    not(is_self),
    in_scope,
    s.allow_sessions,
    s.archive_state == "active",
    s' = s
      .with("archive_state", "archived")
      .with("has_active_turn", false)
      .with("provider_running", false)
      .with("self_destroyed", s.self_destroyed or is_self)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions)),
  }

  action mcp_restore(is_self: bool, in_scope: bool): bool = all {
    not(is_self),
    in_scope,
    s.allow_sessions,
    s.archive_state == "archived",
    s' = s
      .with("archive_state", "active")
      .with("provider_running", false)
      .with("self_destroyed", s.self_destroyed or is_self)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions))
      .with("resurrected_after_delete", s.resurrected_after_delete or s.archive_state == "deleted"),
  }

  // Fork is allowed on self or in-scope idle active sessions.
  action mcp_fork(is_self: bool, in_scope: bool): bool = all {
    in_scope,
    s.allow_sessions,
    s.archive_state == "active",
    not(s.has_active_turn),
    s' = s
      .with("fork_count", s.fork_count + 1)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions)),
  }

  action mcp_delete(is_self: bool, in_scope: bool): bool = all {
    not(is_self),
    in_scope,
    s.allow_sessions,
    s.archive_state != "deleted",
    s' = s
      .with("archive_state", "deleted")
      .with("has_active_turn", false)
      .with("provider_running", false)
      .with("self_destroyed", s.self_destroyed or is_self)
      .with("unauthorized_mutation", s.unauthorized_mutation or not(in_scope and s.allow_sessions)),
  }

  action step = any {
    revoke_consent,
    grant_consent,
    start_turn,
    mcp_cancel(false, true),
    mcp_cancel(true, true),
    mcp_cancel(false, false),
    mcp_stop(false, true),
    mcp_stop(true, true),
    mcp_archive(false, true),
    mcp_archive(true, true),
    mcp_restore(false, true),
    mcp_fork(true, true),
    mcp_fork(false, true),
    mcp_delete(false, true),
    mcp_delete(true, true),
    s' = s,
  }

  val inv_no_self_destruction = not(s.self_destroyed)
  val inv_no_unauthorized_mutation = not(s.unauthorized_mutation)
  val inv_cancel_requires_active_turn = not(s.cancelled_without_turn)
  val inv_delete_is_terminal = not(s.resurrected_after_delete) and (s.archive_state != "deleted" or (not(s.has_active_turn) and not(s.provider_running)))
  val inv_archived_has_no_live_work = s.archive_state != "archived" or (not(s.has_active_turn) and not(s.provider_running))

  run self_archive_is_rejected = init
    .then(mcp_archive(true, true).fail())

  run self_delete_is_rejected = init
    .then(mcp_delete(true, true).fail())

  run self_fork_allowed_when_idle = init
    .then(mcp_cancel(false, true))
    .then(mcp_fork(true, true))
    .expect(s.fork_count == 1)

  run consent_revocation_blocks_stop = init
    .then(revoke_consent)
    .then(mcp_stop(false, true).fail())

  run consent_revocation_blocks_archive = init
    .then(revoke_consent)
    .then(mcp_archive(false, true).fail())

  run archive_and_restore_after_consent_regranted = init
    .then(revoke_consent)
    .then(grant_consent)
    .then(mcp_archive(false, true))
    .then(mcp_restore(false, true))
    .expect(s.archive_state == "active" and not(s.provider_running))

  run delete_blocks_restore = init
    .then(mcp_delete(false, true))
    .then(mcp_restore(false, true).fail())

  run delete_blocks_fork = init
    .then(mcp_delete(false, true))
    .then(mcp_fork(false, true).fail())
}
