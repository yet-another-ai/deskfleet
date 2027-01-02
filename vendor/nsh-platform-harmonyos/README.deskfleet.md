# DeskFleet nsh-platform-harmonyos adaptation

This directory contains the source from
[`huacnlee/nsh-platform-harmonyos`](https://github.com/huacnlee/nsh-platform-harmonyos)
at commit `24f4735b2ca918184027b713cbd2afdd25d1fc66` (tag `v0.11.0`). Registry
bookkeeping and the package's own lockfile are omitted. The workspace lockfile
owns dependency resolution. Upstream sources are kept intact except for the
change below; the directory is excluded from workspace membership.

## Local change

Workspace `nsh-*` dependency pins are raised from `0.11.1` to `0.12.0` so this
crate can share `quickjs-jit` / `rquickjs` with the rest of the DeskFleet
workspace after the NSH `0.12.0` upgrade. Without that bump, Cargo cannot lock
`nsh-platform-harmonyos` `0.11.x` next to `nsh-js` `0.12.0` because both pin
incompatible exact `quickjs-jit` patch versions within the same `0.15` series.

Source adaptations for NSH `0.12` APIs (until upstream ships a matching Ohos
crate): `ViewProps::context_menu` / `TabAfter`, `FileDropAt.modifiers`,
`GradientSize::Radii` via `GradientSize::radii`, ignore `MountItem::FrameFrom`,
and exhaust `Command` with `EndPresses` / `_`.

When upstream publishes `nsh-platform-harmonyos` `0.12.0` (or a git revision
that already depends on NSH `0.12`), switch `crates/desktop-viewer` back to that
release, remove the root `[patch]` entry and this directory, and keep the Ohos
prepare/smoke checks.

## Tree shape

Examples, docs, tests, and the app template from upstream are omitted here.
DeskFleet only needs the Rust crate sources, `build.rs`, and the `arkts/`
bindings used by `scripts/prepare-ohos-nsh.ts`.
