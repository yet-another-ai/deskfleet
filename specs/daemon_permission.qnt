// One permission request captures the provider generation and active turn on
// entry. Replacement, turn completion and abort can invalidate it while queued.
module daemon_permission {
  var s: { phase: str, current: bool, automatic: bool, decision: str, outcome: str, stale_selection: bool }
  action init = s' = { phase: "new", current: true, automatic: false, decision: "", outcome: "", stale_selection: false }
  action request = all {
    s.phase == "new", s' = s.with("phase", if (s.current) "preparing" else "discarded"),
  }
  action invalidate = s' = s.with("current", false)
  action register = all {
    s.phase == "preparing",
    s' = if (not(s.current)) s.with("phase", "discarded")
      else if (s.automatic) s.with("phase", "resolved").with("decision", "allow")
      else s.with("phase", "pending"),
  }
  action set_automatic = s' = if (s.phase == "pending")
    s.with("automatic", true).with("phase", "resolved").with("decision", "allow") else s.with("automatic", true)
  action user_decide(option: str): bool = s' = if (s.phase == "pending")
    s.with("phase", "resolved").with("decision", option) else s
  action cancel_pending = all { s.phase == "pending", not(s.current), s' = s.with("phase", "cancelled") }
  action deliver = all {
    s.outcome == "", Set("resolved", "cancelled", "discarded").contains(s.phase),
    val response = if (s.phase == "resolved" and s.current) s.decision else "cancelled"
    s' = s.with("outcome", response).with("stale_selection", response != "cancelled" and not(s.current)),
  }
  action step = any { request, invalidate, register, set_automatic, user_decide("allow"), user_decide("reject"), cancel_pending, deliver, s' = s }
  val inv_current_reply = not(s.stale_selection) and (not(Set("allow", "reject").contains(s.outcome)) or s.outcome == s.decision)
  run invalidated_before_auto_approval = init.then(set_automatic).then(request).then(invalidate)
    .then(register).then(deliver).expect(s.outcome == "cancelled" and s.decision == "")
  run decision_bound_to_callback = init.then(request).then(register).then(user_decide("reject"))
    .then(user_decide("allow")).then(deliver).expect(s.outcome == "reject")
  run lost_callback_before_delivery = init.then(request).then(register).then(set_automatic)
    .then(invalidate).then(deliver).expect(s.outcome == "cancelled")
}
