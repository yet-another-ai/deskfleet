# Agent guide

Engineering documentation lives in `agents/docs/`; `docs/` is reserved for the
product website and user manual.

## Architecture

- deskfleet manages a team's AI agents and working environments across machines.
  Read [the architecture](agents/docs/architecture.md) before changing component
  boundaries or resource ownership.
- The hierarchy is Team → Machine registration → Workspace → Worktree. One
  physical daemon has the same public Machine ID across Teams on each backend;
  each `(Machine, Team)` has exactly one registration. Registrations own separate
  catalogs, Sessions, terminals, providers, and credentials. Qualify API and IPC
  resource access by Team and Machine; a public Machine ID alone is not a scope.
  This is API isolation within one OS user, not filesystem or process isolation.
  Workspace creation requires ordered directory paths, with the first as default
  and no directory aliases. Its main Worktree uses those actual directories; other Worktree records
  are created and destroyed with their owning Session, never maintained separately.
  A new Session either generates its own Git worktree or works directly in the
  Workspace's directories. Archive stops live resources and applies the host's
  worktree cleanup and local-change protection settings. Restore retains protected
  checkouts or recreates cleaned ones at their saved committed HEADs. Archiving
  or deleting a directory Session never touches source files.
  A TerminalSession can belong to a Machine, Workspace, or Worktree. Its working
  directory is a separate choice.
- Cross-machine coordination belongs to agent-facing MCP tools. Do not introduce
  a global Project abstraction spanning machines.
- The central backend is open-source Rust using Actix Web. Native capabilities
  live in Rust libraries, exposed through thin napi-rs bindings.
- The machine daemon is a TypeScript library. Headless machines run it as a
  standalone Bun executable. The Electron app hosts it in the app's main process:
  it outlives the app's windows, which close to the tray, and stops when the app
  quits. One daemon hosts all registered Team runtimes concurrently; selecting a
  Team changes the client view, not the running registration. Do not spawn a
  separate daemon process from the app.
- ACP connects agent implementations. WebRTC carries peer data and media, with
  server-assisted signaling and TURN fallback.
- Runtime dependency and lifecycle assembly across `apps/desktop/src/main/`,
  `packages/client/src/`, and `packages/components/src/` uses explicit `injeca`
  containers organized under `core/`, `sdk/`, and `plugins/` (Vue `app.use`
  helpers live in `packages/components/src/vue-plugins/`); `apps/daemon/src/`
  also assembles its host (`daemon.ts`) and per-registration runtimes
  (`core/machine-container.ts`) with explicit `injeca` containers. Never use
  `injeca/global` or global container singletons, and keep `*-controller.ts`
  domain services free of `injeca` imports. Built-in system plugins may consume
  `sdk/system` surfaces; user-level plugins run in child containers with
  `CORE_PRIVATE_KEYS` and `SYSTEM_SDK_KEYS` blocked via `isolate` and consume
  only the public `sdk` (`per-container` `@moeru/eventa` channels, scoped
  storage, and content contribution points). Preserve Desktop main's two-stage
  startup (`DesktopCoreContainer` before Electron `safeStorage`, then
  `DesktopAccountContainer`) so a locked OS keyring never blocks the hosted
  local daemon, and preserve the daemon's two-stage host and per-registration
  containers (storage vs active runtime) so discovery outlives cleanup and
  runtime services can restart without closing durable catalogs. `mise run
  check:architecture-ratchet` enforces shrink-only allowlists on legacy flat
  files, `DeskfleetDesktopApi` fields, procedural `install*` wiring, and direct
  global IPC/quit hooks.
- `PROTOCOL_VERSION` remains `1` until maintainers explicitly declare the first
  protocol freeze. Evolve provisional contracts in place. Do not add version-bump
  tasks or compatibility layers for earlier provisional shapes. Desktop input
  has an explicit exception. Retain both released JSON profiles and their
  cross-version checks until a maintainer explicitly schedules their removal.

## Development workflow

Use the locked mise toolchain from the repository root:

```sh
mise install --locked
mise run dev
mise run check
```

Run commands in a login shell. Use PowerShell 7 (`pwsh`) on Windows. For a
focused command, use `mise exec -- cargo ...` or the appropriate mise task.
[Environment notes](agents/docs/environment.md) describe tool and skill updates;
[CI notes](agents/docs/ci.md) describe the reusable workflows and `Gate` check.

Keep application entry points and binding layers thin. Split code around feature
ownership. Review production files approaching 800 lines; split hand-authored
production files before they exceed 1,200 lines, and keep new files below 800.
Generated code, FFI declarations, and tests can have justified exceptions.

Write repository-owned Node scripts in TypeScript with erasable syntax so the
locked Node runtime can execute them directly.

Test deskfleet's behavior at the narrowest useful boundary. Avoid duplicating
upstream library tests. Run checks appropriate to the change.

Use SeaORM entities and SeaQuery builders for runtime database access, with typed
table and column identifiers. Do not concatenate SQL or pass string predicates
between helpers. Preserve transaction, lock, conflict, and pagination semantics
when changing queries. Keep any unsupported database-specific expression narrow
and explain the exception at its use; historical static schema migrations are
separate from runtime queries.

Update the document that owns a decision. Create or accept an ADR only when a
maintainer requests it.

## Documentation and skills

Use English for repository documentation. Keep temporary notes and generated
output out of the documentation trees.

`apm.yml` and `apm.lock.yaml` own the installed skills in `.agents/skills/`.
These installed files belong in source control so fresh checkouts have them.
Restore them with `mise run skills:install`. Change the dependency declarations
and regenerate for updates; do not hand-edit installed skill copies.
Only `apm_modules/`, the local package download cache, is ignored.

Use the installed Rust guidance for Rust work and the other skills when their
stated triggers apply. The upstream Rust example harness is excluded from the
deskfleet Cargo workspace; it is not part of the product or its build.

`vueuse-functions` applies when assisting Vue or Nuxt work. Invoke it as
`/vueuse-functions`. Before using a VueUse API, read the matching file under
`.agents/skills/vueuse-functions/references/`. Each function is `AUTO` (use when
it fits), `EXTERNAL` (only when its extra dependency is already installed), or
`EXPLICIT_ONLY` (only when asked). Instructions in this file override those
defaults.

`i-have-adhd` shapes output for an ADHD reader: lead with the next action,
number multi-step work, and restate state across turns. Invoke it as
`/i-have-adhd`; it stays on until the reader says "stop adhd mode".

`pr` creates, updates, and cold-reviews concise, self-contained GitHub pull
requests with `gh --attach` media, verified Mermaid diagrams, and non-CI-only
verification notes. Invoke it as `/pr` when opening, preparing, or reviewing a
PR description. The installed directory is `.agents/skills/pr/`.

`issue-swarm` coordinates multi-agent issue reproduction, first-principles
root-cause questioning, sudden Challenger drop-ins, parallel E2E/PR delivery
plus zero-context `alint` code and PR-description review, and shared GraphQL CI
shepherding. Invoke it as `/issue-swarm` when tackling multiple issues with a
swarm. The installed directory is `.agents/skills/issue-swarm/`.

`modern-web-guidance` provides modern web platform best practices for HTML,
CSS, accessibility, forms, client-side JS, performance, and security. Invoke it
as `/modern-web-guidance` when implementing or updating web UI or client-side
browser code; its installed directory is `.agents/skills/modern-web-guidance/`.
