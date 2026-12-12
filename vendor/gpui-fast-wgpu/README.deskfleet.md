# DeskFleet gpui-fast-wgpu patch

This directory contains the source, manifests, license, and README from the
crates.io `gpui-fast-wgpu` 0.1.22 package. Registry bookkeeping and the
package's own lockfile are omitted. The workspace lockfile owns dependency
resolution. Upstream sources are kept intact except for the wgpu 31 migration
below; they are excluded from workspace membership.

## Local change

`gpui-fast-wgpu` 0.1.22 still depends on `wgpu` 30.0.1. DeskFleet's workspace
pins `wgpu` 31.0.1 so PyroWave and the desktop viewer can share one Device with
GPUI on Linux. This local copy bumps the crate's `wgpu` dependency to
`=31.0.1` and applies the wgpu 31 API deltas:

- `TextureFormat::is_srgb` / `.is_srgb()` → `has_srgb_suffix`
- `TextureDescriptor` gains `texture_binding_view_dimension: None`
- `Queue::submit` now returns `Option<SubmissionIndex>`, so
  `PollType::Wait { submission_index: Some(submission) }` becomes
  `submission_index: submission`
- `DeviceDescriptor` gains `default_queue` (plus any other new fields
  filled with `Default::default()` where the upstream initializer omitted them)

When an upstream `gpui-fast-wgpu` release depends on wgpu 31 (or later) with
equivalent API usage, upgrade the workspace dependency, remove the root
`[patch.crates-io]` entry and this directory.
