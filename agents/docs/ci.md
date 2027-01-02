# Continuous integration

DeskFleet follows [Heron's CI structure](https://github.com/minori-live/heron/blob/main/agents/docs/ci.md):
one orchestrator, reusable Test, Build, and Nix server workflows, a shared setup
action, and a stable `Gate` result for branch protection. Desktop Nix and AUR
package validation are dedicated release workflows called by `publish.yml`;
DEB/RPM validation also runs after packaging builds in `ci.yml`.

## Workflow ownership

- `.github/workflows/ci.yml` handles pull requests, pushes to `main`, manual
  runs, and a daily full run at 03:17 UTC. It classifies the changed files with
  the hosted runner's Node, then runs Test in parallel with selected packaging
  jobs (`Build`, `Nix server`, and `Linux packages`) when classification
  requests them. On scheduled runs, `scripts/ci-check-existing-run.ts schedule`
  skips downstream jobs if `Publish` or an earlier scheduled run already
  succeeded on the exact `HEAD` commit. Each `Linux packages` matrix entry calls
  Build for its architecture and then verifies the same-run desktop archive.
  Mobile jobs and full-matrix macOS and Windows builds run in parallel in a
  separate Build call. Scheduled Intel builds have their own call so cache
  cleanup can start as soon as they finish. `Gate` requires every selected
  check to succeed. Failed jobs link their logs from the run
  summary as they finish, so the first failure is visible while the other
  platforms continue. Cancellation and hard timeouts may prevent this final step.
  Both pull requests and pushes to `main` apply path-based classification so
  unchanged desktop packaging, Nix server, Super Agent, Android, iOS, HarmonyOS
  NEXT (`ohos`), cross-platform, or backend suites are skipped; daily scheduled
  runs and manual dispatches always run the full matrix and all packaging suites. Draft
  pull requests run static checks only, automatically triggering the full runtime
  test suite upon `ready_for_review`. Configure `Gate` under the `CI` workflow as
  the required status check in repository branch protection. Successful push and
  manual runs on `main` then deploy the product website to GitHub Pages, except
  `specs_only` pushes, which produce no website artifact.
  A new pull request push or rapid back-to-back push to `main` cancels the
  previous in-progress run for that group so only the latest commit finishes,
  saves caches, and deploys Pages. On `main` pushes, `scripts/ci-check-existing-run.ts main-base`
  resolves the last passing `CI` ancestor commit so classification diffs the
  entire unvalidated commit range across any cancelled or failed intermediate
  runs (failing closed to full CI if unresolved). Scheduled and manual runs
  finish once started. Reusable workflows inherit the caller's group. On
  `main`, `Prune caches` removes retired and superseded entries as
  described under [Toolchains and caches](#toolchains-and-caches).
- `.github/workflows/test.yml` runs a staged test pipeline. `Preflight` runs
  fast Linux checks with `mise run ci:preflight` including
  rustfmt, cargo-shear, script tests, the Rust skills harness check, the pnpm
  patch/Renovate contract check, the workspace package boundary check, the
  `injeca` architecture ratchet (`check:architecture-ratchet`), the Quint
  simulator (`spec:test`), [renderer and daemon sync replay](control-plane-verification.md#sync-replay)
  (`spec:replay`), and the Web and website type checks.
  It also runs `mise run check:desktop-input` in a full checkout. This builds
  the Protobuf generator and a small isolated Rust probe, compares the generated
  bindings and shared byte fixtures, and replays pinned 0.33 and 0.34 release
  sources against the current viewer and daemon. Buf checks the schema against
  the base commit and latest release containing a schema. Platform
  tests and backend integration jobs wait for it (`needs: preflight`), providing
  fast-fail feedback before running on expensive runners. `Static checks` runs
  beside them with `mise run ci:check:static`: Clippy, the type checks that need
  the native addon, and the desktop, Web, and website builds. Test fails if
  either job fails, so `Gate` requires both. Furthermore, pull requests and
  pushes to `main` filter runtime test jobs by changed paths: cross-platform
  matrix checks (macOS arm64 and Windows x64) run only when
  native/cross-platform or shared protocol paths are modified (`crates/`,
  `apps/desktop/`, `apps/daemon/`, `packages/protocol/`, `proto/`, `*.rs`, root
  build configs, workflows, scripts, or patches), running Linux x64 only for
  Web/component (`apps/web/`, `packages/components/`) or website (`docs/`)
  changes; backend and built-client integration tests (`backend:test`,
  `backend:smoke`, and `backend:smoke-clients`) run when backend, daemon,
  desktop, Web/component frontend, client, or shared protocol files are touched
  (`apps/server/`, `apps/daemon/`, `apps/desktop/`, `apps/web/`, `crates/`,
  `packages/components/`, `packages/client/`, `packages/protocol/`, `proto/`,
  `compose.yaml`, etc., excluding website-only and mobile-native-only edits); Android, iOS, and HarmonyOS
  NEXT (`ohos`) test/build jobs run independently only when their respective
  mobile, Capacitor bridge, native viewer, or shared manifest/lockfile paths
  change. Edits limited to native app sources or resources such as Swift,
  Kotlin, ArkTS (`.ets`), or mobile resource XML/JSON keep Linux and the
  corresponding mobile checks but skip desktop Windows and macOS. Project files
  and the shared bridge retain desktop coverage.
  `specs_only` changes run preflight. The five
  [Rust replay models](../../scripts/spec-bindings.ts) also select backend
  integration on ready pull requests and pushes. The separate nightly
  [symbolic verification workflow](../../.github/workflows/spec-verify.yml)
  runs `mise run spec:verify`. Daily scheduled runs and manual dispatches of CI run the
  full matrix and all integration suites. Once Preflight passes, active platform
  tests run in parallel. Linux uses `mise run test`, including the renderer Vitest
  project. macOS and Windows use `mise run ci:test:platform`: the same Rust, daemon,
  script, and desktop main/shared/client checks, without repeating the happy-dom renderer
  project. Windows tests have a 75-minute job deadline to accommodate cold Rust
  builds after large dependency updates, the remaining desktop suites, smoke
  steps, and cache upload. macOS has a 30-minute deadline. Linux has 45 minutes
  including the [Vapor performance gate](conversation-performance.md#ci-performance-gate)
  and `desktop:smoke-agent` and `desktop:smoke-terminal` under Xvfb.
  The Windows job exercises the release key generator and signer with a
  temporary ML-DSA-65 key. Rust verifies the resulting desktop service manifest
  and checks that tampering is rejected. Run it locally with
  `mise exec -- cargo test --locked -p deskfleet-windows-desktop --test ml_dsa_interop -- --ignored`.
  Each platform also runs `mise run desktop:smoke-dsh` against Electron's Node
  host, plus `mise run desktop:smoke-proxy` to verify backend sign-in, bearer HTTP,
  and WebSocket events through an isolated session proxy with direct access refused
  (under Xvfb on Linux). Local `mise run test` still runs both Vitest projects on every OS. It supports
  reusable calls and manual runs. When backend paths change, a separate Linux job runs
  real PostgreSQL integration tests, Valkey-backed Team TURN collection tests, and the
  owned-account/two-daemon remote workflow against PostgreSQL 19 and Valkey,
  both directly and with relay-only peers through
  an isolated coturn container. It also validates the development Compose configuration.
  The job also replays [Rust ITF traces](control-plane-verification.md#transport-replay),
  runs `sync:benchmark` and `sync:chaos`, and checks TURN throughput, mixed
  streams under UDP impairment and descriptor cleanup. It drives the built
  Web and Electron clients under Xvfb through
  actual login, remote execution, archive/restore, and offline history flows.
  It installs Electron's Linux sandbox helper with root ownership and mode 4755
  before launching the clients.
  The Linux test matrix also runs native X11 capture/input tests serially under
  a disposable Xvfb server with `-noreset`, avoiding server resets when the last
  client disconnects between test cases. Before restoring Cargo outputs, Linux
  test and build jobs check root free space and remove the hosted image's unused
  Android SDK only when less than 45 GB is available.
- `.github/workflows/build.yml` builds artifacts, then packages Electron
  installers and Linux desktop archives. Ordinary CI runs use
  `mise run ci:build`; tagged releases build Web and Electron separately to give
  only Electron a fixed API origin.
  Its shared Rust task runs one napi-driven Cargo workspace build for the server,
  native addon, desktop viewer, and Windows service, using the host target.
  Bun and Electron bundling consume that addon without compiling it again.
  CI packaging sets `DESKFLEET_NATIVE_PREBUILT=1` so staging copies the viewer
  and service from that same workspace build instead of invoking Cargo again.
  A missing executable fails packaging. Local packaging builds these executables
  unless the caller explicitly selects prebuilt staging. The server is read from
  `target/<host-triple>/release/`, where `rustc --print host-tuple` identifies the
  native runner's triple.
  Smoke builds (PRs and pushes to `main`) run Linux x64 desktop/server
  packaging (`run_package`), Linux Nix Super Agent image steps
  (`run_super_agent`), Android (`run_android`), iOS (`run_ios`), and HarmonyOS
  NEXT (`run_ohos`) only when their respective paths change. Daily scheduled,
  manual, and tagged release runs enable every job and use the full platform
  matrix.
  Smoke builds package only the Linux `tar.gz` desktop payload with store
  compression (`-c.compression=store`) and fast gzip `.deb`/`.rpm` payloads
  (`--compression fast`); the full matrix keeps every configured target, default
  release compression, including AppImages and the macOS ZIP that Nix consumes.
  Desktop Nix packaging follows Build's Linux and macOS matrix during releases
  so it only downloads archives produced in the same run.
  `mise.ci.toml` gives CI release builds Cargo's parallel release codegen: 16
  units, LTO off, no debug info, and stripped symbols. Windows packaging additionally
  passes `/DEBUG:NONE` to the MSVC linker through target-specific Rust flags,
  overriding rustc's `/DEBUG` default so vendored OpenSSL does not require a PDB
  during release linking. Each target packages and verifies the
  standalone Bun daemon.
  Build runs on `ubuntu-24.04` and `ubuntu-24.04-arm`, while every other Linux
  job uses the newest hosted image, `ubuntu-26.04` or `ubuntu-26.04-arm`. The
  build image sets the glibc floor of the released binaries, and
  `scripts/check-linux-release.ts` installs the packages on Ubuntu 24.04.
  `ubuntu-latest` lags new images, so workflows name the version.
  The same matrix packages Electron installers and Linux desktop archives and
  smoke-tests the server and Super Agent containers on each native Linux runner. The
  Publish caller enables production configuration and macOS signing. PR, main,
  and manual Build runs do not bind
  the production environment: Statsig and Sentry stay disabled, and Electron
  defaults to `http://localhost:8080`. It supports reusable calls and manual runs.
- `.github/workflows/publish.yml` validates `v*` tags, checks whether a
  completed `CI` run on `main` already passed every full-matrix `Test` job for
  the exact tag SHA (`scripts/ci-check-existing-run.ts publish-test`), calls
  Test (unless already verified) and Build, then calls Nix, AUR, and Linux
  package validation with the desktop artifacts from Build. It creates a draft
  GitHub Release and publishes both service images after all gates succeed.
- `.github/workflows/nix.yml` consumes the same-run Linux desktop archives and
  macOS app ZIP from Build, generates a flake bundle, checks the repackaged Linux
  app under Xvfb, and verifies the macOS bundle's signatures on macOS.
  It preloads each archive into Nix's fixed-output store so checks can run before
  the release assets are published. Publish reuses the workflow and includes its
  generated `deskfleet-nix.tar.gz` in the release. The Nix workflow does not bind
  the production environment or read its variables or secrets. It is dedicated to
  release publication and excluded from daily CI.
- `.github/workflows/nix-server.yml` builds the experimental server and Web image
  from source with the root flake, loads it, and runs the existing server image
  smoke test. It runs in parallel with Test and Build under a dedicated
  `run_nix_server` gate (flake/Nix files, Cargo/server crate inputs fileset by
  `nix/server.nix`, server image smoke scripts, and pnpm/Web/mise manifest
  inputs), plus daily scheduled and manual runs, and its result is required by
  `Gate`. It follows the native Linux smoke/full matrix and uploads each tested
  image as `deskfleet-server-nix-<platform>` for three days. These images do not
  replace the official image published by the tag workflow.
- `.github/workflows/aur.yml` generates the Arch package from the same-run Linux
  x86_64 desktop archive and builds, installs, smoke-tests, and removes it inside
  a disposable Arch container. Publish requires it before creating the draft or
  publishing the service images. It needs no AUR credentials and is excluded from daily
  CI.
- `.github/workflows/linux-packages.yml` repackages the same-run Linux desktop
  archives into Debian `.deb` and RPM packages for the native architecture. It
  installs, reinstalls, smoke-tests, and removes each package in disposable
  Ubuntu and Fedora containers, then uploads the validated packages. CI runs the
  x64 variant for packaging changes and both architectures in full runs. Publish
  already has both release archives from Build, so it skips the nested archive
  job and verifies both before including the packages in the draft release.
- `.github/actions/setup-mise/action.yml` is the only place that installs mise
  and its locked tools. Jobs that need only Node pass `tools: node`. It selects
  the CI mise environment and retries the install once after a transient
  failure: hosted macOS runners have SIGKILL'd rustup during the first attempt.
- `.github/actions/setup-build/action.yml` calls setup-mise with each job's
  required tool subset (`tools`), installs the workspace, and configures shared
  Cargo caches for the Test and Build workflows. Native desktop jobs also set up
  the macOS Metal compiler, Linux viewer libraries, or Windows LLVM libclang.
  It writes a cache restore summary for each job.
- `.github/actions/setup-ohos-sdk/action.yml` downloads and SHA-256-verifies the
  pinned HarmonyOS NEXT Command Line Tools (`26.0.1.450`, including `hvigorw`,
  `ohpm`, and the OpenHarmony `aarch64-unknown-linux-ohos` NDK) on Linux runners
  without consuming the repository's GitHub Actions cache budget. `Tests (OHOS)`
  compiles the debug viewer library, checks ELF `DT_NEEDED` and `DT_INIT_ARRAY`
  invariants, runs `cargo clippy --target aarch64-unknown-linux-ohos`, and
  verifies the Debug HAP build with Hvigor; `Build (ohos-arm64)` compiles the
  release viewer library and uploads the Release HAP as `deskfleet-ohos`.
- `.github/actions/setup-apple-cross/action.yml` wraps pinned
  `ShintoKosei/apple-cross-action` on Linux runners to stage Apple macOS and
  synthesized iOS SDKs, Clang + `ld64.lld` cross-compilation wrappers, the
  matching Linux Swift 6 toolchain with Darwin Swift SDK bundles, `lipo`, and
  `rcodesign` without requiring hosted macOS runners or macOS Keychain access.

The build matrix covers Linux x64/arm64, macOS arm64/x64, and Windows x64.
Both macOS packaging jobs (`macos-arm64` and `macos-x64`) cross-compile and
package on `ubuntu-24.04` using `.github/actions/setup-apple-cross`. The target
comes from `DESKFLEET_BUILD_PLATFORM`, so each job keeps its own Cargo cache
role, artifacts, source maps, and updater metadata.

For `macos-arm64` and `macos-x64`, the workspace install includes host Linux
tooling alongside Darwin `arm64`/`x64` optional dependencies. `mise run build:macos-arm64`
and `mise run build:macos-x64` cross-compile the server, Node addon, and native
UI for `aarch64-apple-darwin` and `x86_64-apple-darwin` (targeting macOS 11 so
CoreMedia links directly instead of redirecting to `@rpath/libswiftCoreMedia.dylib`),
then compile and ad-hoc sign the standalone Bun daemon (`--target=bun-darwin-arm64`
or `--target=bun-darwin-x64-baseline`). Both cross-builds skip Web compilation
because Linux x64 supplies the published Web bundle and Web source maps.
Offline DSH deployment (`packages/dsh-runtime/stage.ts`) selects Darwin prebuilds
(`--os=darwin --cpu=arm64` or `--cpu=x64 --ignore-scripts`), restores the PTY
helper's executable bit, and verifies the staged Mach-O slices with `lipo`.
`scripts/package-macos-desktop.ts` runs `electron-builder` in unpacked macOS
directory mode (`afterPack` rewrites Electron's Mach-O `LC_UUID`s and stages the
cross-compiled `DeskFleetShare.appex`), embeds inherited V8 JIT entitlements on
Electron Helper bundles, signs all nested Mach-O slices bottom-up and builds the
UDIF UDZO `.dmg` with `apple-cross package` (submitting to Apple Notary Service
and stapling both the `.dmg` and `deskfleet.app` in production releases), packs
the symlink-preserving updater/Nix `.zip`, generates `.blockmap` files and
`latest-mac.yml`, and statically verifies every Mach-O slice, `@rpath` linkage,
signature, and embedded entitlements slot (`deskfleet.app`, Electron helpers,
and `DeskFleetShare.appex`). Runtime macOS unit tests remain in `Tests (macOS arm64)`
(`test.yml`), and `nix.yml` verifies `codesign --verify --deep --strict` on macOS
during tagged releases.

Each server/daemon archive, such as
`deskfleet-macos-x64.tar.gz`, contains `deskfleet-server` and `deskfleet-daemon`
(`.exe` on Windows).
Separate desktop artifacts contain macOS arm64/x64 DMG/ZIP, Windows x64 NSIS, and
Linux x64/arm64 AppImages and desktop archives, plus updater YAML and blockmaps.
The Linux desktop archive names include the app version, such as
`deskfleet-<version>-linux-x64.tar.gz`. PRs and main pushes exercise packaging on
Linux x64.
The Linux x64 job also uploads `deskfleet-web` with the static Vue application.
Its API origin is the hosting origin, including tagged release artifacts;
deployments with a separate API origin build with `VITE_DESKFLEET_SERVER_URL`
as described in the Web guide. Publish includes this same-run Web artifact in
both server image architectures. The artifact remains available for independent
static hosting for 14 days; it is not added to the GitHub Release archives.

Headless agents use the DeepSeek Harness CLI installed on the executing machine.
Desktop builds prepare the pinned package tree in `out/dsh` and smoke-test it
with Electron before Vite runs. Packaging packs that JavaScript tree into
`app.asar`, unpacks native helpers, and Desktop launches dsh using Electron's
Node mode. `packages/dsh-runtime` owns this deployment and its smoke checks.
Staging uses an offline production deploy from the workspace lockfile and
preserves upstream plugins, native modules, and subprocess helpers.
After desktop packaging, `desktop:smoke-packaged-dsh` runs the installed
executable against its resources with the configured Electron fuses. This
also checks that the package tree was copied and no private Node was included.

Smoke tests copy the daemon executable to an unrelated temporary directory,
clear Node's environment overrides and PATH, then check the embedded Bun version, native information,
the bundled ACP adapters, startup, and the health
endpoint. Unix tests also require clean signal-driven shutdown; Windows tests terminate the process forcibly.

## Product website deployment

The static-check job uploads `docs/.vitepress/dist` as the `github-pages`
artifact on `main`, reusing the website build from `mise run ci:check:static`.
After `Gate` succeeds, the CI workflow deploys that artifact through the
`github-pages` environment. Pushes other than `specs_only` and manual CI runs on
`main` publish; scheduled runs, pull requests, and other branches do not. Documentation-only
pushes still publish even when release packaging is skipped.

Only the deployment job receives `pages: write` and `id-token: write`; build
and test jobs keep read-only repository access. Deployment failures are
reported separately from the required `Gate` check.

Repository Settings → Pages must use **GitHub Actions** as the publishing
source. The configured custom domain is `www.deskfleet.org`, so VitePress uses
the default `/` base. Domain and HTTPS settings are managed in GitHub Pages.

## Tagged releases

Use a `vMAJOR.MINOR.PATCH` tag, optionally with a SemVer prerelease suffix such as
`v0.2.0-beta.1`. The tag must match the root `package.json`,
`apps/desktop/package.json`, and Cargo workspace version. Update those versions
and regenerate `Cargo.lock` before tagging. Build metadata (`+...`) is not
accepted because it cannot be represented in a container tag.

Publish calls the same Test and Build workflows used by CI, with the full
platform matrix and mandatory macOS signing/notarization, then validates the
Linux archives through AUR and DEB/RPM package installation and both desktop
payloads through Nix. It waits for all five before publishing. The Build
workflow keeps read-only repository access; only the release job receives
`contents: write`, and only the image job receives `packages: write`.

Before the first tag, create the `production` environment under Repository
Settings → Environments. Set its deployment branch and tag policy to
**Selected branches and tags**, add a **Tag** rule matching `v*`, and a **Branch**
rule for `main` so AUR synchronization can also run by manual dispatch. Keep
production configuration in this environment, removing any
duplicate repository or organization variables and secrets. The desktop
archives carry this configuration in the compiled app, including when repackaged
by Nix.

Configure these environment variables:

| Variable | Value |
| --- | --- |
| `VITE_DESKFLEET_SERVER_URL` | Required official API origin for Electron, such as `https://fleet.example.com`. A missing or empty value fails the release build. |
| `VITE_STATSIG_CLIENT_KEY` | Optional Statsig client-public SDK key for Web and Electron. Missing or blank disables analytics. |
| `VITE_STATSIG_ENVIRONMENT` | Optional Statsig environment for both clients; defaults to the Vite mode, `production`. |
| `VITE_GTM_ID`, `VITE_GA_MEASUREMENT_ID`, `VITE_GOOGLE_ADS_ID`, `VITE_GOOGLE_ADS_INSTALL_LABEL` | Optional Google Tag / GA4 / Google Ads identifiers (or per-surface `VITE_DOCS_*`, `VITE_WEB_*`, `VITE_DESKTOP_*`, `VITE_APP_*` overrides). |
| `VITE_SENTRY_DSN` | Optional public Sentry DSN for Web and Electron renderers. Missing, blank, or invalid disables error reporting. |
| `VITE_SENTRY_ENVIRONMENT` | Optional Sentry environment for both clients; defaults to the Vite mode, `production`. |
| `SENTRY_ORG`, `SENTRY_PROJECT` | Sentry organization and project slugs; required for source-map upload when a valid DSN is configured. |
| `SENTRY_URL` | Optional self-hosted Sentry URL; defaults to `https://sentry.io/`. |
| `IOS_APP_PROFILE_NAME` | Exact name of the existing App Store Connect provisioning profile for `ai.yetanother.deskfleet`. |
| `IOS_BROADCAST_PROFILE_NAME` | Exact name of the existing App Store Connect provisioning profile for `ai.yetanother.deskfleet.BroadcastUpload`. |
| `IOS_SHARE_PROFILE_NAME` | Exact name of the existing App Store Connect provisioning profile for `ai.yetanother.deskfleet.ShareExtension`. |
| `DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS` | Comma-separated `<keyId>:<base64 DER SPKI>` ML-DSA-65 public keys compiled into the maintenance service. Required when signing Windows desktop service updates. |
| `WINDOWS_SERVICE_SIGNING_KEY_ID` | Optional key ID matching `WINDOWS_SERVICE_SIGNING_KEY` (defaults to `v1`). |

The reusable Build workflow binds its packaging job to `production` only when
Publish requests a production release. The caller passes the signing secret
names explicitly; the bound environment supplies their values. The official
API origin is injected only into Electron's build, so the Web artifact stays
same-origin.

Both clients receive the same Sentry release identifier automatically from the
Git tag, such as `deskfleet@v0.2.1`; no release variable needs configuring.
Tagged builds generate hidden source maps and upload them after compilation,
before packaging. The Web distribution is `web` and desktop uses the matrix platform.
Upload validates the desktop main and renderer maps on every platform and the Web
maps on native server/Web platforms (cross-built macOS targets upload desktop maps
only, reusing Linux x64's Web maps). It waits for processing and fails the
release if reporting is configured but credentials/maps are missing or delivery
fails. Maps are removed from the public Web output. See [error reporting](error-reporting.md#source-maps).

Keep production compilation in separate steps using each runner's native shell
(PowerShell on Windows). Running it through Git Bash selects Git's bundled Perl
instead of Strawberry Perl and can break the vendored OpenSSL build. The Bash
configuration check runs before either build and does not compile code.

Configure these secrets in the same environment:

| Secret | Value |
| --- | --- |
| `SENTRY_AUTH_TOKEN` | Token with source-map upload access, required when Sentry reporting is configured. Available only in the upload step. |
| `MAC_CSC_LINK` | Base64 Developer ID Application certificate and private key in a PKCS#12 archive. |
| `MAC_CSC_KEY_PASSWORD` | Password for that archive. |
| `APPLE_API_KEY_P8` | Base64 App Store Connect Team API private key (`.p8`). Developer access is sufficient for downloading existing iOS profiles and uploading builds. Individual keys cannot access provisioning endpoints. |
| `APPLE_API_KEY_ID` | App Store Connect API key ID. |
| `APPLE_API_ISSUER` | App Store Connect API issuer ID. |
| `APPLE_TEAM_ID` | Apple Developer Team ID that owns the iOS distribution certificate and provisioning profiles. |
| `IOS_DIST_CERT_P12` | Base64 Apple Distribution certificate and private key in a PKCS#12 archive (`.p12`). |
| `IOS_DIST_CERT_PASSWORD` | Password for that iOS distribution PKCS#12 archive. |
| `ANDROID_KEYSTORE_BASE64` | Base64 Android upload keystore (`.jks` or `.keystore`). |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password for the Android upload key. |
| `ANDROID_KEY_ALIAS` | Key alias inside the Android upload keystore. |
| `ANDROID_KEY_PASSWORD` | Key password for the Android upload alias. |
| `ANDROID_GOOGLE_SERVICES_JSON` | Optional `google-services.json` (plain JSON or base64) staged into `apps/web/android/app/google-services.json` during production Android builds and removed afterward. |
| `IOS_GOOGLE_SERVICE_INFO_PLIST` | Optional `GoogleService-Info.plist` (plain XML or base64) staged into `apps/web/ios/App/App/GoogleService-Info.plist` during signed iOS builds and removed afterward. |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Google Play Developer API service account JSON credentials for publishing to the `internal` track. |
| `WINDOWS_SERVICE_SIGNING_KEY` | Optional base64-encoded PKCS#8 ML-DSA-65 private key used during Windows packaging to sign `deskfleet-desktop-service.manifest.json`. |

The release overlay requires signing and notarization; missing credentials or a
failure prevents publication. PR, main, and ordinary manual Build runs package
without those credentials. The explicit `signed_ios` manual Build option binds
only the iOS job to `production`. Windows installers are unsigned in this initial
pipeline.

Signed and unsigned macOS builds share `scripts/package-macos-desktop.ts`, which
stages `auv`, `deskfleet-native-ui`, and `DeskFleetShare.appex` through
`package:dir`, signs (and notarizes/staples in production releases) via
`apple-cross package` and `rcodesign`, and emits the `.dmg`, `.zip`, `.blockmap`,
and `latest-mac.yml` artifacts.

macOS packaging rewrites the main and helper executables' Mach-O build UUIDs
before signing, giving each DeskFleet executable its own identity instead of
reusing Electron's UUIDs. macOS Local Network privacy uses those UUIDs to identify
the requesting app; collisions can apply an installed app's permission request
to another Electron app and leave direct WebRTC connections blocked. The bundle
also declares why DeskFleet needs local network access. Keep this processing
before code signing and notarization; see Apple's
[build UUID guidance](https://developer.apple.com/documentation/technotes/tn3178-checking-for-and-resolving-build-uuid-problems)
and [Local Network privacy guidance](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

Release validation on macOS must use the packaged app, because development
Electron has a separate OS permission identity. Verify direct terminal output
and live Session events from another machine after granting DeskFleet access in
**System Settings → Privacy & Security → Local Network**. Successful management
requests or inbound connections to the hosted daemon do not establish that the
renderer can initiate a direct peer connection.

Each tag produces a **draft** GitHub Release containing the desktop installers,
two Linux desktop archives, four Linux distribution packages (`.deb` for amd64
and arm64, `.rpm` for x86_64 and aarch64), the `deskfleet-nix.tar.gz` flake
bundle, five server/daemon archives, updater metadata and blockmaps, and the
Android arm64 APK (`deskfleet-<version>-android-arm64.apk`). Review its
generated notes and assets, then publish it in GitHub. Prerelease tags create
prerelease drafts.
The APK is signed with the Android upload key, while Google Play installs carry
Play's app signing key. Android cannot update one installation from the other
source; switching requires uninstalling first. APK installations check GitHub's
`releases/latest` endpoint instead of Google Play and open the newer signed APK
in the system browser when the user accepts an update.
Reruns can replace assets on a draft; they refuse to modify an already published
release.

The website reads GitHub's public `releases/latest` API in the browser and selects
the matching published stable release asset for the chosen platform and
architecture. Publishing a stable release makes it discoverable without another
Pages build. Drafts and prereleases do not replace the website's stable downloads;
failed requests and unavailable assets retain a link to GitHub Releases.

The installation section offers DMGs for Apple Silicon and Intel, Homebrew for
both macOS architectures, the Windows installer, and AppImage, DEB, RPM, AUR,
Linux Nix, and desktop archives on Linux. The macOS updater uses the ZIP for its
architecture. nix-darwin installations use the matching arm64 or x64 ZIP and
follow the instructions in the guide. DEB, RPM, Linux Nix, and Linux desktop
archives appear only when the published release contains their assets. The Nix command
uses that release's versioned flake URL. Homebrew uses the official tap for the
desktop cask and the daemon formula.
AUR links to the `deskfleet-bin` package page and remains available independently of
GitHub release assets. Neither Homebrew nor AUR displays GitHub's release
version as its own. Headless downloads remain separate server/daemon archives
(`deskfleet-macos-{arm64,x64}.tar.gz` on macOS). English, Chinese, and Japanese
pages share the same selection logic and localized instructions.

### Windows service signing key

To enable signed updates for the Windows desktop service, run the following
from the repository root with the locked Node toolchain. This creates a private
key file outside the checkout. Keep a protected backup for future releases.

```sh
(
  umask 077
  set -C
  mise exec -- node scripts/windows-service-signing.ts keygen v1 > "$HOME/deskfleet-windows-signing.env"
)
```

Set the public key as a GitHub Actions variable and the private key as a secret
in the `production` environment. The following commands configure the first key
with the default ID `v1`. When choosing another ID, also set the environment
variable `WINDOWS_SERVICE_SIGNING_KEY_ID` to that ID.

```sh
(
  set -eu
  . "$HOME/deskfleet-windows-signing.env"
  printf '%s' "$DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS" |
    gh variable set DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS --env production --repo yet-another-ai/deskfleet
  printf '%s' "$WINDOWS_SERVICE_SIGNING_KEY" |
    gh secret set WINDOWS_SERVICE_SIGNING_KEY --env production --repo yet-another-ai/deskfleet
)
```

The release compiles the public key into the maintenance service and signs the
desktop service manifest during Windows packaging. Installed maintenance
services gain the new trust key through the administrator-approved **Update**
action in Settings.

### iOS distribution signing and TestFlight

Tagged iOS releases and signed rehearsals reuse one Apple Distribution identity
and three existing App Store Connect provisioning profiles. The main app,
BroadcastUpload extension, and ShareExtension each have their own profile; all
profiles must contain the certificate in `IOS_DIST_CERT_P12` and the
`group.ai.yetanother.deskfleet` entitlement. In Apple Developer's Certificates,
Identifiers & Profiles, an Admin or Account Holder creates these profiles once,
selecting the explicit Bundle ID and the same distribution certificate for each.
Set the three profile names in the production variables above. No profile file
Secrets, Development certificates, device UDIDs, or development profiles are
needed for this release path.

Enable Push Notifications on the main App ID (`ai.yetanother.deskfleet`) in
Apple Developer. After enabling the capability, regenerate the main app's
App Store Connect profile and ensure it includes `aps-environment=production`.
Reuse the existing Apple Distribution certificate while it is valid. If the
profile name changes, update `IOS_APP_PROFILE_NAME` in the production
environment. Apple invalidates profiles for a modified App ID. See
[Apple's capability setup](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/).
The server uses a separate [APNs token signing key](../../apps/server/README.md#mobile-push-notifications)
for sending notifications. The App ID's APNs SSL certificate field can stay
empty with this authentication method.

The signing preparation step stages the P12 and App Store Connect API key in
`$RUNNER_TEMP` without a macOS Keychain, then `scripts/prepare-ios-signing.ts`
validates the PKCS#12 Apple Distribution certificate and matching private key
with OpenSSL and `node:crypto` and downloads the named profiles through read-only
App Store Connect API calls. Before compiling, it verifies each profile's CMS
signature structure, certificate and profile expiry, Team, Bundle IDs,
certificate binding, and App Group, exporting a normalized single-identity P12
and the three validated `.mobileprovision` paths. A Developer **Team** key can
perform this preparation; the CI never creates or repairs certificates or
profiles. Renew the distribution certificate and regenerate its profiles when
they expire, are revoked, or the required entitlements change.

`Tests (iOS)`, `Build (ios-arm64)`, and `Publish to TestFlight` all run on
`ubuntu-24.04` Linux runners (matching the Ubuntu 24.04 Swift 6 toolchain
staged by `setup-apple-cross`). `Tests (iOS)` and `Build (ios-arm64)` stage the
synthesized `iPhoneOS.sdk` (targeting iOS 16 or later), Clang/`ld64.lld` iOS
wrappers, Swift 6, and `rcodesign` via `.github/actions/setup-apple-cross`.
`scripts/package-ios-release.ts` compiles `App.xcodeproj` (`App`,
`BroadcastUpload`, `ShareExtension`, `CapApp-SPM`, and
`DeskfleetDesktopViewerFFI.xcframework`) with `apple-cross build-xcodeproj`.
For signed builds, it embeds each target's `.mobileprovision`, aligns each
target's entitlements against its profile (upgrading `aps-environment` to
`production` for the main app), signs bottom-up with `rcodesign` using scoped
per-extension entitlements, verifies every bundle's Mach-O linkage, signature,
and embedded `CSSLOT_ENTITLEMENTS` slot with `apple-cross verify`, and packs
`App.ipa` + `release.json`. Local macOS builds retain the `xcodebuild` path when
`DESKFLEET_APPLE_CROSS` is not set. Credentials and downloaded profiles are
removed in an `always()` step even when a build fails; failed builds upload only
`apps/web/ios/App/diagnostics/` as `deskfleet-ios-diagnostics` for seven days.

The `deskfleet-ios` artifact contains `App.ipa` and `release.json`, which records
the Bundle ID, marketing version, and build number. CI assigns the build number
from its run number and attempt, using the same value in the app and extensions.
The first tagged release with this numbering scheme must use a new marketing
version; an already-uploaded version may have a higher legacy build number.
An upload retry uses the artifact's existing version rather than allocating a
new build number. `scripts/publish-ios-release.ts` checks Apple's upload records
before sending the IPA: completed uploads are reused, processing uploads are
polled, and failed uploads report Apple's error. New deliveries delegate to
`apple-cross upload-testflight` (`v1/buildUploads` over HTTPS, requiring no
`xcrun altool` or macOS runner). Transmission errors also check the upload state
before reporting failure. The job succeeds only after Apple finishes processing;
a processing timeout can be retried without rebuilding. This publishes to
TestFlight and does not submit the app for App Review.

The main app's `apps/web/ios/App/App/Info.plist` sets
`ITSAppUsesNonExemptEncryption` to Boolean `false`, declaring that the app uses
no non-exempt encryption. Xcode includes this declaration in the IPA, so new
TestFlight and App Store uploads do not require the repeated export compliance
questionnaire. See [Apple's encryption declaration key](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption).

Before the next release tag, run **Build → Run workflow → signed_ios = true** on
a branch allowed by the production environment's deployment rules. This skips
desktop and Android jobs, uses the same signing path, and produces the IPA and
metadata without uploading to TestFlight. Inspect the main app and extension's
signatures and profiles in that artifact. After unzipping `App.ipa`, confirm
the main app reports `production` for TestFlight and App Store builds.

```sh
codesign -d --entitlements - --xml Payload/App.app | plutil -extract aps-environment raw -o - -
```

Validate the proposed Developer Team key in this rehearsal before switching
production back from an Admin key. The `APPLE_API_*` secrets are also used by
macOS notarization, so keep their declarations and verify that shared consumer
when rotating the key.

### Desktop updates

Electron uses `electron-updater` with the public GitHub provider for
`yet-another-ai/deskfleet`. Packaging generates `latest.yml`, `latest-mac.yml`,
`latest-linux.yml` and `latest-linux-arm64.yml`. The release job combines the
two macOS manifests into one `latest-mac.yml` so the updater can select the ZIP
for its architecture. The draft requires all four manifests, both macOS ZIPs
and their blockmaps, and the Windows blockmap.
Each release carries its own metadata, including prereleases. GitHub's release
status controls discovery, so a draft cannot trigger an update and stable clients
do not receive prereleases. Publish complete releases with a higher version;
never replace assets on an existing published release.

The Electron main process checks for updates on startup and every 30 minutes.
Settings → Updates shows the installed version and can trigger a check on demand.
**Settings → Preferences → Automatically download updates** is enabled by default
and saved under `updates` in `preferences.json` under Electron's `userData`
directory (migrating legacy `updates.json`). On desktop,
**Install updates on quit** is also enabled by default under that preference.
When both are enabled, discovered updates download in the background and install
silently without relaunching when the user quits from the tray. If a download is
still in progress when the user quits from the tray, the window and tray close,
hosted services stop, and the main process waits for the download to finish
before installing. OS shutdown, signals, and in-app restarts skip quit
installation. Clicking **Update and restart** stops the embedded daemon, then
installs and restarts the app immediately. When automatic download is disabled,
clicking **Update and restart** downloads the update first before installing and
restarting. When **Install updates on quit** is disabled, ordinary app exit does
not install an update.
Windows uses NSIS, macOS uses the signed update ZIP, and Linux requires running
the AppImage. Windows updates use the published blockmap for differential
downloads; electron-updater falls back to a full installer when a differential
download cannot be applied. Development runs do not check for updates.

AppImage updates retain electron-updater's download and file replacement logic.
DeskFleet starts a detached shell supervisor before quitting, waits for the old
client process to exit (releasing its single-instance lock), then launches the
updated AppImage with the original arguments. The supervisor waits for the new
application to exit instead of replacing itself or exiting after spawn. This
keeps NixOS's `appimage-run`/Bubblewrap `--die-with-parent` launcher alive even
when AppImages are invoked directly through the system's binfmt handler. Failure
to spawn the supervisor is reported before the old client quits.

Installed upgrades still need platform release testing: metadata generation and
unit tests do not demonstrate a successful installation on Windows, signed macOS
or either Linux architecture.

### Homebrew distribution

macOS desktop and daemon packaging is maintained in
[`yet-another-ai/homebrew-tap`](https://github.com/yet-another-ai/homebrew-tap).
DeskFleet owns application versions, signing, and release assets; the tap owns
the Cask, daemon formula, release metadata validation, synchronization, and
utility checks. The Cask installs the signed and notarized Apple Silicon or
Intel DMG matching the host and retains the app's built-in updater. The formula
installs only `deskfleet-daemon` from `deskfleet-macos-{arm64,x64}.tar.gz` and
exposes `brew services`. Install with:

```sh
brew install --cask yet-another-ai/tap/deskfleet
brew install yet-another-ai/tap/deskfleet-daemon
```

Packaging synchronization lives only in the tap. It runs on a schedule and by
manual dispatch there; DeskFleet does not notify the tap and does not need a
`TAP_SYNC_TOKEN` or any other cross-repository secret for Homebrew. The tap
reads GitHub's latest stable Release, validates both macOS DMGs and both macOS
daemon archives, and updates its synchronization PR. Homebrew verifies each
installer's SHA-256 during installation. Drafts, prereleases, and unreleased
version changes do not advance packaging. Preserve published assets: the tap
rejects same-version digest changes and automatic downgrades. Every stable
release must continue publishing all four macOS artifacts the tap sync requires:
`deskfleet-<ver>-mac-{arm64,x64}.dmg` and `deskfleet-macos-{arm64,x64}.tar.gz`.

Configure the tap's required check before relying on scheduled updates. Tap
setup and maintenance are documented in its
[maintenance guide](https://github.com/yet-another-ai/homebrew-tap/blob/main/agents/docs/maintenance.md).

If tap synchronization or PR checks fail, repair the reported problem and
retry in the tap:

```sh
gh workflow run sync-deskfleet.yml --repo yet-another-ai/homebrew-tap --ref main
```

Manual dispatch reconciles the latest stable Release without a tag input. A
delayed or failed sync leaves the published Release and desktop updater
available; the tap retains its previous packaging until synchronization and
merge succeed.

### AUR distribution

The `deskfleet-bin` package repackages the versioned Linux desktop archives used
by Nix, retaining their bundled Electron and hosted daemon. The AUR recipe
installs the application and its desktop integration; Arch manages upgrades and
the AppImage updater stays disabled. The generator accepts the two desktop
archives and produces `PKGBUILD` and its helper files. The generated `.SRCINFO`
and package must be verified on Arch before publication.

`.github/workflows/aur-publish.yml` reconciles GitHub's latest published stable
release on release publication or manual dispatch. It uses the current default
branch packaging implementation and the selected release version, downloads
both desktop archives, computes their checksums, and builds the x86_64 package in
Arch. The check compares the local sources in `.SRCINFO` with the checksummed
helpers and stages them alongside `PKGBUILD` and `.SRCINFO`. The review artifact
and AUR push use this same directory, excluding cached archives and build logs.
Drafts and prereleases do not advance AUR. A release without both desktop
archives cannot be synchronized.

Stable release publication automatically synchronizes AUR after package
validation. The synchronization job uses the `production` environment. Prepare
the following configuration before publishing:

- Confirm `deskfleet-bin` is available in AUR, or arrange maintainership of the
  existing package. Register a dedicated SSH public key with the AUR account.
- In the `production` environment, add its private key as the Actions secret
  `AUR_SSH_PRIVATE_KEY` and a verified `known_hosts` entry for `aur.archlinux.org`
  as the variable `AUR_SSH_KNOWN_HOSTS`. Verify the host key through a trusted
  channel before recording it.

Manual dispatch defaults to dry-run and does not push to AUR:

```sh
gh workflow run aur-publish.yml --ref main
```

To retry publication of the latest stable release, explicitly disable dry-run:

```sh
gh workflow run aur-publish.yml --ref main -f dry_run=false
```

The workflow compares `pkgver` and `pkgrel` with the existing AUR package; it
refuses downgrades and changes without a version increase. For an intentional
same-version recipe change, increase `pkgrel` in `packaging/aur/PKGBUILD.in`,
run and review a dry run, then retry publication. A failed sync leaves the
previous AUR package intact. The AUR repository contains the recipe and helper
files, not the downloaded application archives.

### DEB and RPM distribution

Each release repackages the prebuilt Linux desktop archive into Debian and RPM
packages instead of rebuilding the application:

| Asset | Package manager | Architecture |
| --- | --- | --- |
| `deskfleet-<version>-linux-amd64.deb` | `apt` / `dpkg` | x86_64 |
| `deskfleet-<version>-linux-arm64.deb` | `apt` / `dpkg` | arm64 |
| `deskfleet-<version>-linux-x86_64.rpm` | `dnf` / `rpm` | x86_64 |
| `deskfleet-<version>-linux-aarch64.rpm` | `dnf` / `rpm` | aarch64 |

Both formats install the Electron app under `/usr/lib/deskfleet`, a
`/usr/bin/deskfleet` launcher, the desktop entry, the icon, and license files.
The launcher sets `DESKFLEET_LAUNCHER` for Linux autostart and unsets `APPIMAGE`
so package-managed installs never self-update. Package managers own upgrades.
`scripts/package-linux-release.ts` extracts and validates each versioned desktop
archive, applies the same payload, and builds with `dpkg-deb` and `rpmbuild`.
SemVer prereleases are translated to `~` in package versions so
`1.2.3-rc.1` sorts before `1.2.3` in both package managers.

`.github/workflows/linux-packages.yml` builds each architecture on its native
Ubuntu runner. It then installs, reinstalls, smoke-tests, and removes the
packages inside disposable Ubuntu 24.04 and Fedora containers. The
installed-package smoke covers the native addon, PTY execution, bundled ACP
adapters, DeepSeek Harness and its native FFI, the packaged renderer, the hosted
daemon, autostart through the launcher, and disabled self-updates. Validation
also requires `chrome-sandbox` to remain setuid root; Chromium keeps its sandbox
enabled. The packages are unsigned, like the Windows installer. Repositories and
users that require signatures must sign or verify them independently.

### Nix distribution

Nix installs the prebuilt Linux desktop archive for `x86_64-linux` or
`aarch64-linux`. On macOS, the same release flake exposes the signed Apple
Silicon and Intel app bundles for nix-darwin. For tagged releases, Build compiles
the desktop app once per architecture under the existing `production`
environment and packages Linux as an AppImage and a `tar.gz`, and macOS as a
signed ZIP. The archives already contain the official API, Statsig, and Sentry
configuration. Changes to those variables take effect in the next release. The
same Linux archive supplies the DEB, RPM, AUR, and Linux Nix packages.

Every release automatically generates `deskfleet-nix.tar.gz` from the templates
under `nix/`. This bundle contains a flake with a locked nixpkgs input and the
versioned GitHub Release URLs and SHA-256 hashes of both Linux desktop archives
and both macOS app ZIPs (`mac-arm64` and `mac-x64`). Hashes are computed from the
published archives at packaging time; do not invent them. The repository's
`nix/flake.nix` is a release template; install from a generated release bundle.
For a release containing that asset, replace `<VERSION>` with its version without
the `v` prefix:

```sh
nix profile add 'https://github.com/yet-another-ai/deskfleet/releases/download/v<VERSION>/deskfleet-nix.tar.gz'
```

Use `nix run` with the same URL to try that version. A versioned URL keeps the
selected release reproducible. The generated default package is `deskfleet`.
Nix manages installed package updates; the AppImage updater stays disabled.

For macOS, add the release bundle as a nix-darwin flake input, apply
`overlays.default`, and add `pkgs.deskfleet` to `environment.systemPackages`.
nix-darwin's application activation copies the bundle to
`/Applications/Nix Apps` and owns upgrades. Do not install the macOS app with
`nix profile add`: a profile entry does not register the app bundle with
LaunchServices or place it under `/Applications`.

The Linux Nix derivation patches the packaged ELF interpreter and library paths,
installs the desktop entry and icons, and supplies the runtime libraries and
GStreamer plugins. The macOS derivation only unpacks the signed ZIP into
`$out/Applications/deskfleet.app`; it disables fixup and stripping so the
Developer ID signatures on every Mach-O file survive. Neither derivation
compiles Rust or runs pnpm. Electron, the native addon, ASAR contents, ACP
adapters, and embedded daemon come from the same app as the release installers.
The daemon continues to run in Electron's main process. Koffi's unused musl
variant is removed from the glibc package before ELF fixup; its glibc variant
remains subject to dependency validation.

The updater gate disables electron-updater when a packaged macOS app runs from
`/nix/store` or `/Applications/Nix Apps`. Nix and nix-darwin therefore remain
the only owners of the installed version; the read-only app bundle is never
replaced by a downloaded update.

The launcher identifies itself to Linux autostart through
`DESKFLEET_LAUNCHER`. After upgrading, launch the new version once to refresh an
enabled startup entry. GPU drivers and the user's desktop session services,
including Portal/PipeWire on Wayland, remain host responsibilities.

The Nix workflow downloads the desktop archives from Build in the same workflow
run and generates the flake bundle. It preloads each archive into Nix's
fixed-output store, allowing flake checks, installation, and smoke tests before
the versioned release URLs are public. Its Linux smoke checks native-addon
loading, bundled ACP adapters, dsh startup and native FFI, the packaged renderer,
the hosted daemon, startup registration through the Nix wrapper, and disabled
self-updates. The macOS job checks the app bundle layout and verifies the
preserved code signature with `codesign`.
On the disposable Ubuntu runner, the workflow allows Chromium's user namespace
sandbox through AppArmor and runs the installed package with sandboxing enabled.

`Gate` includes the DEB/RPM workflow after packaging builds. Publish also requires
Nix and AUR validation before creating the draft release or publishing the service
images. Nix reuses the configuration already compiled by Build, so it needs no
production environment access, configuration snapshot, synchronization workflow,
or additional token. Nix binary-cache publication is not configured.

### Server image

The same successful tag build pushes
`ghcr.io/yet-another-ai/deskfleet-server:<version>` as one Linux amd64/arm64 image.
Stable tags also update `:latest`; prerelease tags publish only their version.
This image push happens on the tag build, independently of the later manual
publication of the draft desktop release. It uses `GITHUB_TOKEN`, so no registry
password secret is needed. After the first push, set the GHCR package visibility
to public if anonymous image pulls are required; repository visibility alone does
not make a new package public. See the [server guide](../../apps/server/README.md)
for configuration and a container run example.

The image reuses the native Linux server binaries and built Web files from Build.
Publish downloads `deskfleet-web` from the same workflow run and includes it in
both architectures at `/usr/share/deskfleet/web`. The image sets
`DESKFLEET_WEB_DIRECTORY` to that directory, so one Actix process serves the Web
application and API. Both are upgraded and rolled back with the image tag.

Each Linux runner stages its Web build alongside the server binary, builds that
runtime image, and starts it against a disposable PostgreSQL container. The
smoke test checks `/healthz`, the Web entry point and assets, authentication-page
fallback, 404 responses for missing API routes and assets, and graceful shutdown
before uploading its archive. Docker does not compile the Rust server or Web app
again.

### Super Agent image

Each native Linux Build runner builds the root flake's `super-agent-image`
output. The package uses the same locked Node, pnpm and workspace dependency
fetches as the Web build. Its image includes Eve and the PostgreSQL bootstrap
command. The image smoke test
bootstraps a disposable PostgreSQL database, starts Eve, checks its private
channel authentication, and sends a task through the Rust Team API. A scripted
model drives Eve through MCP discovery and Session creation on a fixture
daemon connection. The test checks the delegated actor and reads the resulting
reply through the Team API. It uses a local Statsig gate override and requires
no model credential.

Eve uses Gateway model IDs and context windows to compile its dynamic model
selector. `nix/super-agent-model-catalog.json` pins that input for offline
builds. To refresh it, run `mise run super-agent:build` with access to the
Gateway catalog, then run `mise exec -- node scripts/update-super-agent-model-catalog.ts`
and review the snapshot. Model credentials and the operator's model selection
are supplied at runtime.

Tag builds publish the two tested architectures together under
`ghcr.io/yet-another-ai/deskfleet-super-agent:<version>`. Stable releases also
update `:latest`. See the [Super Agent guide](../../apps/super-agent/README.md#run-the-container)
for the deployment commands.

### Experimental Nix server image

The repository-root `flake.nix` and `flake.lock` own source builds for the server
and Web application. `nix/server.nix` uses Crane to build the selected server
package with a separate Cargo dependency derivation. Its source filter keeps
workspace metadata and the backend's actual sources, including embedded SQL.
`nix/web.nix` installs the filtered `@deskfleet/web...` workspace offline from
`pnpm-lock.yaml` package integrity hashes (via `nix/import-pnpm-lock`'s pure
Nix lockfile parse and `mitm-cache` fetches), then builds the browser bundle.
Lockfile updates change those fetch inputs directly; there is no aggregate
fixed-output dependency hash to refresh and no YAML import-from-derivation. The classifier
treats the root manifest, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `patches/`,
and the Web, component, and daemon package manifests as packaging inputs so the
image build still runs when they change. Toolchain versions follow `mise.toml`
and the locked download metadata in `mise.lock`, which `nix/toolchain.nix` reads
for the Node and pnpm builds, so the classifier includes those files too.

`nix/server-image.nix` uses `dockerTools.buildLayeredImage` to include the runtime
closure, CA certificates, interactive Bash, coreutils, and independent server
and Web outputs. No Ubuntu base or apt step is involved. Docker remains the
runtime for the image smoke test; it does not build these components. Both
architectures are evaluated in every
Nix server job. PR and main-push packaging runs build and smoke-test amd64;
scheduled and manual full CI runs also build and smoke-test ARM64 natively.

This experiment uses default public frontend configuration without production
credentials or telemetry settings. The existing release image and source-map
upload flow remain owned by Build and Publish. A future release cutover must
upload maps matching the Nix-built Web output. The ordinary server binaries also
remain in their portable release archives; a binary linked against Nix store
paths cannot replace those archives directly.

Nix build outputs and container layers have separate caches. No project binary
cache is published; the runners can substitute upstream packages, while the
project's cold source build remains part of this experiment. Compare compressed
image size, cold/warm build time, and changed layer bytes before treating this
path as a release optimization. See the [server guide](../../apps/server/README.md#experimental-nix-source-image)
for local commands and lockfile-driven Web dependency installs.

## Documentation-only changes

Static validation still runs for documentation changes. The independent runtime
test and build jobs can be skipped only when the complete change is ordinary
documentation under the classifier's explicit allowlist.
Files under `specs/` are executable models, not documentation. A change that is
only those models, or those models plus repository documentation outside
`docs/`, is `specs_only`.
`scripts/ci-docs-only.ts` sets that class, preflight runs `spec:test` and `spec:replay`, and
static checks, platform suites, and packaging are skipped. Changes to Rust
replay models also select the backend job for PostgreSQL and native loopback
[ITF replay](control-plane-verification.md#transport-replay). `Gate` accepts the
packaging skip because `run_build` is false. Website deployment also skips this
class because no artifact was built. Any website edit under `docs/` retains
the static build and deployment. The class is specified in
[control-plane verification](control-plane-verification.md).

This static tier includes the website typecheck and VitePress build, even for
Markdown-only edits under `docs/content/`. Website theme components,
configuration, and assets require the full tier because they are not Markdown.

The classifier checks the PR merge-base-to-head diff or the entire main push's
before-to-after diff. Executable files, symlinks, skills, manifests, lockfiles,
tool configuration, and workflow changes require full validation. A diff whose
paths are only `specs/*.qnt` and repository documentation outside `docs/` is
the `specs_only` exception above. Empty or unavailable diffs, malformed events,
and classification errors also select the
full tier. Manual and scheduled runs use full validation. Classification uses
the hosted runner's Node and does not install a toolchain. An older runtime or
missing output keeps the full tier.

`Gate` requires successful classification and Test. It checks the selected
Linux package, Nix server, and mobile or desktop Build calls independently.
A desktop-only smoke build requires Linux packages and skips the separate
Build call. Failed, cancelled, or unexpectedly skipped required work fails the gate.

## Toolchains and caches

CI installs tools with `mise install --locked`, uses locked Cargo dependencies,
and installs the pnpm workspace with `--frozen-lockfile`.
Task definitions live in `mise.toml`; the workflows select tasks and execution
platforms instead of maintaining another set of validation commands.

GitHub-hosted macOS runners are often throttled by nodejs.org while downloading
the locked Node archive, slow enough that mise's download budget expires first.
The setup action rewrites `https://nodejs.org/dist/` to the npmmirror CDN on
macOS only. The lockfile still records the nodejs.org URL and checksum, and
mise checks the downloaded bytes against that checksum. Linux and Windows keep
using nodejs.org. Test and Build jobs give mise their read-only job token for
GitHub release metadata during tool installation, including on pull requests.

Native Linux dependencies, RPM tooling and the Ubuntu package check use
`scripts/ci-apt-install.sh`. It bounds index and package downloads and retries
once with fresh indexes from the signed Ubuntu archive. Installation runs
once so dpkg failures stay visible. Only repository packages use
`--no-download` because Ubuntu 24.04 loses the absolute path to local DEBs
with this flag.

Android CI jobs install `.github/actions/setup-gradle-mirror` into Gradle's
`init.d` directory so hosted runners prefer Google's Maven Central mirror
(`https://maven-central.storage-download.googleapis.com/maven2/`) with
`mavenCentral()` kept as fallback. This covers `pluginManagement`,
`dependencyResolutionManagement`, project `buildscript` repositories, and
subprojects that declare their own repositories without changing local Gradle
builds.

When the suites are scheduled together, daemon tests wait for Rust tests to
finish, and desktop tests wait for native compilation, Rust tests, and daemon
tests. Each suite sizes its own worker pool; hosted macOS runs hit renderer
navigation deadlines while native compilation was active. Separating Rust and
daemon tests also avoids overlapping SQLite storage
workloads while daemon IPC deadlines are active. These are ordering constraints:
running only `check:daemon` or `check:desktop` does not add the other suites.

The Windows Codex installer smoke test starts a real PowerShell process.
`check:daemon` runs it separately after the parallel Node test pool; the
existing process and test deadlines are unchanged. This keeps startup contention
from the other daemon test workers out of the installer prompt contract check.

Choose each test's SQLite storage from the behavior it asserts:

| Test boundary | SQLite storage |
| --- | --- |
| Catalog operations, Agent configuration, authorization, enrollment validation, IPC, peer negotiation, machine-reset coordination, live worktree preferences, and schedule/workspace races | Independent in-memory catalog per test and machine context |
| Schema upgrades, rollback, constraints, and transactions | In-memory database with the real migrations |
| Catalog identity, journal/history, archive, or pending-work recovery after closing and reopening the database | Temporary database file |
| Ownership checks through separate connections to the same catalog | Temporary database file |
| Production startup, packaged daemon, and end-to-end application smoke tests | Default file catalogs |

In-memory catalogs run the same migrations, foreign keys, and transaction logic
as file catalogs. Inject `openInMemoryCatalog` explicitly at `DaemonCatalog.init`
or through the daemon/runtime's `openCatalog` option; Rust behavior tests use
`LocalCatalog::open_in_memory`. Do not switch all CI databases through an
environment variable. Each replacement machine context gets a fresh catalog;
tests rebuilding only an Agent service keep their existing catalog open.

Git repositories and worktrees, discovery records, credential/settings JSON, and
terminal transcripts still use real temporary files. A restart test needs a file
catalog only if its asserted persisted state lives in SQLite: the provider-control
restart test uses a fresh in-memory catalog per daemon while checking and reloading
`agent-providers.json` through authenticated IPC.

The daemon catalog, shutdown, development-data isolation, durable registration
reset, and scheduled-session recovery tests retain file catalogs across restart.
Rust store tests retain file catalogs for identity, journal replay, archive, and
pending-question recovery, plus the independent-connection ownership test. These
cover persistence while behavior-only fixtures keep file creation and migration
I/O out of IPC and lifecycle timeout budgets.

`.github/actions/setup-mise` sets `MISE_ENV=ci`, which loads `mise.ci.toml`
on top of `mise.toml`. It holds the CI-only Cargo settings: no incremental
state, no DWARF debug info on dev/test builds (preserving panic file/line
locations while keeping Cargo target caches within the 10 GB quota), and the
faster release profile above. mise-action exports them to later steps, so plain
`cargo` steps see the same environment as `mise run`. Reproduce a CI build
locally with `mise -E ci run <task>`.

The repository's 10 GB Actions cache budget goes to compiled Cargo dependency
artifacts. The Rust cache action bundles Cargo registry and Git dependency
data with the target directory. Its keys include the role, OS, architecture,
Rust toolchain, relevant environment, and workspace dependencies. Only
eligible jobs on `main` write entries. Eligible pull request jobs can restore
main's entries, and a save skips an exact hit. Jobs that compile the same
profiles and features share one entry per platform and role.

All consumers of the test cache set `CARGO_BUILD_TARGET` to the host triple
before restoring it. This matches napi's explicit target and lets Cargo reuse
dependencies when profiles and features match. Backend smoke tests point
`DESKFLEET_SERVER_BINARY` at the resulting host-specific debug executable.
Local builds retain their normal target paths.

| Role | Jobs | Saves |
| --- | --- | --- |
| `test` | Tests on each platform; Static checks and PostgreSQL restore Linux's entry | Tests only |
| `release` | Native Linux/Windows Build | Main Linux x64 smoke builds |
| `release-macos-arm64` | Apple Silicon macOS cross-build on Linux x64 | Scheduled macOS arm64 builds |
| `release-macos-x64` | Intel macOS cross-build on Linux x64 | Scheduled Intel macOS builds |

The steady-state budget is 7 GiB. This leaves about 3 GiB for overlapping
uploads. After removing superseded entries and retired Darwin release caches,
cleanup evicts the scheduled `release-macos-x64` cache first, then other
`release-*` caches, then the least recently used platform tests. Other active
tools count toward the budget. Budget eviction only targets DeskFleet Cargo
entries. Concurrent uploads may temporarily exceed the budget.

Preflight and tagged production builds use fresh Cargo directories. The Rust
cache action saves compiled dependencies after a failed test as well. Per-crate
sccache entries previously filled the quota and evicted Cargo target caches.

iOS CI sets `DESKFLEET_IOS_TARGETS=aarch64-apple-ios` in both `Tests (iOS)` and
`Build (ios-arm64)` so `scripts/build-ios-viewer.ts` cross-compiles only the
arm64 device slice linked by `apple-cross build-xcodeproj`, while default local
`cap sync ios` on macOS continues staging both device and simulator slices.

Each job installs its locked mise tools and workspace packages directly. In
CI, mise can download the pinned Cargo Shear release binary. Cargo downloads
missing dependencies on demand, and jobs that launch Electron install its
binary at first use. Keep the job's pnpm store intact after the frozen install
because offline DeepSeek Harness deployment uses its package snapshots.

Main CI runs `scripts/ci-prune-caches.ts` after classification to pick up
leftovers from interrupted runs. Each platform test in `test-platform.yml`
and each eligible release build also requests a sweep after a cache miss
or fallback. The sweeps depend on their own writer job because rust-cache
uploads in a post step. They check the actual cache list, so a missing or
empty upload cannot replace a working entry. Sweeps queue one at a time
across main runs. Maintenance failures do not block successful tests.

Only the isolated `prune-caches.yml` job runs with Actions write access,
on `main` outside pull requests. Reusable workflow callers pass the
permission ceiling through the call chain. Runtime, build and package jobs
keep read-only tokens. The script removes retired mise, standalone Cargo
download, pnpm store, and Electron archive entries, plus entries outside
`main`. For active families it retains the newest key, grouping keys without
their changing input hashes. Run it locally with `GITHUB_REPOSITORY` and
`GITHUB_TOKEN` set and `--dry-run` to list its proposed deletions.

Heron's Nix, coverage upload, Playwright, plug-in SDK, signing, and symbol-upload
jobs are not part of this workflow. DeskFleet keeps the orchestrator, the reusable
Test and Build workflows, and this cache policy.

## Local validation

```sh
mise install --locked
mise run check
mise run build
mise run daemon:smoke
```

These commands validate the current host. Hosted runners provide the other
supported operating systems and native architectures.
