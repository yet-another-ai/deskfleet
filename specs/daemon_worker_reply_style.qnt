// One Worker's most recent eligible reply-style command and one new input.
// The input class is chosen after parsing the first text block and its ACP metadata.
module daemon_worker_reply_style {
  pure val commands = Set("enable", "disable", "plain", "provider", "slash", "once")
  var s: { before: bool, enabled: bool, command: str, phase: str, rendered: str }
  action init = s' = { before: false, enabled: false, command: "plain", phase: "empty", rendered: "none" }

  action submit(command: str): bool = all {
    Set("empty", "delivered", "failed", "withdrawn").contains(s.phase),
    s' = { before: s.enabled, enabled: s.enabled, command: command, phase: "queued", rendered: "none" },
  }
  action withdraw = all {
    s.phase == "queued",
    s' = s.with("phase", "withdrawn"),
  }

  // A front-desk style annotation applies only to this prompt. A native provider
  // command and an unrecognized slash command pass through with their raw text.
  action dispatch = all {
    s.phase == "queued",
    val nextMode = if (s.command == "enable") true else if (s.command == "disable") false else s.before
    val response = if (s.command == "disable") "confirm_default"
      else if (s.command == "enable" or s.command == "once" or (s.command == "plain" and nextMode)) "styled"
      else "raw"
    s' = s.with("phase", "dispatching").with("enabled", nextMode).with("rendered", response),
  }
  action deliver = all {
    s.phase == "dispatching",
    s' = s.with("phase", "delivered"),
  }
  action dispatch_failed = all {
    s.phase == "dispatching",
    s' = s.with("phase", "failed").with("enabled", s.before),
  }
  action step = {
    nondet command = commands.oneOf()
    any { submit(command), withdraw, dispatch, deliver, dispatch_failed, s' = s }
  }

  val eligible = Set("dispatching", "delivered").contains(s.phase)
  val inv_reply_style =
    s.enabled == (if (eligible and Set("enable", "disable").contains(s.command)) s.command == "enable" else s.before)
    and (not(eligible and Set("provider", "slash").contains(s.command)) or s.rendered == "raw")
    and (not(eligible and s.command == "once") or s.rendered == "styled")

  run enabled_until_stop = init.then(submit("enable")).then(dispatch).then(deliver)
    .then(submit("plain")).then(dispatch).expect(s.rendered == "styled").then(deliver)
    .then(submit("disable")).then(dispatch).expect(s.rendered == "confirm_default").then(deliver)
    .then(submit("plain")).then(dispatch).expect(s.rendered == "raw")
  run marker_is_per_prompt = init.then(submit("once")).then(dispatch).then(deliver)
    .then(submit("plain")).then(dispatch).expect(s.rendered == "raw")
  run failed_toggle_uses_previous_mode = init.then(submit("enable")).then(dispatch).then(dispatch_failed)
    .then(submit("plain")).then(dispatch).expect(s.rendered == "raw")
  run native_commands_pass_through = init.then(submit("enable")).then(dispatch).then(deliver)
    .then(submit("provider")).then(dispatch).expect(s.enabled and s.rendered == "raw")
}
