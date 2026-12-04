// Responder for one never-reused TCP connection ID, with two inbound credits.
// ACK batches are represented by returning one written chunk at a time.
module native_port_connection {
  type Socket = { phase: str, allowance: int, buffered: int, written: int, remote_fin: bool, local_fin: bool }
  var socket: Socket
  pure val empty = { phase: "unused", allowance: 2, buffered: 0, written: 0, remote_fin: false, local_fin: false }
  action init = socket' = empty
  val accepting = socket.phase.in(Set("connecting", "open"))
  action open_connection = all { socket.phase == "unused", socket' = socket.with("phase", "connecting") }
  action tcp_connected = all { socket.phase == "connecting", socket' = socket.with("phase", "open") }
  action receive_data = all {
    accepting, not(socket.remote_fin), socket.allowance > 0,
    socket' = socket.with("allowance", socket.allowance - 1).with("buffered", socket.buffered + 1),
  }
  action receive_fin = all { accepting, not(socket.remote_fin), socket' = socket.with("remote_fin", true) }
  action tcp_write = all {
    socket.phase == "open", socket.buffered > 0,
    socket' = socket.with("buffered", socket.buffered - 1).with("written", socket.written + 1),
  }
  action return_credit = all {
    socket.phase == "open", socket.written > 0,
    socket' = socket.with("written", socket.written - 1).with("allowance", socket.allowance + 1),
  }
  action local_eof = all { socket.phase == "open", socket' = socket.with("local_fin", true) }
  action reset = all { accepting, socket' = empty.with("phase", "closed") }
  action done = all { socket.local_fin, socket.remote_fin, socket.buffered == 0, reset }
  action late_connect = all { socket.phase == "closed", socket' = socket }
  action step = any { open_connection, tcp_connected, receive_data, receive_fin,
    tcp_write, return_credit, local_eof, done, reset, late_connect }
  val inv_conserved_receive_window = socket.allowance + socket.buffered + socket.written == 2 and
    socket.allowance >= 0 and socket.buffered >= 0 and socket.written >= 0
  val inv_closed_has_no_buffer = socket.phase != "closed" or socket.buffered == 0
  run early_data_survives_connect = init.then(open_connection).then(receive_data)
    .then(receive_fin).then(tcp_connected).then(tcp_write).then(return_credit)
    .expect(socket.allowance == 2 and socket.remote_fin)
  run reset_ignores_late_tcp_completion = init.then(open_connection).then(reset)
    .then(late_connect).expect(socket.phase == "closed").then(tcp_connected.fail())
  run half_close_stops_new_data = init.then(open_connection).then(receive_fin).then(receive_data.fail())
}
