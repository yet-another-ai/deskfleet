// A is checking a lost submit response. B has nine completed turns.
// A delayed lookup in B can finish after the reader chooses the live tail.
module client_session_reader {
  type Reader = {
    op: str, receipt: str, refreshes: int, route: str, owner: str,
    view: str, intent: str, lookup: bool, error: bool,
  }
  var r: Reader

  action init = r' = {
    op: "init", receipt: "pending", refreshes: 0, route: "A", owner: "A",
    view: "ready", intent: "live", lookup: false, error: false,
  }
  action check(result: str): bool = all {
    r.receipt == "pending",
    // Checking a receipt can refresh its own active reader, never navigate.
    r' = if (r.route == "A")
      r.with("op", result).with("receipt", result).with("refreshes", r.refreshes + 1)
        .with("owner", "A").with("view", "ready")
    else r.with("op", result).with("receipt", result),
  }
  action leave = all {
    r.route == "A",
    r' = r.with("op", "leave").with("route", "none").with("owner", "none").with("view", "closed"),
  }
  action switch_reader = all {
    r.route != "B",
    r' = r.with("op", "switch").with("route", "B").with("owner", "B").with("view", "loading"),
  }
  action subscribe = all {
    r.view == "loading",
    r' = r.with("op", "subscribe").with("view", "tail"),
  }
  action locate = all {
    r.view == "tail", not(r.lookup),
    r' = r.with("op", "locate").with("intent", "locate").with("error", false).with("lookup", true),
  }
  action latest = all {
    r.intent == "locate",
    r' = r.with("op", "latest").with("intent", "live").with("error", false).with("view", "tail"),
  }
  action finish(success: bool): bool = all {
    r.lookup,
    val done = r.with("op", if (success) "found" else "failed").with("lookup", false)
    r' = if (r.intent != "locate") done
      else if (success) done.with("view", "first")
      else done.with("error", true),
  }
  action wheel = all {
    r.view == "tail", not(r.lookup) or r.intent == "live",
    r' = r.with("op", "wheel").with("intent", "earlier").with("view", "expanded").with("error", false),
  }
  action step = any {
    check("confirmed"), check("rejected"), leave, switch_reader, subscribe, locate, latest,
    finish(true), finish(false), wheel,
    all { r.view == "expanded", r.receipt != "pending", not(r.lookup), r' = r.with("op", "idle") },
  }
  val inv_reader_owned_by_route = r.owner == r.route
  val inv_active_refresh_only = not(Set("confirmed", "rejected").contains(r.op)) or
    r.refreshes == (if (r.route == "A") 1 else 0)
  val inv_subscribe_progress = r.op != "subscribe" or (r.owner == "B" and r.view == "tail")
  val inv_latest_wins = r.intent != "live" or (r.view != "first" and not(r.error))
  val inv_earlier_reachable = r.intent != "earlier" or (r.view == "expanded" and not(r.error))
  val inv_lookup_failure = not(r.error) or (r.view == "tail" and r.intent == "locate" and not(r.lookup))

  run receipt_during_switch = init.then(switch_reader).then(check("confirmed")).then(subscribe)
    .expect(r.refreshes == 0 and r.view == "tail")
  run rejection_during_switch = init.then(switch_reader).then(check("rejected")).then(subscribe)
    .expect(r.refreshes == 0 and r.view == "tail")
  run check_before_switch = init.then(check("confirmed")).expect(r.refreshes == 1)
    .then(switch_reader).then(subscribe)
  run receipt_after_leave = init.then(leave).then(check("confirmed"))
    .expect(r.refreshes == 0 and r.view == "closed")
  run latest_during_lookup = init.then(switch_reader).then(subscribe).then(locate)
    .then(latest).then(finish(true)).expect(r.view == "tail")
  run wheel_after_lookup_failure = init.then(switch_reader).then(subscribe).then(locate)
    .then(finish(false)).then(wheel).expect(r.view == "expanded")
  run late_error_after_wheel = init.then(switch_reader).then(subscribe).then(locate)
    .then(latest).then(wheel).then(finish(false)).expect(not(r.error) and r.view == "expanded")
}
