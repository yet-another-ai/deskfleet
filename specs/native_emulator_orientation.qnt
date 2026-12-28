// Ref-counted live orientation leases for concurrent Android Emulator viewers.
// Disconnecting one viewer preserves live orientation for remaining viewers,
// dropping the final lease clears state, and late frames cannot resurrect it.
module native_emulator_orientation {
  var op: str
  var leases: Set[int]
  var landscape: str

  action init = all { op' = "init", leases' = Set(), landscape' = "none" }

  action acquire(id: int): bool = all {
    not(leases.contains(id)),
    op' = if (id == 1) "acquire_1" else "acquire_2",
    leases' = leases.union(Set(id)),
    landscape' = landscape,
  }

  action set_landscape(value: str): bool = all {
    value.in(Set("portrait", "landscape")),
    op' = if (value == "portrait") "set_portrait" else "set_landscape",
    leases' = leases,
    landscape' = if (leases == Set()) "none" else value,
  }

  action release(id: int): bool = all {
    leases.contains(id),
    op' = if (id == 1) "release_1" else "release_2",
    leases' = leases.exclude(Set(id)),
    landscape' = if (leases == Set(id)) "none" else landscape,
  }

  action step = any {
    acquire(1),
    acquire(2),
    set_landscape("portrait"),
    set_landscape("landscape"),
    release(1),
    release(2),
    all { op' = "stutter", leases' = leases, landscape' = landscape },
  }

  val inv_idle_has_no_orientation = leases != Set() or landscape == "none"
  val inv_valid_orientation = landscape.in(Set("none", "portrait", "landscape"))

  run one_viewer_release_preserves_remaining_viewer =
    init.then(acquire(1)).then(acquire(2)).then(set_landscape("landscape"))
      .then(release(1)).expect(leases == Set(2) and landscape == "landscape")
      .then(release(2)).expect(leases == Set() and landscape == "none")

  run late_frame_cannot_resurrect_cleared_orientation =
    init.then(acquire(1)).then(set_landscape("landscape")).then(release(1))
      .then(set_landscape("landscape")).expect(leases == Set() and landscape == "none")
}
