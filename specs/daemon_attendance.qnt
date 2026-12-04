// One viewer connection, one Session and two concurrent attendance lookups.
module daemon_attendance {
  var s: { connected: bool, desired: bool, present: bool, pending: Set[int], valid: Set[int] }
  action init = s' = { connected: true, desired: false, present: false, pending: Set(), valid: Set() }
  action attend(request: int): bool = all {
    s.connected, not(s.pending.contains(request)),
    s' = s.with("desired", true).with("pending", s.pending.union(Set(request))).with("valid", s.valid.union(Set(request))),
  }
  action lookup(request: int, found: bool): bool = all {
    s.pending.contains(request),
    s' = s.with("pending", s.pending.exclude(Set(request))).with("valid", s.valid.exclude(Set(request)))
      .with("present", s.present or (found and s.valid.contains(request))),
  }
  action leave = all {
    s.connected, s' = s.with("present", false).with("desired", false).with("valid", Set()),
  }
  action disconnect = all {
    s.connected, s' = s.with("connected", false).with("present", false).with("desired", false).with("valid", Set()),
  }
  action step = any {
    attend(1), attend(2), lookup(1, true), lookup(2, true), lookup(1, false), lookup(2, false), leave, disconnect, s' = s,
  }
  val inv_current_viewer = (not(s.present) or (s.connected and s.desired)) and s.valid.subseteq(s.pending)
  run departed_lookup = init.then(attend(1)).then(leave).then(lookup(1, true)).expect(not(s.present))
  run closed_lookup = init.then(attend(1)).then(disconnect).then(lookup(1, true)).expect(not(s.present))
  run rejoin_has_its_own_lookup = init.then(attend(1)).then(leave).then(attend(2))
    .then(lookup(1, true)).expect(not(s.present)).then(lookup(2, true)).expect(s.present)
}
