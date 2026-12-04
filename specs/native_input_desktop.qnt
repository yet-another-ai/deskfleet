// A Windows input session spanning two desktop generations. cache is the
// generation on which the controller last synchronized one repeated text.
module native_input_desktop {
  type Controller = { physical: int, bound: int, cache: int, held: bool, retry: bool }
  var ctl: Controller
  action init = ctl' = { physical: 1, bound: 1, cache: 0, held: false, retry: false }
  action switch_desktop = all { ctl.physical == 1, ctl' = ctl.with("physical", 2) }
  pure def prepare(c: Controller): Controller =
    if (c.physical == c.bound) c else c.with("bound", c.physical).with("cache", 0)
  action release_all(succeeds: bool): bool = {
    val prepared = prepare(ctl)
    val still_held = ctl.held and not(succeeds)
    ctl' = prepared.with("held", still_held).with("retry", still_held)
  }
  action refresh(succeeds: bool): bool =
    if (ctl.bound != ctl.physical or ctl.retry) release_all(succeeds) else ctl' = ctl
  val can_apply = ctl.physical == ctl.bound and not(ctl.retry)
  action key_down = all { can_apply, ctl' = ctl.with("held", true) }
  action copy_text = all {
    can_apply, ctl' = if (ctl.cache == 0) ctl.with("cache", ctl.bound) else ctl,
  }
  action step = any { switch_desktop, key_down, copy_text, release_all(true),
    release_all(false), refresh(true), refresh(false) }
  val inv_cache_belongs_to_bound_desktop = ctl.cache == 0 or ctl.cache == ctl.bound
  val inv_retry_tracks_held_input = not(ctl.retry) or ctl.held
  run cleanup_observes_desktop_change = init.then(copy_text).then(switch_desktop)
    .then(release_all(true)).expect(ctl.cache == 0).then(copy_text).expect(ctl.cache == 2)
  run failed_release_blocks_press_until_retry = init.then(key_down).then(switch_desktop)
    .then(refresh(false)).expect(not(can_apply)).then(refresh(true))
    .expect(can_apply and not(ctl.held))
}
