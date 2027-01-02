# Development environment

DeskFleet follows [Heron's development workflow](https://github.com/minori-live/heron/blob/main/AGENTS.md):
mise owns tool versions and the task graph, APM owns repository-local skills,
and local validation uses the same tasks as CI.

## Bootstrap

Install [mise](https://mise.jdx.dev/getting-started.html), then run from the
repository root in a login shell:

```sh
mise trust
mise install --locked
```

With Docker Engine or Docker Desktop running Linux containers and Docker Compose
v2.20 or newer installed, start the local dependencies, API, and Web client:

```sh
mise run infra:up
mise run dev:seed
mise -E development run dev
```

The `dev` task starts the API and Web client together. Open `http://localhost:5174/`,
or run `mise run desktop:dev` in another terminal. Electron also needs the Web
service for its browser login, so keep `dev` running. Both clients use
`http://localhost:8080` and the same
owned account service. Choose Register, enter an email, and open the verification
link in `.local/mail/` to set your name and password. Register a second account
and invite its verified email to exercise the member role. Ordinary registration
does not assign a Team or Site Admin role. The backend creates its schema on startup.

`mise run dev:seed` is an optional shortcut that targets the local Compose
development database and creates a verified Site Admin:

- Email: `admin@deskfleet.test`
- Password: `deskfleet-dev-password`

Sign in directly with those credentials; no verification email or separate
administrator grant is needed. Create a Team from onboarding when needed.
The command applies the schema, runs without starting HTTP or sending mail, and
is only available in debug builds. Repeated runs leave an existing account's
password, profile, disablement, and permissions unchanged. It never runs
automatically with `dev` and never resets existing data.

For an existing PostgreSQL deployment during development, use the
[server guide](../../apps/server/README.md) and `mise run backend:dev` without the
`development` environment. Running that API outside the local Compose stack is
the [self-hosted backend guide](self-hosted.md).

Use PowerShell 7 (`pwsh`) on Windows. `mise exec -- <command>` runs a focused
command with the project tools even when the shell has not activated mise.

## Product website

The VitePress website and user guide live in `docs/`. Run `mise run docs:dev`
and open `http://127.0.0.1:5175/`. `mise run docs:typecheck` checks the shared
component demos; `mise run docs:build` generates `docs/.vitepress/dist/` and
validates internal links. Preview that output with `mise run docs:preview`.

The landing page follows Heron's refactored VitePress homepage at commit
`b61a783b` (v0.9.1): assembling desktop windows, staggered text reveals, and
segmented installation controls. Its hero scales the actual application into
windows that fan out in depth, respond to pointer movement, and disperse on
scroll. Hero sizing reserves VitePress's navigation height and the copy's actual
height before sizing the scene. Reduced-motion preferences show the assembled
scene without animation.

The showcase (`#explore`) uses normal page flow, not scroll-driven pinning. Its
chapter tabs show every value proposition before any interaction. They switch a
single framed demo window. Each demo mounts on first selection and then stays
alive, so a reader's changes survive switching. Each chapter opens on the view that
shows its point. Agents opens on a running session at desktop widths and on a new
session on narrow pages. The demo bootstrap configures its fixture adapter before
loading application modules. The demos mount the same `App.vue`, routes, stores,
and controls with independent browser-local sample state. They need no backend,
agent credentials, or model calls. The trust section (`#open`) is a bento grid:
the repository layout links to its source, and the machine and data cards
illustrate what stays local and what is never used for training. English,
Simplified Chinese, and Japanese content share those components.

The hosted relay section (`#network`) precedes installation. Its WebGL globe
loads ECharts GL only as it approaches the viewport, with a bundled Natural Earth
land texture, colored from the shared theme tokens. City and provider details
appear in node tooltips; the section itself shows a short provider introduction.
ECharts GL 2 requires ECharts 5, so the website pins that compatible pair
independently of the application's charts. Rotation and trails run automatically,
pausing off screen, in a hidden tab, or under reduced-motion preferences. Sunlight
uses ECharts GL's solar model with the browser's current timestamp, reflecting
daily and seasonal changes. It refreshes every minute while visible and immediately
on return to view. Ambient fill keeps the night side readable. The four yetanother.ai
relay cities and representative Cloudflare Anycast locations live in
`relay-network.ts`; its source links document coverage, including the exclusion
of mainland China from Cloudflare TURN. Pairwise arcs illustrate connectivity,
not measured traffic or routes between relays.

Embedded demos keep their application layout inside the preview window even on
mobile pages. The narrow Team chapter uses the standalone mobile session layout
with a full-width conversation and no sidebar drawer. The demo runtime keeps its
own memory-history route table, because importing the product router would
install hash history on the website. When a view the demos can reach links a
new named route, add that route to `product-demo-runtime.ts`. Each embedded app
has its own error handler. A failing demo then logs inside its window instead of
corrupting the shared Vue runtime and breaking VitePress navigation.

`packages/components/src/theme-tokens.css` owns the product palette. Both the
application and website consume it; `color-scheme` selects the website's explicit
light/dark theme. `product-demo.css` only restores application typography and
dialog layout within VitePress. Fonts and brand assets are bundled locally.
Shared UI controls live in `packages/components/src/components/common/`:
`UiButton` and `IconButton` own action sizes and states; `UiSelect`, `UiCheckbox`,
`UiSwitch`, `UiNumberField`, `UiTimeField`, and `UiDialog` adapt Reka UI primitives
to application models and UnoCSS tokens. `UiField` wraps a labeled native text
input or text area, adding a hint, an in-frame `#suffix`, and an adjacent
`#append` action; `type="password"` adds the reveal toggle. Menus, tabs, popovers,
and disclosures use Reka primitives with the same tokens. Keep native text inputs
and textareas;
schema-driven numeric answers retain native validation for arbitrary decimal
constraints. Schedule times cross the component boundary as minute-precision
`HH:mm` strings, with the IANA time zone selected separately. Popups inside the
remote desktop fullscreen surface must portal into that surface. Tests should
exercise visible controls and query portaled content through the document;
primitive behavior tests use real portals and cover focus and form validation.
Top-level application and authentication mounts install `nativeDragPolicy` from
`packages/components/src/plugins/native-drag.ts`. It cancels native link/image
`dragstart` events in application chrome, including teleported controls. Content
inside `.ui-markdown` or `.select-text`, and explicit `draggable="true"` sources,
retain native dragging. Keep incoming file drops and pointer-based interactions
separate from this policy; nested machine applications inherit the document listener.
`UiButton`, `IconButton`, and `UiTooltip` deliberately use normal Vue scripts:
Reka's `useForwardExpose` and `as-child` composition require a VDOM component
instance and VNode slots. Vapor callers should use `:as="IconButton"` for menu
and popover triggers instead of `as-child`. The rest of the application retains
Vapor compilation. The Electron agent smoke test covers the compiled trigger
attributes, keyboard behavior, and tooltip to catch interop regressions.
The desktop example uses the production `DesktopView` and a browser-local WebRTC
peer streaming recorded product screens (`demo-desktop-light.png` and
`demo-desktop-dark.png`). These screenshots are media fixtures, not a separate
implementation of the application UI.

Use **DeskFleet** for the product's display name; package names, commands, URLs,
and other technical identifiers remain lowercase. The Arctic fox brand master
lives in `packages/components/src/assets/deskfleet.svg`. The shared `BrandLogo`
component and the website display this SVG.
`mise exec -- pnpm --filter @deskfleet/desktop icons` regenerates the application,
tray, Web favicon, PWA installation icons, and website assets from the SVG. Native
icons, touch icons, PWA icons, fallback favicons, and the social preview use raster
formats. The macOS app icon (`apps/desktop/build/icon-mac.png`) is optically inset
to Apple's 824-on-1024 grid so Dock and Finder size matches system defaults.

## Local Docker Compose

[`compose.yaml`](../../compose.yaml) runs the supporting services; Rust, Vue,
Electron, and the machine daemon run on the host with the locked mise toolchain
for debugging and hot reload. No external identity-provider account is needed.
The images are pinned to multi-architecture digests. PostgreSQL uses 19.0. The
[official PostgreSQL 19 image](https://hub.docker.com/_/postgres#pgdata)
stores `PGDATA` at `/var/lib/postgresql/19/docker`, so both database services
mount storage at `/var/lib/postgresql`. The coturn relay uses plain TCP and UDP;
DTLS remains disabled because it is opt-in in coturn 4.18.
A single [Valkey 9.1.3](https://github.com/valkey-io/valkey/releases/tag/9.1.3)
instance carries TURN usage notifications.

| Service | Host endpoint | Data lifetime |
| --- | --- | --- |
| `postgres` | `127.0.0.1:55432`, database/user `deskfleet`, password `deskfleet-dev` | Named volume `postgres-19-data` |
| `postgres-test` | `127.0.0.1:55433`, database/user `deskfleet_test`, password `deskfleet-test` | Temporary memory filesystem, cleared on stop |
| `valkey` | `127.0.0.1:56379`, no password | Temporary memory filesystem, persistence disabled |
| `turn` (coturn) | `127.0.0.1:3478` TCP/UDP, relay ports `49160–49180` UDP | Temporary |

When upgrading an existing Redis-based stack, run
`docker compose down --remove-orphans` before `mise run infra:up`. This removes
the old `redis` container and frees port `56379` for `valkey`, while preserving
the named PostgreSQL volume; omit `--volumes`.

`infra:up` waits for all four health checks. `mise.development.toml` opts into
their connection settings with `-E development`; it leaves the base environment
and CI settings alone. The development `DATABASE_URL` is scoped to the `backend:dev`
task, so `db:migrate` continues to target the daemon's SQLite catalog. No Vite
production URL is set by the development environment. The backend task also enables
[Team TURN usage collection](self-hosted.md#team-turn-usage-collection) through
the local Valkey instance. Redis-compatible URLs (`redis://` and `rediss://`),
`DESKFLEET_TURN_USAGE_REDIS_URL`, `TEST_REDIS_URL`, coturn's `redis-statsdb`, and
the Rust `redis` client retain their protocol and API names when using Valkey.

The backend owns registration, password recovery and Passkeys. Local mail is
written as restricted `.eml` files to `.local/mail/`; use their one-use links in
the trusted Web application. These messages are ignored by Git. No production
mail relay is contacted by the local fixture. Use `localhost` consistently for Web and API origins: Passkeys require a DNS
hostname. Services remain bound to loopback; Vite uses `localhost`.

These are public development credentials, with HTTP and a loopback-only coturn
instance advertised as both STUN (`DESKFLEET_STUN_URLS`) and TURN
(`DESKFLEET_TURN_URLS`). All published ports bind to `127.0.0.1`; this setup
supports clients and daemons on the same host, not LAN or hosted deployments.
The API and Web URLs must change together when choosing different host
ports, and both the backend and coturn must use the same TURN secret.

Run the database and full remote workflow checks using the isolated test service:

```sh
mise -E development run backend:test
mise -E development run backend:smoke
mise -E development run backend:smoke-clients
mise -E development run backend:smoke-relay
```

The smoke tests start their own API and local mail fixtures on temporary ports and
build their dependencies automatically. They can run while the development API
is running and never reset its database. `backend:smoke-relay` repeats the native,
Web, and Electron flows with TURN forced, verifying actual relay traffic. On
headless Linux, prefix the client and relay commands with `xvfb-run -a`.
For only the automated checks,
`docker compose up -d --wait postgres-test valkey turn` starts the services they
need. `backend:test` uses `TEST_DATABASE_URL` and `TEST_REDIS_URL`.

Inspect or stop the stack with:

```sh
docker compose ps
docker compose logs --tail=100
mise run infra:down
```

Stopping preserves the development PostgreSQL volume. To clear only
test data, stop `postgres-test`, then bring that service up again with `--wait`.
The daemon's host data directory is separate and is never changed by Compose.

### Fresh development database and reset

The owned-account change replaces the provisional OIDC schema in place. Rebuild
any development database created before this change using the reset below; there
is no migration of old accounts, memberships, tokens, or billing state. Register
again and enroll machines into the new Team. The reset does not delete local
machine directories or working files.

The PostgreSQL 19 upgrade uses a new `postgres-19-data` volume. On the first
`mise run infra:up`, it initializes an empty database; the next
`mise -E development run dev` applies the backend schema. Sign in and create a
new team to resume development. Local development data is disposable, so this
upgrade does not migrate rows from earlier PostgreSQL versions. The previous
`postgres-18-data` volume is left untouched and must not be attached to the
PostgreSQL 19 service.

To reset only the PostgreSQL 19 development database, stop the development API
first, then run these commands from the repository root with the default
`deskfleet-dev` Compose project:

```sh
docker compose stop postgres
docker compose rm -f postgres
docker volume rm deskfleet-dev_postgres-19-data
docker compose up -d --wait postgres
mise -E development run dev
```

This deletes only that development database's rows; other volumes remain intact. If using a custom Compose project name, use its matching
PostgreSQL volume name instead. Managed production databases follow their own
upgrade process; these commands apply only to the local development stack.

## Toolchain

`mise.toml` selects Rust (including the `aarch64-linux-android` cross target and
components), Temurin JDK 21, Node.js, pnpm, APM, and supporting
development tools. Lockfile mode is enabled and `mise.lock` records the resolved
versions and available platform metadata. `Cargo.lock` owns Rust dependencies;
`pnpm-lock.yaml` owns JavaScript dependencies. Cargo's `rust-version` declares
compiler requirements; it does not select the installed toolchain.
[Control-plane verification](control-plane-verification.md) specifies the Quint
tool and the `spec:test` and `spec:verify` tasks. Those land with that work.
Quint is a mise tool installed with the locked pnpm, not a workspace dependency.

Native media builds use locked CMake 4.4 to compile bundled Opus, plus the host C/C++
toolchain. CMake 4.2 or newer is required for the Visual Studio 18 2026 generator
on current GitHub-hosted Windows runners. Opus 0.4 uses `opusic-sys` with its
default bundled static library; its CMake 3.16 baseline works with CMake 4.
On Apple Silicon, use Xcode 27 for the macOS and iOS SDKs. CI uses Xcode 27.2
for iOS device and simulator builds. Building the GPUI native desktop
viewer also requires full Xcode and its Metal Toolchain component. If the active
developer directory points at CommandLineTools, select Xcode for the command:

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild -downloadComponent MetalToolchain
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer mise run native-ui:build
```

mise loads
`.config/build-env/macos.toml` to select Apple Clang for C/C++ and Rust linking,
even if Nix's compiler wrappers precede it on `PATH`. It also clears the inherited
`LIBRARY_PATH` for project commands so the addon links Apple's system libraries
instead of embedding paths to a local Nix store. These settings apply to both
`mise run` and `mise exec`; other platforms keep their existing toolchains.
On Windows install the Windows SDK and LLVM/libclang for NVENC header generation,
setting
`LIBCLANG_PATH` to LLVM's `bin` directory when it is not discovered automatically.
Android viewer builds target Android 14 (`minSdk` 34) and require Android NDK r28
or newer for 16 KB memory page alignment.
See [native media](media.md) for static linkage and platform support.

After changing a tool declaration, run `mise lock` and `mise install --locked`,
then include the configuration and lockfile changes together.

### Client bundles

Web and Electron renderer builds share the Rolldown groups in
`packages/components/src/chunking.ts`. Heavy library groups split at module
boundaries with a 500,000-byte pre-minification target. Mermaid
and Markdown also preserve entry usage so diagram-specific code, layout engines,
and the highlighter are not merged across their loading boundaries. Both builds
enable `strictExecutionOrder` so dependent Shiki grammars initialize in order
after splitting.

Vite's default chunk-size warning remains enabled. Mermaid's upstream bundled
ELK engine and generated parser, plus Shiki's C++ grammar, each exceed the warning
threshold as a single module; the group size target cannot split them further.
The Mermaid chunks stay behind its dynamic imports; the grammar loads with the
Session Markdown renderer. When changing the groups, build both clients
and exercise Markdown, diagrams, charts, and terminals from production bundles
to check module initialization order as well as file sizes.

## Task boundaries

| Command | Purpose |
| --- | --- |
| `mise run install` | Install the pnpm workspace from the frozen lockfile |
| `mise run infra:up` / `infra:down` | Start or stop the local Compose dependencies |
| `mise run dev` | Run the API and Web client, including Electron's browser login pages |
| `mise -E development run dev` | Run both services with the local Compose database, local mail, and TURN settings |
| `mise run dev:seed` | Create the default verified Site Admin in the local Compose development database; preserve existing accounts |
| `mise run backend:dev` | Run only the Actix Web API; add `-E development` for local Compose settings |
| `mise run backend:image:nix` | Build the experimental server and Web container from source; requires Nix on Linux |
| `mise run backend:test` | Run real PostgreSQL and Valkey integration tests using `TEST_DATABASE_URL` and `TEST_REDIS_URL` |
| `mise run backend:smoke` | Exercise owned authentication, two enrolled daemons, native WebRTC, and synchronized history |
| `mise run backend:smoke-clients` | Drive the built Web and Electron clients through login and remote execution; use `xvfb-run -a` on headless Linux |
| `mise run backend:smoke-relay` | Force both backend smoke suites through the configured TURN relay |
| `mise run db:migrate` | Apply catalog migrations; append `-- status` or `-- down` for migration management |
| `mise run daemon:dev` | Build the debug addon and run the daemon from TypeScript |
| `mise run desktop:dev` | Run the Electron app with the Vite renderer server and watched main/preload bundles |
| `mise run desktop:build` | Build the Electron main, preload, and renderer bundles |
| `mise run web:dev` / `web:build` | Run or build the independent Vue Web app |
| `mise run web:typecheck` | Check the Web app and shared components |
| `mise run ios:sync` | Build the Web app, stage the Rust iOS viewer XCFramework, and sync Capacitor iOS |
| `mise run ios:test` | Sync Capacitor iOS, test native iOS bridge helpers, and verify the iOS Simulator build |
| `mise run ios:build` | Build and archive the release iOS application through Capacitor |
| `mise run android:sync` | Build the Web app, stage the Rust Android viewer library, and sync Capacitor Android |
| `mise run android:test` | Sync Capacitor Android and run Gradle unit tests |
| `mise run android:build` | Build and sign the release Android App Bundle (Google Play) and APK (GitHub Releases) through Capacitor |
| `mise run desktop:smoke-catalog` | Exercise local catalog forms, persistence, and directory terminals in production Electron |
| `mise run desktop:package` / `desktop:package:dir` | Package the desktop app with electron-builder as installers or an unpacked directory |
| `mise run check` | Run static checks, TypeScript and Rust tests, and debug workspace and desktop builds |
| `mise run check-fast` | Run Rust formatting, dependency usage, Clippy, and tests |
| `mise run test` | Run repository script, daemon, desktop, and Rust tests |
| `mise run ci:test:platform` | Run the CI platform suites with desktop main/shared/client tests; Linux CI runs the renderer through `test` |
| `mise run build` | Build the release server and standalone Bun daemon |
| `mise run ci:build` | Build all release bundles with one shared Rust workspace build |
| `mise run daemon:pack` | Package the daemon as a standalone Bun executable |
| `mise run daemon:smoke` | Run the standalone daemon with an empty PATH |
| `mise run native:debug` / `native:release` | Build the napi-rs addon and regenerate TypeScript declarations |
| `mise run format` | Apply Rust formatting |
| `mise run format-check` | Check Rust formatting |
| `mise run lint` | Check Rust dependency usage and Clippy |
| `mise run skills:install` | Restore skills from the APM lockfile |
| `mise run spec:test` | Typecheck and simulate every Quint model in `specs/` with the committed seed |
| `mise run spec:replay` | Replay named and sampled sync traces against the renderer stores and daemon |
| `mise run spec:verify` | Symbolically check every Quint model in `specs/` to its recorded step bound; local only, not part of `check` or CI |

Public tasks compose focused tasks in `mise.toml`. Independent checks can run in
parallel. Cargo operations sharing `target/` use mise's `wait_for` ordering when
they appear in the same run, avoiding repeated builds and lock contention.

For multi-turn Markdown, disclosure, and scrolling measurements, use the
[conversation rendering benchmark](conversation-performance.md). It runs the
production Vue components in the locked Electron runtime and records comparable
scenario samples and build provenance under `result/conversation/`.

The full release build uses napi to compile the Cargo workspace once with an
explicit host target, then emit the addon and its TypeScript declarations.
`build` and the CI desktop bundle share this preparation task. The server is in
`target/<host-triple>/release/`; obtain the triple with
`mise exec -- rustc --print host-tuple`. Standalone `native:release`,
`daemon:pack`, and `desktop:release-build` keep their addon-only Rust build.

The pnpm workspace contains `apps/daemon`, `apps/desktop`, `apps/web`,
`packages/client`, `packages/components`, and `crates/node`.
Root TypeScript configuration checks the daemon, native loader, and repository
scripts with TypeScript 7. The desktop package checks itself with vue-tsc, which
needs the TypeScript compiler API, so it installs TypeScript 6 under the
`typescript` name; see the [desktop guide](../../apps/desktop/README.md).
The native package's `bindings.d.ts` is generated by napi-rs and checked in; its
platform binary and application `dist/` output are build artifacts.

Build tasks install frozen workspace dependencies automatically. After changing
a package manifest, run `mise exec -- pnpm install` and include the lockfile in
the change. See the [daemon guide](../../apps/daemon/README.md) for packaging and
runtime commands.

If pnpm cannot verify a locked package's release age because a configured npm
mirror has stale metadata, check the active registry with `mise exec -- pnpm
config get registry`. Retry against the official npm registry without changing
the lockfile or disabling the supply-chain policy:

```sh
mise exec -- pnpm install --frozen-lockfile --registry=https://registry.npmjs.org/
```

For mise tasks that invoke installation again, set `npm_config_registry` to that
URL in the task's environment, or update the user's pnpm registry configuration.

The ACP SDK, Codex adapter, Claude Agent adapter, and Pi ACP adapter are pinned daemon
dependencies in pnpm. The Bun build embeds those adapters. Running a session
still requires the installed CLI: Codex, Claude Code, Cursor (`agent acp`),
Grok (`grok agent stdio`), Pi (`pi --mode rpc`), Oh My Pi (`omp acp`), or
CodeBuddy Code (`codebuddy --acp`).
`packages/dsh-runtime` owns DeskFleet Desktop's bundled DeepSeek Harness
deployment and smoke checks. Desktop development launches the installed
dependency tree with Electron in Node mode. Source and packaged headless daemons
use the DeepSeek Harness CLI installed on the executing machine.

Production Desktop builds prepare `out/dsh` and run the package smoke check
with Electron before Vite bundles application code. Packaging packs the
JavaScript tree into `app.asar` and unpacks native binaries, without a second
Node executable. Staging removes source maps, type declarations, debug symbols,
foreign prebuilds, and redundant WASM LibreOffice assets when a native engine is
present; they are not loaded by DSH and otherwise add tens of thousands of files
to every install.
Vite rebuilds do not deploy or validate the runtime. Staging uses the
dedicated deploy lockfile and trusts the graph already validated by workspace
installation, so offline builds do not need registry metadata to resolve it
again.
`mise exec -- node packages/dsh-runtime/smoke.ts` checks the installed package
tree under Node without staging. `mise run desktop:smoke-dsh` checks it
using Electron's Node mode, including native FFI, managed subprocesses, PTYs,
ACP initialization, session creation, and shutdown.
After packaging, `mise run desktop:smoke-packaged-dsh` repeats those checks
using the application executable and its final resource directory.

Electron's dsh child uses `--expose-internals`. The pinned `dsh-app-boot` patch
uses those exposed modules directly instead of the native loader's
Electron-version-specific ABI bridge; the upstream loader shape checks remain.
Ordinary Node launches retain the upstream native loader path. Keep both host
smoke checks when updating dsh or Electron.

The bundled Windows ACP profile loads `windows-acl.ts` on the first shell
dispatch path. The `dsh-acp` patch forwards the repair reason and manual
approval marker. The `dsh-sandbox-windows-acl` patch runs the repair under
the existing per-path lock and refreshes a cached workspace grant when
label propagation was incomplete. Run the Windows ACL tests against the
installed runner when updating either patch.

Antigravity uses the native ACP server in Google's `agy` CLI (`agy acp`).
Settings installs it through Google's official installer. Pi's official installer can
provide its required Node.js runtime; the bundled adapter does not include Pi.
Oh My Pi uses native ACP; Settings installs its standalone binary through the
official `omp.sh` installer without requiring a separate Bun runtime.
CodeBuddy Code also uses native ACP. Settings uses Tencent's official
`copilot.tencent.com/cli/install.sh` or `install.ps1` standalone installer,
without requiring system Node.js/npm. An explicit binary path can also select
an existing native or npm installation.
Use `--binary-path` to select it and repeated `--env` options for environment
overrides. See the [agent setup](../../apps/daemon/README.md#agents-through-acp)
for initialization checks and prompt commands.

## Dependency updates

[`renovate.json`](../../renovate.json) follows
[Heron's grouped update policy](https://github.com/minori-live/heron/blob/main/renovate.json):
weekly dependency updates, monthly GitHub Actions and Nix flake updates, at most two open PRs,
and a separate lockfile maintenance group. Majors and minors share the update
group and require maintainer review; automerge is disabled. npm releases age for
three days before ordinary updates. Lockfile maintenance delegates resolution to
Cargo and pnpm and does not apply that release-age filter.

Built-in managers cover Cargo, pnpm, Compose images, Dockerfiles, Nix flakes, and GitHub Actions, including
the mise version in `.github/actions/setup-mise`. Renovate updates the Node.js,
pnpm, and Rust pins in `mise.toml` and refreshes `mise.lock`. It uses the locked
tool versions when regenerating dependency lockfiles. Node.js and `@types/node`
follow the Node 24 major bundled by Electron. Update their shared version range
when Electron moves to a new Node major.
PostgreSQL major updates use a separate group and require Dependency Dashboard
approval so the development volume migration or reset can be reviewed explicitly.

pnpm `patchedDependencies` use two contracts, checked by
`scripts/check-pnpm-patches.ts` (via `mise run check:pnpm-patches` and script
tests):

- Exact pins (`pkg@1.2.3`) for patches that must be rebased by hand. Renovate
  npm updates for those packages stay disabled. Today that is
  `@agentclientprotocol/codex-acp` and `pi-acp`: review or rebase the patch,
  keep the exact `patchedDependencies` key, regenerate `pnpm-lock.yaml`, and run
  the affected adapter tests and daemon packaging smoke checks.
- Carry-across selectors (`pkg@*`) for patches that should travel with ordinary
  Renovate bumps. Artifact refresh applies the existing patch to the new
  version. When the hunk still matches, the lockfile updates automatically. When
  it does not, pnpm fails with `ERR_PNPM_PATCH_FAILED` (not
  `ERR_PNPM_UNUSED_PATCH`); rebase the patch content against the new package,
  keep the `@*` key, regenerate the lockfile, and re-run the affected checks.
  Claude Agent ACP, DSH app-boot, ACP and Windows ACL, the patched xterm addons, and
  `stream-markdown-parser` use this path.

Do not set `allowUnusedPatches` or `ignorePatchFailures: true` to paper over a
stale pin. Mend-hosted Renovate cannot run arbitrary `postUpgradeTasks`, so the
`@*` selectors are the durable artifact-refresh fix under the default app token.
Preserve the TypeScript 6 npm aliases used by vue-tsc when reviewing the grouped
PR.

Renovate ignores `vendor/`. Vendored packages preserve their upstream manifests
and sources except for documented local patches; update them together with their
upstream package and patch notes.

Update the remaining mise tools manually and review Bun updates with the daemon
packaging smoke. Renovate refreshes `mise.lock` in
[mise safe mode](https://docs.renovatebot.com/modules/manager/mise/#trust-model-for-lock-file-updates).
APM updates must include the installed skill tree; Renovate ignores that tree
and leaves the pinned sources to the workflow below.

Validate configuration-only edits from the repository root with the official
validator; this does not update project dependencies:

```sh
mise exec -- pnpm dlx --package=renovate renovate-config-validator --strict
```

The Renovate GitHub App must have access to this repository, and the configuration
must be on the default branch before hosted updates can run. An organization
owner can select `yet-another-ai/deskfleet` in the existing Renovate installation,
or install [Renovate](https://github.com/apps/renovate) for that repository.

## Agent skills

APM installs `rust-skills`, `stop-that-shit`, `stss`, `i-have-adhd`,
`create-pr-with-evidence`, `modern-web-guidance`, and `vueuse-functions` from
the commit references in `apm.yml`. `apm.lock.yaml` records their resolved
sources and deployed files. Both manifests and the installed `.agents/skills/`
tree belong in source control. Only the local download cache, `apm_modules/`,
is ignored.

`vueuse-functions` is the official VueUse agent skill from `vueuse/skills`, pinned
to that single skill. Cursor loads `.agents/skills/`, and the skill can be invoked
as `/vueuse-functions`. `AGENTS.md` states when to apply it. To update it, change
the `vueuse/skills` `ref` and keep `skills` limited to `vueuse-functions`.

`modern-web-guidance` comes from `GoogleChrome/modern-web-guidance`
(`skills/modern-web-guidance`), pinned to that skill rather than the
`chrome-extensions` skill in the same repository, and deploys to
`.agents/skills/modern-web-guidance/`. Invoke it as `/modern-web-guidance`.

`i-have-adhd` comes from `ayghri/i-have-adhd` (`skills/i-have-adhd`) and deploys
to `.agents/skills/i-have-adhd/`. Invoke it as `/i-have-adhd`.
`create-pr-with-evidence` comes from `luoling8192/create-pr-with-evidence-skill`
and deploys to `.agents/skills/create-pr-with-evidence-skill/`. Invoke it as
`/create-pr-with-evidence`. `AGENTS.md` states when to apply each skill.

A fresh checkout already contains the skills. To restore the exact installation:

```sh
mise run skills:install
```

This uses `apm install --frozen`. To update a dependency, edit its
reference in `apm.yml`, run `mise exec -- apm install`, and review the manifest,
lockfile, and installed skill diff together. Do not edit the deployed copies by
hand.

The Rust skill includes an upstream example crate and its own toolchain file.
Those files are preserved as dependency content. The example crate is excluded
from the DeskFleet Cargo workspace, and the static checks verify that boundary;
DeskFleet builds use the root mise toolchain.
