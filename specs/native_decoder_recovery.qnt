// H.264/H.265 picture recovery. "headers" stands for the codec's complete
// parameter-set cache. Packets have already passed sequence reordering.
module native_decoder_recovery {
  type Decoder = { waiting: bool, headers: bool, cooldown: bool, emitted_without_reference: bool }
  var d: Decoder
  action init = d' = { waiting: true, headers: false, cooldown: false, emitted_without_reference: false }
  action parameter_sets = d' = d.with("headers", true)
  // A gap, incomplete fragment or a timestamp change in an unfinished picture.
  action lost_picture = d' = d.with("waiting", true)
  action poll_refresh = all { d.waiting, not(d.cooldown), d' = d.with("cooldown", true) }
  action retry_due = all { d.cooldown, d' = d.with("cooldown", false) }
  action picture(keyframe: bool): bool =
    if (d.waiting and (not(keyframe) or not(d.headers))) d' = d
    else d' = d.with("emitted_without_reference", d.waiting and not(keyframe and d.headers))
      .with("waiting", false).with("cooldown", false)
  action step = any { parameter_sets, lost_picture, poll_refresh, retry_due, picture(true), picture(false) }
  val inv_no_dependent_output_after_loss = not(d.emitted_without_reference)
  val inv_output_requires_headers = d.waiting or d.headers
  run retry_while_idle = init.then(poll_refresh).then(retry_due).then(poll_refresh)
    .expect(d.waiting and d.cooldown)
  run loss_requires_keyframe_again = init.then(parameter_sets).then(picture(true))
    .then(lost_picture).then(picture(false)).expect(d.waiting)
    .then(picture(true)).expect(not(d.waiting))
  run keyframe_without_headers_is_skipped = init.then(picture(true)).expect(d.waiting)
}
