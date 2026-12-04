// Remote machine discovery & scheduling hint privacy/consistency model.
// Offline, denied, and timed-out machines never leak runtime telemetry and
// appear only in unavailableMachines; authorized machines expose consistent
// idle/busyScore scheduling hints.
module server_remote_discovery {
  type State = {
    online: bool,
    allow_any: bool,
    discover_timeout: bool,
    active_turns: int,
    busy_sessions: int,
    active_locks: int,
    last_bucket: str, // "none" | "available" | "unavailable"
    last_reason: str, // "none" | "offline" | "access_denied" | "discovery_timeout"
    last_exposed_status: bool,
    last_idle: bool,
    last_busy_score: int,
    telemetry_leaked: bool,
    inconsistent_idle_hint: bool,
  }

  var s: State

  action init = s' = {
    online: true,
    allow_any: false,
    discover_timeout: false,
    active_turns: 0,
    busy_sessions: 0,
    active_locks: 0,
    last_bucket: "none",
    last_reason: "none",
    last_exposed_status: false,
    last_idle: true,
    last_busy_score: 0,
    telemetry_leaked: false,
    inconsistent_idle_hint: false,
  }

  action go_offline = s' = s.with("online", false)
  action go_online = s' = s.with("online", true)
  action set_consent(allowed: bool): bool = s' = s.with("allow_any", allowed)
  action set_timeout(timed_out: bool): bool = s' = s.with("discover_timeout", timed_out)
  action start_work = all {
    s.active_turns < 2,
    s' = s.with("active_turns", s.active_turns + 1).with("busy_sessions", s.busy_sessions + 1),
  }
  action claim_lock = all {
    s.active_locks < 2,
    s' = s.with("active_locks", s.active_locks + 1),
  }
  action finish_work = s' = s.with("active_turns", 0).with("busy_sessions", 0).with("active_locks", 0)

  action discover = {
    val is_avail = s.online and not(s.discover_timeout) and s.allow_any
    val reason = if (not(s.online)) "offline"
      else if (s.discover_timeout) "discovery_timeout"
      else if (not(s.allow_any)) "access_denied"
      else "none"
    val score = s.active_turns * 10 + s.busy_sessions * 5 + s.active_locks * 8
    val idle = s.active_turns == 0 and s.busy_sessions == 0 and s.active_locks == 0
    s' = s
      .with("last_bucket", if (is_avail) "available" else "unavailable")
      .with("last_reason", reason)
      .with("last_exposed_status", is_avail)
      .with("last_idle", if (is_avail) idle else false)
      .with("last_busy_score", if (is_avail) score else 0)
      .with("telemetry_leaked", s.telemetry_leaked or (is_avail and (not(s.online) or not(s.allow_any) or s.discover_timeout)))
      .with("inconsistent_idle_hint", s.inconsistent_idle_hint or (is_avail and idle and score > 0) or (is_avail and not(idle) and score == 0))
  }

  action step = any {
    go_offline, go_online, set_consent(true), set_consent(false),
    set_timeout(true), set_timeout(false),
    start_work, claim_lock, finish_work, discover, s' = s,
  }

  val inv_no_telemetry_leak = not(s.telemetry_leaked)
  val inv_consistent_scheduling_hints = not(s.inconsistent_idle_hint)
  val inv_unavailable_never_exposes_status = s.last_bucket != "unavailable" or not(s.last_exposed_status)

  run denied_and_offline_never_leak_telemetry = init
    .then(start_work)
    .then(discover).expect(s.last_bucket == "unavailable" and s.last_reason == "access_denied" and not(s.last_exposed_status))
    .then(go_offline)
    .then(discover).expect(s.last_bucket == "unavailable" and s.last_reason == "offline" and not(s.last_exposed_status))

  run authorized_machine_reports_accurate_busy_and_idle = init
    .then(set_consent(true))
    .then(discover).expect(s.last_bucket == "available" and s.last_idle and s.last_busy_score == 0)
    .then(start_work).then(claim_lock)
    .then(discover).expect(s.last_bucket == "available" and not(s.last_idle) and s.last_busy_score == 23)
    .then(finish_work)
    .then(discover).expect(s.last_bucket == "available" and s.last_idle and s.last_busy_score == 0)
}
