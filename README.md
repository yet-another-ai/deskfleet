<p align="center">
  <img src="packages/components/src/assets/deskfleet.png" width="96" height="96" alt="DeskFleet logo" />
</p>

<h1 align="center">DeskFleet</h1>

<p align="center">
  All your agents, working together.<br />
  Connect your team's computers, keep using the agents you love, and step in whenever you're needed.
</p>

<p align="center">
  [<a href="https://www.deskfleet.org">Website</a>]
  [<a href="#installation">Install</a>]
  [<a href="#features">Features</a>]
  [<a href="#architecture">Architecture</a>]
  [<a href="#development">Development</a>]
  [<a href="#documentation">Documentation</a>]
  [<a href="CONTRIBUTING.md">Contributing</a>]
</p>

<p align="center">
  <a href="https://github.com/yet-another-ai/deskfleet/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yet-another-ai/deskfleet/ci.yml?label=CI" alt="CI Status" /></a>
  <a href="https://github.com/yet-another-ai/deskfleet/releases"><img src="https://img.shields.io/github/v/release/yet-another-ai/deskfleet" alt="GitHub Release" /></a>
  <a href="https://aur.archlinux.org/packages/deskfleet-bin"><img src="https://img.shields.io/aur/version/deskfleet-bin?label=AUR" alt="AUR Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/yet-another-ai/deskfleet" alt="License" /></a>
  <a href="https://github.com/yet-another-ai/deskfleet/issues"><img src="https://img.shields.io/github/issues/yet-another-ai/deskfleet" alt="GitHub Issues" /></a>
  <a href="https://github.com/yet-another-ai/deskfleet/pulls"><img src="https://img.shields.io/github/issues-pr/yet-another-ai/deskfleet" alt="GitHub Pull Requests" /></a>
</p>

<p align="center">
  <a href="https://discord.gg/YmxPdN4HvD"><img src="https://img.shields.io/badge/Discord-Join%20Server-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/askdeskfleet"><img src="https://img.shields.io/badge/X-@askdeskfleet-000000?logo=x&logoColor=white" alt="X (@askdeskfleet)" /></a>
</p>

<p align="center">
  <a href="https://www.producthunt.com/products/deskfleet?embed=true&amp;utm_source=badge-featured&amp;utm_medium=badge&amp;utm_campaign=badge-deskfleet" target="_blank" rel="noopener noreferrer"><img alt="DeskFleet - Run coding agents together across your team’s machines | Product Hunt" width="250" height="54" src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1330907&amp;theme=neutral&amp;t=1795705572626"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/content/public/demo-desktop-dark.png" />
    <source media="(prefers-color-scheme: light), (prefers-color-scheme: no-preference)" srcset="docs/content/public/demo-desktop-light.png" />
    <img src="docs/content/public/demo-desktop-dark.png" alt="DeskFleet workspace showing machines, an active agent session, and live Git diffs" width="100%" />
  </picture>
</p>

> [!TIP]
> **Quick Install**
>
> **macOS** (Apple Silicon & Intel) via [Homebrew](https://brew.sh/):
> ```sh
> brew install --cask yet-another-ai/tap/deskfleet
> ```
>
> **Arch Linux** via [AUR](https://aur.archlinux.org/packages/deskfleet-bin):
> ```sh
> yay -S deskfleet-bin
> ```
>
> **Linux** (`x86_64` / `ARM64`) with [Nix flakes](https://nixos.org/download/) enabled (replace `<VERSION>` without the `v` prefix):
> ```sh
> nix profile add 'https://github.com/yet-another-ai/deskfleet/releases/download/v<VERSION>/deskfleet-nix.tar.gz'
> ```
>
> **Mobile**: [**iOS & iPadOS** (App Store)](https://apps.apple.com/us/app/deskfleet/id6833434060) · [TestFlight](https://testflight.apple.com/join/p35j7ubC) · [**Android** (Google Play)](https://play.google.com/store/apps/details?id=ai.yetanother.deskfleet) · [Signed APK & Desktop Installers (GitHub Releases)](https://github.com/yet-another-ai/deskfleet/releases)

## Why DeskFleet?

Coding agents are most effective when they run on the computers that already hold your repositories, local toolchains, and credentials. In practice, those sessions usually live inside isolated terminal tabs on one person's laptop or an SSH window on a build server.

**DeskFleet** brings the agents running across your team's workstations and headless servers into a single shared workspace:

- **Use the agents you already know** on the machines where your code lives.
- **Work together in the same session**—read the conversation, queue follow-up tasks, steer an active turn, review inline comments, or approve tool permissions as a team.
- **Step in directly** through live Git diffs, native PTY terminals, port forwarding, file transfers, and native remote desktop access whenever a task needs human hands.

Both the client applications and the control-plane server are open source under [Apache-2.0](LICENSE).

## Features

- **Bring Your Own Agents (ACP)** — Connect installed and authenticated [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) agents including **Codex CLI**, **Claude Code**, **Cursor CLI**, **Grok CLI**, **Grok (Unified)**, **Pi Coding Agent**, **Oh My Pi**, **CodeBuddy Code**, **DeepSeek Harness** (also bundled in Desktop), **Antigravity**, or custom ACP executables. Manage installation, updates, interactive CLI login, and existing workspace imports from **Settings → Agents**.
- **Shared Team Sessions** — Multiple teammates can participate in the same live agent session from desktop, mobile, or Web. Messages keep author attribution, queued prompts stay in a shared backlog, **Steer now** redirects an active turn when supported, and answered permissions or questions update for everyone. Add inline comments on Git diffs and Markdown/file previews, sync prompt snippets, and receive desktop or mobile push notifications when tasks finish or need input.
- **Isolated Worktrees or Live Directories** — Group local directories into Workspaces, start sessions in fresh Git worktrees from committed `HEAD` or live directories (or machine-scoped without a Workspace), and configure branch naming and automatic cleanup with local-change protection in host settings or `<repo>/.deskfleet/config.json`.
- **Archive & Restore Without Losing Context** — Archiving stops active processes and applies your host's worktree cleanup and local-change protection settings while keeping conversation and terminal history intact. Restoring retains protected checkouts or recreates cleaned worktrees at their saved committed `HEAD`s. Directory sessions never touch source files.
- **Peer-to-Peer WebRTC Access & Native Remote Desktop** — Inspect live Git diffs, preview Markdown/PDF/images, attach to persistent WebGL PTY terminals, forward loopback TCP ports and Web Previews, transfer files in a two-pane browser, and control remote desktops with system audio via the native Rust viewer (hardware AV1/H.265/H.264 and PyroWave decoding, privacy screen, and optional Windows locked-session control) over authenticated WebRTC with TURN relay fallback (or a Team's own TURN server).
- **Cross-Machine Coordination, Super Agent & Scheduled Tasks** — Every managed session receives the built-in `@deskfleet/mcp` server for inspecting context, orchestrating sessions, handing off files (`deskfleet_remote_file_*`), forwarding ports (`deskfleet_remote_port_forward`), and managing recurring **Scheduled tasks** across enrolled machines, alongside custom stdio, Streamable HTTP, or SSE MCP servers. Optionally deploy the hosted **Super Agent** coordinator (`apps/super-agent`) to coordinate work across machines from one conversation.
- **Desktop, Mobile & Web** — Native desktop apps for macOS, Windows, and Linux (with an embedded daemon and tray mode), native mobile apps for **iOS/iPadOS**, **Android**, and **HarmonyOS NEXT** (with multi-window support and native Rust remote desktop viewers), an installable **Web PWA**, and a standalone headless daemon (including Android via Termux).
- **Offline-Readable History** — Each machine daemon keeps its authoritative execution journal in local SQLite and synchronizes replicas to the central PostgreSQL server, so conversations remain readable even when a machine is offline.
- **Your Environment, Your Credentials** — Repositories, local build tools, and agent CLI credentials remain on the executing machine. Accounts support email/password, Passkeys, optional GitHub/Google OAuth login, and optional GitHub App integration to browse Issues and PRs and attach them to prompts.

## Supported Agents & Platforms

### Agent Providers

DeskFleet supervises built-in and custom ACP-compatible agents installed on an enrolled machine:

- [x] **Codex CLI** (`codex`)
- [x] **Claude Code** (`claude-code`)
- [x] **Cursor CLI** (`cursor`)
- [x] **Grok CLI** (`grok`)
- [x] **Grok (Unified)** (`grok-unified`)
- [x] **Pi Coding Agent** (`pi`)
- [x] **Oh My Pi** (`omp`)
- [x] **CodeBuddy Code** (`codebuddy`)
- [x] **DeepSeek Harness** (`deepseek-harness`)
- [x] **Antigravity** (`antigravity`)
- [x] **Custom ACP Executables** (configurable executable path and environment variables)

### Platform Support

| Platform | Architecture | Client App | Headless Daemon | Packages & Distribution |
| --- | --- | :---: | :---: | --- |
| **macOS** | Apple Silicon (`arm64`) | ✅ Desktop | ✅ | Homebrew Cask / Formula, `.dmg`, `.tar.gz`, Nix (`nix-darwin`) |
| **macOS** | Intel (`x64`) | ✅ Desktop | ✅ | Homebrew Cask / Formula, `.dmg`, `.tar.gz`, Nix (`nix-darwin`) |
| **Windows** | `x64` | ✅ Desktop | ✅ | `.exe` installer, standalone `.tar.gz` |
| **Linux** | `x86_64`, `arm64` | ✅ Desktop | ✅ | AppImage, `.deb`, `.rpm`, `.tar.gz`, [AUR (`deskfleet-bin`)](https://aur.archlinux.org/packages/deskfleet-bin), [Nix flake](agents/docs/ci.md#nix-distribution) |
| **iOS / iPadOS** | `arm64` | ✅ Native (Capacitor + Rust viewer) | — | [App Store](https://apps.apple.com/us/app/deskfleet/id6833434060), [TestFlight](https://testflight.apple.com/join/p35j7ubC) |
| **Android** | `arm64` | ✅ Native (Capacitor + Rust viewer) | ✅ ([Termux](docs/content/guide/android.md)) | [Google Play](https://play.google.com/store/apps/details?id=ai.yetanother.deskfleet), signed `.apk` on GitHub Releases |
| **HarmonyOS NEXT** | `arm64` | ✅ Native (Capacitor + Rust viewer) | — | Build from source (`mise run ohos:build`) |
| **Web (PWA)** | Any | ✅ Installable PWA | — | Bundled in `deskfleet-server` image or independent static host |

## Installation

### Desktop App

The Electron desktop app includes an embedded machine daemon in its main process. Closing the window keeps DeskFleet in the system tray so active sessions, terminals, and scheduled tasks continue running until you quit the app.

- **macOS (Apple Silicon and Intel)** via Homebrew:
  ```sh
  brew install --cask yet-another-ai/tap/deskfleet
  ```
- **macOS with nix-darwin (Apple Silicon and Intel)**: Add the release flake as an input, apply its `overlays.default`, and include `pkgs.deskfleet` in `environment.systemPackages`. nix-darwin installs the signed app bundle under `/Applications/Nix Apps` and owns upgrades; the Electron updater stays disabled. See [Nix distribution](agents/docs/ci.md#nix-distribution) for the flake input.
- **Arch Linux**:
  ```sh
  yay -S deskfleet-bin
  ```
- **Debian / Ubuntu and Fedora / RHEL** (`.deb` for `amd64`/`arm64`, `.rpm` for `x86_64`/`aarch64`; replace `<VERSION>` and the architecture with the release you downloaded):
  ```sh
  sudo apt install ./deskfleet-<VERSION>-linux-amd64.deb
  sudo dnf install ./deskfleet-<VERSION>-linux-x86_64.rpm
  ```
  Your package manager owns upgrades. The distribution packages do not use the AppImage self-updater.
- **Linux with Nix** (`x86_64` or `aarch64` with flakes enabled; replace `<VERSION>` with the release version without `v`). The same release flake also exposes Apple Silicon and Intel macOS apps for nix-darwin:
  ```sh
  nix profile add 'https://github.com/yet-another-ai/deskfleet/releases/download/v<VERSION>/deskfleet-nix.tar.gz'
  ```
  To try it without adding it to your profile, use `nix run` with the same URL. See [Nix distribution](agents/docs/ci.md#nix-distribution) for packaging details.
- **Direct Downloads**: Download `-mac-arm64.dmg` for Apple Silicon, `-mac-x64.dmg` for Intel Macs, `.exe` for Windows, or `.AppImage` / `.deb` / `.rpm` / `.tar.gz` for Linux from [GitHub Releases](https://github.com/yet-another-ai/deskfleet/releases).

### Mobile Apps

- **iOS & iPadOS**: Install from the [App Store](https://apps.apple.com/us/app/deskfleet/id6833434060) or join [TestFlight](https://testflight.apple.com/join/p35j7ubC) for beta builds. Supports iPhone & iPad multi-window (Split View / Slide Over / Stage Manager), system Share Sheet, push notifications, and the native Rust remote desktop viewer.
- **Android**: Install from [Google Play](https://play.google.com/store/apps/details?id=ai.yetanother.deskfleet) or download the signed `deskfleet-<VERSION>-android-arm64.apk` from [GitHub Releases](https://github.com/yet-another-ai/deskfleet/releases). (Google Play and GitHub Release APKs use different signing keys; switching between them requires uninstalling first.)
- **HarmonyOS NEXT**: Build the native `.hap` package from source with `mise run ohos:build` (see [`apps/web`](apps/web/README.md) and [`agents/docs/ci.md`](agents/docs/ci.md)).

### Headless Machine Daemon

For remote workstations, VMs, and build servers without a desktop session, DeskFleet packages `@deskfleet/daemon` as a standalone Bun executable (`deskfleet-daemon`, or `deskfleet-daemon.exe` on Windows).

On **macOS** (Apple Silicon and Intel), install the daemon-only formula and manage it with Homebrew services:

```sh
brew install yet-another-ai/tap/deskfleet-daemon
brew services start yet-another-ai/tap/deskfleet-daemon
```

The formula installs only `deskfleet-daemon` from the published `deskfleet-macos-{arm64,x64}.tar.gz` archives (not `deskfleet-server`). Enroll the machine before relying on the service.

1. Download the daemon archive for your platform from [GitHub Releases](https://github.com/yet-another-ai/deskfleet/releases) (or build it from source with `mise run daemon:pack`), or use the Homebrew formula above on macOS.
2. Prepare enrollment on the headless machine for your backend and team, paste the bundle into **Add machine → Another machine** in the desktop, mobile, or web client, and import the issued credential.
3. Configure host settings or per-repository overrides (`.deskfleet/config.json`) with `deskfleet-daemon settings`; see the [CLI & Configuration Guide](docs/content/guide/cli.md), the [Daemon Guide](apps/daemon/README.md), or [Run on Android (Termux)](docs/content/guide/android.md) to host a daemon on an Android device.

## Architecture

DeskFleet is a Rust and TypeScript monorepo. The central control plane is built with **Rust** and **Actix Web** backed by **PostgreSQL** (with an optional hosted **Super Agent** coordinator service). Each machine runs a **TypeScript** daemon (inside Electron's main process or as a standalone Bun executable) backed by local **SQLite** and **Rust native libraries** via **napi-rs** for WebRTC transport, PTY terminals, screen capture, hardware video encoding, and input forwarding. The **Electron**, **Web (PWA)**, and **Capacitor mobile** clients (iOS, Android, HarmonyOS NEXT) share a **Vue** component library, while desktop and mobile native clients render remote desktops through a shared **Rust** native viewer (**GPUI** + **NSH** on desktop, native **Metal** / **Vulkan** / **OHOS** surfaces + **NSH** on mobile).

```mermaid
flowchart LR
    Client["Desktop / Web / Mobile Client\n(Vue + TypeScript)"] <-->|"HTTPS / WebSocket\nCatalog, History, Signaling"| Server["Central Server\n(Rust / Actix Web / PostgreSQL)"]
    Server <-->|"Optional"| SuperAgent["Super Agent\n(Hosted Coordinator)"]
    Server <-->|"Outbound Control Socket\nPresence, History, Signaling"| Daemon["Machine Daemon\n(TypeScript + SQLite)"]
    Client <-->|"WebRTC (P2P / TURN)\nOperations, Files, Terminal, Ports"| Daemon
    Viewer["Native Desktop Viewer\n(Rust / NSH / GPUI / Mobile)"] <-->|"WebRTC\nVideo, Audio, Input"| Daemon
    Daemon <-->|"ACP"| Agent["Agent CLI\n(Codex, Claude Code, Cursor, Grok, ...)"]
    Agent <-->|"MCP stdio"| MCP["DeskFleet MCP\n(@deskfleet/mcp)"]
    MCP <-->|"Authorized Operations"| Daemon
    Daemon <-->|"napi-rs"| Native["Native Capabilities\n(Rust WebRTC, PTY, Capture, Media)"]
```

### Repository Layout

| Path | Description |
| --- | --- |
| [`apps/desktop`](apps/desktop) | Electron desktop client hosting the local machine daemon in its main process |
| [`apps/web`](apps/web) | Installable PWA web client and Capacitor native projects (`ios/`, `android/`, `ohos/`) |
| [`apps/daemon`](apps/daemon) | Machine daemon library and standalone Bun executable |
| [`apps/server`](apps/server) | Actix Web control-plane API, authentication, signaling, and static web host |
| [`apps/super-agent`](apps/super-agent) | Optional hosted Super Agent coordinator service |
| [`apps/desktop-service`](apps/desktop-service) | Optional Windows desktop access service for remote control while locked |
| [`apps/maintenance-service`](apps/maintenance-service) | On-demand ML-DSA-65 signed updater service for Windows desktop service |
| [`packages/components`](packages/components) | Shared Vue UI components, styles, and localization catalogs (English, Simplified Chinese, Japanese) |
| [`packages/protocol`](packages/protocol) | Platform-neutral wire contracts and validators shared by the daemon, agents, and clients |
| [`packages/client`](packages/client) | Shared client stores, platform contracts, and HTTPS/WebSocket/WebRTC adapters |
| [`packages/agents`](packages/agents) | Modular ACP agent provider plugins (`core`, `codex`, `claude-code`, `cursor`, `grok`, `pi`, `omp`, `codebuddy`, `deepseek-harness`, `antigravity`) |
| [`packages/mcp`](packages/mcp) | Built-in `@deskfleet/mcp` stdio server injected into managed ACP sessions |
| [`packages/capacitor-bridge`](packages/capacitor-bridge) | Native Capacitor bridge plugins for iOS, Android, and HarmonyOS NEXT |
| [`packages/dsh-runtime`](packages/dsh-runtime) | Bundled DeepSeek Harness runtime staging and smoke checks for Desktop |
| [`crates/*`](crates) | Rust workspace crates for data models, storage, protocol contracts, WebRTC, PTY, and desktop media |
| [`proto`](proto) | Shared Protobuf schemas (desktop input protocol) |
| [`specs`](specs) | Quint formal specifications for control-plane, daemon, and client state machines |
| [`docs`](docs) | VitePress product website, interactive browser demos, and user manual |
| [`agents/docs`](agents/docs) | Engineering architecture, protocol, security, and deployment documentation |

<details>
<summary><strong>Rust Workspace Crates</strong></summary>

| Crate | Path | Responsibility |
| --- | --- | --- |
| `deskfleet-model` | [`crates/model`](crates/model) | Typed resource IDs, the machine/workspace/worktree hierarchy, directory bindings, and session associations |
| `deskfleet-store` | [`crates/store`](crates/store) | SeaORM entities and transactional local SQLite workspace/worktree catalog persistence |
| `deskfleet-control-store` | [`crates/control-store`](crates/control-store) | PostgreSQL identities, teams, machines, authorization, and central replicas |
| `deskfleet-migration` | [`crates/migration`](crates/migration) | Catalog schema migrations and optional migration CLI |
| `deskfleet-protocol` | [`crates/protocol`](crates/protocol) | Central Rust wire contracts and protocol version; generates `@deskfleet/protocol/generated/central-control` |
| `deskfleet-native` | [`crates/native`](crates/native) | Platform capabilities (WebRTC peers, PTY terminals, desktop capture/media, local app launchers) independent of Node.js |
| `deskfleet-node` | [`crates/node`](crates/node) | Thin `napi-rs` bindings exposing `deskfleet-native` and local catalog persistence as `@deskfleet/native` |
| `deskfleet-desktop-viewer` | [`crates/desktop-viewer`](crates/desktop-viewer) | Native remote desktop viewer (`GPUI` + `NSH` on desktop; native Metal/Vulkan/OHOS surfaces + `NSH` on mobile) with hardware H.264/HEVC/AV1 and PyroWave decoding |
| `deskfleet-native-ui` | [`crates/native-ui`](crates/native-ui) | Unified desktop native GPUI/NSH window host (`viewer` and `exit-prompt`) |
| `deskfleet-viewer-controls` | [`crates/viewer-controls`](crates/viewer-controls) | Shared pure-Rust NSH control surface, actions, and host effects across desktop and mobile viewers |
| `deskfleet-viewer-story-web` | [`crates/viewer-story-web`](crates/viewer-story-web) | WebAssembly NSH runtime host for previewing viewer controls in component stories |
| `deskfleet-capture` / `encoder` / `input` | [`crates/capture`](crates/capture), [`crates/encoder`](crates/encoder), [`crates/input`](crates/input) | Cross-platform screen capture, video encoding, and input injection |
| `deskfleet-nvenc` / `nvenc-sys` | [`crates/nvenc`](crates/nvenc), [`crates/nvenc-sys`](crates/nvenc-sys) | NVIDIA NVENC hardware video encoder bindings |
| `pyrowave` / `pyrowave-sys` | [`crates/pyrowave`](crates/pyrowave), [`crates/pyrowave-sys`](crates/pyrowave-sys) | Safe Rust wrapper around the PyroWave ultra-low-latency GPU wavelet video codec |
| `deskfleet-linux-desktop` / `gstreamer-media` / `wayland` / `x11` | [`crates/linux-desktop`](crates/linux-desktop) | Linux Wayland Portal/PipeWire and X11 desktop capture, media, and input backends |
| `deskfleet-windows-desktop` | [`crates/windows-desktop`](crates/windows-desktop) | Windows desktop capture, input, and signed service manifest verification backend |
| `deskfleet-server` | [`apps/server`](apps/server) | Actix Web control-plane server binary |
| `deskfleet-desktop-service` / `maintenance-service` | [`apps/desktop-service`](apps/desktop-service), [`apps/maintenance-service`](apps/maintenance-service) | Optional Windows locked-session desktop service and ML-DSA-65 signed updater |

</details>

## Development

DeskFleet uses [mise](https://mise.jdx.dev/getting-started.html) to lock tool versions (`rust`, `node`, `bun`, `pnpm`, `java`, `cmake`, `apm`, `quint`, `cargo-shear`) and orchestrate build and test tasks across Rust and TypeScript.

### 1. Prerequisites

- [mise](https://mise.jdx.dev/getting-started.html)
- Docker with Docker Compose (for local PostgreSQL, Valkey, and coturn TURN services)
- On Windows, use PowerShell 7 (`pwsh`)

### 2. Install Toolchain & Dependencies

From the repository root:

```sh
mise trust
mise install --locked
mise run install
```

### 3. Start Local Stack & Server

With Docker running, start the local infrastructure, seed a development Site Admin account, and launch the API + Web client:

```sh
mise run infra:up
mise run dev:seed
mise -E development run dev
```

- **Web client**: Open `http://localhost:5174/`
- **API health check**: `curl http://localhost:8080/healthz` (`DESKFLEET_BIND_ADDR` sets the bind address; `RUST_LOG` configures logging)
- **Seeded Site Admin credentials**: `admin@deskfleet.test` / `deskfleet-dev-password`
- **Email verification sink**: Local registration and verification emails are written to `.local/mail/`

> [!NOTE]
> Keep `mise -E development run dev` running when developing the Electron desktop app—Electron uses the local Web service for browser sign-in.

### 4. Run Clients, Daemon & Website

Run any of the following in another terminal from the repository root:

| Surface | Command | Details |
| --- | --- | --- |
| **Desktop app (Electron)** | `mise run desktop:dev` | Starts Electron with hot reload and builds the native viewer. Use the system tray menu to quit. |
| **Standalone daemon (source)** | `mise run daemon:dev` | Runs `@deskfleet/daemon` in the foreground and prints its loopback health address. |
| **Standalone daemon (Bun executable)** | `mise run daemon:pack && mise run daemon:smoke` | Packages `apps/daemon/dist/deskfleet-daemon` (`.exe` on Windows) and smoke-tests it. |
| **Mobile apps (Capacitor)** | `mise run web:dev:ios` / `web:dev:android` / `web:dev:ohos` | Starts Vite with Capacitor live reload. Use `ios:sync`, `android:sync`, or `ohos:sync` for bundled native builds (including the Rust viewer). |
| **Product website & demos** | `mise run docs:dev` | Starts VitePress at `http://127.0.0.1:5175/` with interactive browser-local demos (`en`, `zh`, `ja`). Build static output to `docs/.vitepress/dist/` with `mise run docs:build`. |

### 5. Run Checks, Specs & Restore Agent Skills

Local checks and CI share the same task graph in [`mise.toml`](mise.toml):

```sh
mise run check
mise run spec:test
```

To run individual Cargo commands without shell activation, prefix with `mise exec --` (for example, `mise exec -- cargo test --workspace --locked`).

Repository-local agent skills (`rust-skills`, `stop-that-shit`, `stss`, `i-have-adhd`, `create-pr-with-evidence-skill`, `modern-web-guidance`, `vueuse-functions`) live in `.agents/skills/` and are tracked alongside `apm.yml` and `apm.lock.yaml`. Restore them with:

```sh
mise run skills:install
```

## Documentation

| Guide | Description |
| --- | --- |
| [**User Guide**](docs/content/guide/index.md) | Getting started, enrolling machines, configuring ACP agents, and team collaboration |
| [**CLI & Configuration**](docs/content/guide/cli.md) | `deskfleet-daemon settings` CLI, host `config.json`, and `.deskfleet/config.json` project overrides |
| [**Android (Termux) Daemon**](docs/content/guide/android.md) | Running `deskfleet-daemon` and screen streaming on an Android device via Termux |
| [**Architecture**](agents/docs/architecture.md) | Component boundaries, data ownership, protocols, multi-instance routing, and WebRTC |
| [**Development Environment**](agents/docs/environment.md) | Local Docker Compose stack, test databases, relay smoke tests, and focused tasks |
| [**Self-Hosted Backend**](agents/docs/self-hosted.md) | Production deployment for the Actix Web API, PostgreSQL, OAuth/SMTP, reverse proxy, and TURN |
| [**Server Configuration**](apps/server/README.md) | Environment variables, authentication origins, mobile push, and container image settings |
| [**Super Agent**](apps/super-agent/README.md) | Optional hosted Super Agent coordinator container, local setup, and Team API |
| [**Daemon Guide**](apps/daemon/README.md) | Headless machine enrollment, CLI options, single-turn execution, and local storage |
| [**Desktop Guide**](apps/desktop/README.md) | Electron process layout, build-time variables, native viewer, privacy screen, and packaging |
| [**Web & Mobile Client Guide**](apps/web/README.md) | PWA installation, Capacitor iOS/Android/OHOS builds, push notifications, and static hosting |
| [**MCP Server**](packages/mcp/README.md) | Built-in `@deskfleet/mcp` stdio server, remote file/port tools, and custom MCP servers |
| [**Native Bindings**](crates/node/README.md) | `@deskfleet/native` (`napi-rs`) WebRTC, PTY, and desktop capture APIs |
| [**CI & Packaging**](agents/docs/ci.md) | GitHub Actions workflows, Nix flake distribution, mobile signing, and release artifacts |
| [**Agent Guide**](AGENTS.md) | Repository conventions and engineering workflow for contributors and coding agents |

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for development workflow guidelines and instructions on signing the [Contributor License Agreement](CLA.md).

## Contributors

<a href="https://github.com/yet-another-ai/deskfleet/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=yet-another-ai/deskfleet" />
</a>

## License

The DeskFleet client, daemon, and server are licensed under the [Apache-2.0 License](LICENSE). Vendored agent skills in `.agents/skills/` retain their upstream licenses.

Desktop previews use [jpeg-encoder](https://crates.io/crates/jpeg-encoder). This software is based in part on the work of the Independent JPEG Group.

## Star History

<a href="https://www.star-history.com/#yet-another-ai/deskfleet&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=yet-another-ai/deskfleet&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=yet-another-ai/deskfleet&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=yet-another-ai/deskfleet&type=date&legend=top-left" />
  </picture>
</a>
