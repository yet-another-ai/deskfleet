// One native receiving peer and two successive control configuration requests.
// Transport open and input-ready are independent of authorization to control.
module native_viewer_input {
  var s: { video: bool, transport: bool, open: bool, ready: bool, control: bool, next_id: int,
    pending: int, deferred: bool, sent_closed: bool }
  action init = s' = { video: true, transport: false, open: false, ready: false, control: false,
    next_id: 0, pending: 0, deferred: false, sent_closed: false }
  action channel_open = all {
    s.video, not(s.transport), s' = s.with("transport", true).with("open", true).with("deferred", false),
  }
  action ready = all { s.video, s.open, s' = s.with("ready", true) }
  action configure = all {
    s.video, s.pending == 0, s.next_id < 2,
    s' = s.with("control", false).with("next_id", s.next_id + 1).with("pending", s.next_id + 1)
      .with("deferred", not(s.open)).with("sent_closed", s.sent_closed or (s.open and not(s.transport))),
  }
  action configured(id: int, allow_control: bool): bool = s' =
    if (s.video and s.open and s.pending == id and not(s.deferred))
      s.with("control", allow_control).with("ready", true).with("pending", 0) else s
  action timeout = all { s.pending != 0, s' = s.with("pending", 0).with("deferred", false).with("control", false) }
  action channel_close = all {
    s.video, s.transport,
    s' = s.with("transport", false).with("open", false).with("ready", false)
      .with("video", not(s.control)).with("control", false).with("deferred", false).with("pending", 0),
  }
  action input = s' = s.with("sent_closed", s.sent_closed or (s.video and s.control and s.open and s.ready and not(s.transport)))
  action step = {
    nondet id = Set(1, 2).oneOf()
    nondet allow_control = Bool.oneOf()
    any { channel_open, ready, configure, configured(id, allow_control), timeout, channel_close, input }
  }
  val inv_transport_current = (s.open == s.transport) and (not(s.ready) or s.open) and
    (not(s.deferred) or (s.pending != 0 and not(s.open))) and not(s.sent_closed)

  run view_only_close_keeps_video = init.then(channel_open).then(ready).then(channel_close)
    .then(configure).expect(s.video and s.deferred and not(s.sent_closed)).then(timeout).expect(s.video)
  run pending_configuration_does_not_cross_close = init.then(channel_open).then(configure).then(channel_close)
    .then(configure).then(channel_open).then(configured(1, true)).expect(not(s.control) and s.pending == 2)
    .then(configured(2, true)).expect(s.control)
  run active_control_close_ends_peer = init.then(channel_open).then(configure).then(configured(1, true))
    .then(input).then(channel_close).expect(not(s.video))
}
