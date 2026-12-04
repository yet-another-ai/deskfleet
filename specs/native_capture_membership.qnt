// One registration, media profile and capture source; two independently
// cancellable subscriptions. Reopening a retired profile creates a new source.
module native_capture_membership {
  var members: Set[int]
  var ready: Set[int]
  var phase: str

  action init = all { members' = Set(), ready' = Set(), phase' = "new" }
  action attach(id: int): bool = all {
    phase.in(Set("new", "warming", "video")), not(members.contains(id)),
    members' = members.union(Set(id)), ready' = ready,
    phase' = if (phase == "new") "warming" else phase,
  }
  action first_video = all { phase == "warming", phase' = "video", members' = members, ready' = ready }
  action deliver_first(id: int): bool = all {
    phase == "video", members.contains(id), ready' = ready.union(Set(id)), members' = members, phase' = phase,
  }
  action detach(id: int): bool = all {
    members.contains(id), members' = members.exclude(Set(id)), ready' = ready.exclude(Set(id)),
    phase' = if (members == Set(id) and phase != "finished") "stopping" else phase,
  }
  // Capture failure, startup timeout, or completion after the final detach.
  action worker_finished = all {
    phase.in(Set("warming", "video", "stopping")), phase' = "finished", members' = members, ready' = ready,
  }
  action step = any { attach(1), attach(2), first_video, deliver_first(1), deliver_first(2),
    detach(1), detach(2), worker_finished, all { phase == "finished", phase' = phase, members' = members, ready' = ready } }

  val inv_ready_viewers_are_members = ready.subseteq(members)
  val inv_last_detach_retires_source = phase != "stopping" or members == Set()
  val inv_warmup_cannot_acknowledge_start = phase != "warming" or ready == Set()

  run one_cancel_preserves_other_viewer = init.then(attach(1)).then(attach(2))
    .then(first_video).then(deliver_first(2)).then(detach(1))
    .expect(phase == "video" and ready == Set(2))
  run final_detach_refuses_new_members = init.then(attach(1)).then(detach(1))
    .expect(phase == "stopping").then(attach(2).fail())
  run failed_warmup_retires_source = init.then(attach(1)).then(worker_finished)
    .then(detach(1)).expect(phase == "finished" and ready == Set())
}
