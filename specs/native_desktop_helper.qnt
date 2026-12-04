// One authenticated Windows helper connection and one outstanding capture poll.
module native_desktop_helper {
  type Pipe = { activity: str, console: bool, polling: bool, delivered_after_loss: bool }
  var pipe: Pipe
  action init = pipe' = { activity: "idle", console: true, polling: false, delivered_after_loss: false }
  val reading = pipe.activity != "closed" and not(pipe.polling)
  val admitted = reading and pipe.console
  action console_lost = pipe' = pipe.with("console", false)
  action terminate = pipe' = pipe.with("activity", "closed").with("polling", false)
  action start(mode: str): bool = all {
    admitted, pipe.activity == "idle", Set("capture", "input").contains(mode),
    pipe' = pipe.with("activity", mode),
  }
  action list_displays_or_codecs = all { admitted, pipe.activity == "idle", pipe' = pipe }
  // Successful input and recoverable input errors both retain the current activity.
  action input_request = all { admitted, pipe' = pipe }
  action poll = all { admitted, pipe.activity == "capture", pipe' = pipe.with("polling", true) }
  action write_batch = all {
    pipe.polling, pipe.console,
    pipe' = pipe.with("polling", false).with("delivered_after_loss", not(pipe.console)),
  }
  action reject_capture_request = all { admitted, terminate }
  action reject_session = all { not(pipe.console), pipe.activity != "closed", terminate }
  action stop = all { admitted, terminate }
  action step = any { start("capture"), start("input"), list_displays_or_codecs,
    input_request, poll, write_batch, reject_capture_request, console_lost, reject_session, stop, terminate }
  val inv_batch_requires_capture = not(pipe.polling) or pipe.activity == "capture"
  val inv_batch_checks_console_before_delivery = not(pipe.delivered_after_loss)
  run loss_while_polling_discards_batch = init.then(start("capture")).then(poll)
    .then(console_lost).then(reject_session).expect(pipe.activity == "closed").then(write_batch.fail())
  run input_rejection_retains_pipe = init.then(start("input")).then(input_request)
    .then(input_request).then(stop).expect(pipe.activity == "closed")
  run second_start_fails = init.then(start("input")).then(start("capture").fail())
}
