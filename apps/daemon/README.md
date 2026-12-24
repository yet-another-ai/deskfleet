# DeskFleet daemon

`@deskfleet/daemon` is a TypeScript library, hosted inside Electron's main process
or packaged as a standalone Bun executable for headless machines. It owns local
Workspace configuration, ACP providers, Session execution, terminals, native
WebRTC, and the authoritative SQLite journal. The central backend authorizes
management operations and stores queryable catalog/history replicas. The daemon's
[file service](../../agents/docs/files.md) serves authorized file transfers and
Agent Markdown resources over an independent files WebRTC peer.

## Source layout

`src/` groups modules by the feature that owns them. Entry points stay at the
top: `index.ts` is the library entry, `daemon.ts` starts one host, `main.ts`
and `standalone.ts` run the CLI, and `native-contracts.ts` checks the
restated native records in `@deskfleet/protocol`.

| Directory | Owns |
| --- | --- |
| `machine/` | Registration runtimes, machine operations, the Workspace catalog, and host settings |
| `control/` | Local control IPC: server, socket framing, discovery, and client |
| `central/` | Central backend enrollment, credentials, and catalog/history sync |
| `peers/` | Authorized WebRTC peers, admission, and multiplexed channels |
| `agent/` | Agent Sessions: request routing (`sessions.ts`), provisioning, conversation, archive and deletion transitions, runtime, journal store, configuration discovery, quotas, and the Agent channel |
| `acp/` | ACP agent processes: connections, adapter host, plugin registry, and ACP terminals |
| `providers/` | Provider settings, setup, updates, environments, and provider MCP discovery |
| `worktrees/` | Session-owned worktrees, branch naming, and archive cleanup |
| `git/` | Git execution, inspection, watchers, preparation, and GitHub branches |
| `terminals/` | Terminal sessions, history, shell integration, images, and their channel |
| `files/` | File service, uploads, directory listing, and the files channel |
| `mcp/` | Daemon MCP dispatch, configured MCP servers, and remote MCP calls |
| `schedules/` | Scheduled tasks |
| `desktop/` | Desktop capabilities, permissions, and input |

Tests sit next to the module they cover; shared ACP and MCP fixtures live in
`src/fixtures/`. Wire contracts belong in `@deskfleet/protocol`, not here.

## Development and enrollment

From the repository root:

```sh
mise run daemon:dev
```

This builds the addon and starts a loopback health listener. A ready event prints
its address; `GET /healthz` reports the loaded native version and platform.
`--port 8081` selects a port, and `--info` prints native/runtime information and
exits. Configure PostgreSQL and owned account authentication through the [server guide](../server/README.md).
Both Electron and Web require login and Team selection before resource creation.

Electron can enroll the daemon it hosts into multiple Teams. For a headless
machine, start its daemon and prepare enrollment for the target backend and Team:

```sh
mise exec -- node apps/daemon/src/main.ts prepare-enrollment --server-url https://backend.example --team-id 123
```

In either client, choose Add machine → Another machine and paste that output.
The preparation contains a private `identityToken` for the physical host and the
Team catalog's `originId` and local `machineId`. Keep this bundle private. The
client registers that Team association and displays its execution credential
once. Save the returned JSON privately or paste it on stdin:

```sh
mise exec -- node apps/daemon/src/main.ts enroll --server-url https://backend.example < machine-credentials.json
```

The returned JSON contains `machineId` (the shared central machine ID), `teamId`,
`originId`, and the Team's `token`. Enrollment verifies the credential and its
catalog identity with the backend before persisting it. These credentials never
appear in process arguments. HTTPS is required except for loopback development.

`deskfleet-daemon status` lists all Team registrations without secrets. Preparing
the same backend and Team again reuses its catalog and identity, including when a
registration is revoked. Administrator removal revokes only that Team's access;
accepted Agent and terminal execution continues. Preparing and importing a fresh
credential reconnects the same Team's retained Workspaces and Sessions. Adding a
different Team creates a separate catalog and runs it alongside existing Teams.
An active credential cannot be replaced by another token through enrollment.

### Settings CLI

Use `settings list [key-or-section]` to inspect setting keys, scope, type, default value, description,
and write/override permissions without loading any values. Entries marked `catalogOnly` belong to
another settings surface. The catalog documents capabilities and does not grant permissions.

```sh
deskfleet-daemon settings list worktrees.cleanup
deskfleet-daemon settings list agentProviders
deskfleet-daemon settings get terminal.defaultShell --global
deskfleet-daemon settings set worktrees.cleanup.inactiveDays 14 --global
deskfleet-daemon settings reset worktrees.cleanup.inactiveDays --global
```

Host settings are stored in `<daemon directory>/config.json` (default `~/.deskfleet/config.json`, or
overridden via `DESKFLEET_DAEMON_DIRECTORY`). Existing legacy split files (`remote-agent-settings.json`,
`worktree-preferences.json`, `worktree-settings.json`, `terminal-settings.json`) are read transparently
as a fallback and safely merged into `config.json` on the next write without deleting the original files.
The host owns `remoteAgents`, `worktrees`, and `terminal`. Host settings reject `--team-id` / `--machine-id`.
Use `settings --help` for supported host keys.

Project-level overrides live in `<repo>/.deskfleet/config.json` and are read automatically by both the
CLI and daemon worktree runtime (branch naming and worktree cleanup). Without `--global`, `settings get`
returns effective settings (host + enclosing project overrides), while `settings set` and `settings reset`
edit `<repo>/.deskfleet/config.json`. Use `--global` (`-g`) to read or modify host-wide settings directly.
Only keys explicitly marked `projectOverride: true` (such as `worktrees.branchNaming`, worktree cleanup
schedules, and `worktrees.cleanup.removableArtifacts`) are accepted in a project config; host security and
privilege boundaries (`remoteAgents.*`, `worktrees.root`, `terminal.defaultShell`,
`worktrees.cleanup.keepLocalChanges`, and all registration credentials) are strictly rejected to prevent
privilege escalation. When an archived generated worktree is kept because of local changes, only explicitly
configured `removableArtifacts` paths are deleted (never `.gitignore` entries, symlinks, uncommitted tracked
changes, or Directory Session files).

```sh
deskfleet-daemon settings get worktrees
deskfleet-daemon settings set worktrees.branchNaming session
deskfleet-daemon settings set worktrees.cleanup.removableArtifacts target,node_modules
deskfleet-daemon settings reset worktrees.branchNaming
```

For `agentProviders` and `mcpServers`, sign in first with `deskfleet-daemon login --server-url <https://backend>`:

```sh
deskfleet-daemon login --server-url https://backend.example
deskfleet-daemon settings get agentProviders --team-id "$TEAM" --machine-id "$MACHINE"
deskfleet-daemon settings create agentProviders --team-id "$TEAM" --machine-id "$MACHINE" < provider.json
deskfleet-daemon settings set agentProviders "$ID" --team-id "$TEAM" --machine-id "$MACHINE" < changes.json
deskfleet-daemon settings remove mcpServers "$ID" --team-id "$TEAM" --machine-id "$MACHINE"
deskfleet-daemon logout
```

`login` opens your browser for the PKCE flow through a loopback callback (`127.0.0.1`)
and saves the CLI session atomically to `<daemon directory>/cli-auth.json` (mode `0600`,
respecting `DESKFLEET_DAEMON_DIRECTORY`, separate from `config.json`). In headless or
remote terminals, `login` prints the authorization URL and accepts the pasted callback URL
or `loginCode`. `logout` revokes the session on the backend when reachable and removes
`cli-auth.json`. For CI or scripts, `DESKFLEET_SERVER_URL` and `DESKFLEET_API_TOKEN`
remain supported as optional environment overrides. Both `--team-id` and `--machine-id`
are required. The server checks management access for the specified team and machine.
Neither a daemon discovery token nor an enrollment token grants this access.

`get` lists ID/name summaries. Writes accept a complete JSON object on stdin
(up to 1 MiB). For example, create with `{"name":"Coding","template":"codex","env":{}}`.
For provider updates, omit the fixed template and include all settings to keep,
including environment variables. An empty `env` clears them. For MCP create
and update, use the [McpServerInput](../../packages/protocol/src/mcp-servers.ts)
shape. Summary output cannot be reused as a complete update.

The daemon publishes a private Unix socket or Windows named pipe through
`<daemon directory>/daemon.json`.
Only one live daemon can own it. The discovery token permits host setup,
enrollment, capabilities, and shutdown; it does not grant resource access.
Production resource operations go through the backend's authenticated APIs.
Local control is available only to explicit in-process test fixtures.

## Storage and process ownership

Standalone daemons default to `~/.deskfleet`; `DESKFLEET_DAEMON_DIRECTORY` selects
another directory. Electron passes `<userData>/daemon` to the hosted library and
uses it for local discovery and data, following the app's existing profile
selection and `--user-data-dir` override. Electron ignores
`DESKFLEET_DAEMON_DIRECTORY` and does not import existing headless data. It can
reuse a standalone daemon only when that daemon is explicitly configured to use
the same `<userData>/daemon` directory.

On macOS, Linux, and Windows default Electron profiles, the desktop host places
Session attachments and default Session worktrees under
`$XDG_DATA_HOME/deskfleet/daemon` (or `~/.local/share/deskfleet/daemon`) on
macOS and Linux, and `%LOCALAPPDATA%\deskfleet\daemon` on Windows. Profiles
started with `--user-data-dir` keep all files inside `<userData>/daemon`.

The first production Team catalog uses `<daemon directory>/machine/`; additional
Teams use `machines/<uuid>/`. The host's `machine-registrations.json` maps backend
and Team to each directory. `machine-identity.json` stores the host's private
`identityToken`, which binds all registrations to the same central Machine.
Older active registrations are adopted at their existing paths and retain their
Machine ID, catalog origin, and history. Every Team directory contains:

- `central.json`: private machine registration and credential.
- `catalog.db`: SQLite Workspace/Session ownership, conversation, and audit.
- `agent-providers.json`: machine-local provider launch settings and environment.
- `mcp-servers.json`: additional MCP servers and their private environment/header settings.
- `scheduled-tasks.json`: task configuration, delegated user identity, and recent run records.
- `session-worktrees/`: ownership manifests and default generated Session checkouts on headless daemons and custom Electron profiles.
- `terminals/`: terminal metadata and full output transcripts.

Earlier unauthenticated development data outside this namespace is not imported.
Directories stay in place because Git worktrees and saved working directories
contain absolute paths. Local integer IDs remain decimal strings; API resources
are qualified by Team and central Machine, and each Team catalog has its own
origin. Equal Session IDs in different Team catalogs stay distinct. This isolates
API resources and history; Agents and shells still use the same OS user, files,
and installed CLI credentials.

Scheduled Tasks run in the daemon and remain active while the Desktop app is in
the tray. The built-in `@deskfleet/mcp` stdio server is injected into every
managed ACP Session; Settings → MCP Servers configures additional servers
separately. See [Scheduled Tasks and MCP](../../agents/docs/scheduled-tasks.md)
for timing, execution history, recovery, and delegated authorization.

Desktop Settings → Preferences → This computer includes **Worktree root directory**
for placing new Session checkouts on another disk. The preference is stored in
`<daemon directory>/worktree-settings.json` as `{ "root": "/absolute/path" }`;
headless installations can write the same file. Use `{ "root": null }` or remove
the file to restore the default. The chosen directory must exist when creating a
Session; an unavailable root fails creation instead of using the default disk.
Desktop Settings creates the selected directory when saving it.

The running daemon reads this setting for each new worktree Session, including
when Electron reuses a standalone daemon. Custom checkouts live under
`<root>/<catalog origin>/<session ID>/`, keeping different machine registrations
separate. Changing or resetting the root does not move existing checkouts or
affect Sessions using Workspace directories directly. Ownership manifests stay
in the machine directory and record each custom checkout location so rollback
and internal destruction keep working after a settings change or restart.

Each Team registration connects outbound to its own central control WebSocket. Workspace,
Provider, Session archive/restore, directory browsing, and terminal lifecycle
requests carry a server-verified actor. Peer authorization has an independent
lifetime: a working peer survives signaling loss until closure, revocation, or
its 24-hour deadline. Closing a viewer does not stop Agents or PTYs. History
synchronization replays durable events and command receipts after reconnect;
terminal bytes and desktop media are not synchronized centrally.

On macOS standalone creation requests Full Disk Access, screen/system-audio access, and
Accessibility without blocking other operations. Full Disk Access is checked
in the hosting process; when missing, the daemon opens System Settings → Privacy
& Security → Full Disk Access and reports instructions to stderr. Enable the
hosting app or executable there and restart it. Apple requires this manual step;
the daemon cannot grant itself permission. The check infers access by opening a
protected TCC database without reading its contents; unexpected probe failures
remain errors. Other platforms require no upfront Full Disk Access request.
Denial does not stop the daemon; protected file operations retain OS enforcement.
Capture initializes on demand; see [media permissions](../../agents/docs/media.md).
Data-only Agent and terminal
peers do not require capture permission.

On macOS, Electron passes `permissionMode: "guided"` when creating the daemon. This checks
all three permissions without showing OS dialogs. Its welcome page invokes the
authenticated local `permissionRequest` operation for one permission at a time;
`permissionsRefresh` rechecks status after the user returns from System Settings.
Pending requests do not block IPC or shutdown, and repeated requests for a
pending permission share that request. The native checks and dialogs always run
in the daemon's hosting process, including when Electron reuses a standalone
daemon. These operations grant no Team or machine-resource authority.

On Linux Wayland, startup requests screen and keyboard/pointer access together,
including when hosted by Electron. The logged-in user approves the portal dialog
once; the daemon keeps that session alive across viewer disconnects and saves an
opaque restoration token in `<daemon directory>/wayland-restore-token` with mode
`0600`. Subsequent starts use the token while the compositor retains the grant.
Shutdown cancels pending consent and releases the session. This backend
supports logged-in, unlocked GNOME/KDE desktops, with PipeWire capture, EIS input,
and hardware AV1, H.265, or H.264 through optional GStreamer VA-API/NVENC plugins.
The optional GStreamer `x264enc` plugin provides an H.264 software fallback.
The viewer negotiates AV1 → H.265 → H.264 from the host's runtime capabilities
and its own decoder support. It does not provide remote login or unlock.

On Linux X11, the daemon connects to the user's existing X server using `DISPLAY`
and Xauthority credentials over a local Unix socket. TCP/SSH-forwarded displays
are unsupported. Discovery has a two-second deadline, so an unresponsive X
server does not indefinitely block capability queries. RandR supplies display bounds, GetImage captures
pixels with optional XFixes cursor compositing, and XTEST/XKB provide mouse and
physical-key input. Successful access checks report `not-required`; the welcome
page skips Portal permission steps. X11 uses the same optional GStreamer encoders
as Wayland, but capture needs no PipeWire or Portal runtime. Display
changes invalidate active sources so viewers refresh and reconnect. Run the
daemon in the logged-in user's session; this does not create a remote login or
unlock service. Headless Agent and terminal use remains independent of these
optional desktop backends.

Native access, capture, and input share one Linux backend selected at process
startup. A Wayland environment takes precedence over `DISPLAY`, and failed
Wayland access never falls back to Xwayland. See
[Linux runtime requirements](../../agents/docs/media.md#linux-desktop-selection).

The library exports `startDaemon()`, `close()`, and a `closed` promise. Importing
it does not launch the CLI. Electron hosts the daemon in its main process and
closes windows to the tray; quitting the application stops its daemon. Standalone
Standalone installations run independently. SIGINT/SIGTERM close listeners, providers,
peers, and PTYs, preserve history, and release discovery after cleanup.

Local IPC clients treat an end-of-stream as a disconnect even when outgoing
writes are still pending, and reject unanswered requests. A shutdown response
acknowledges the request; discovery remains owned until cleanup completes.

## Workspace and Session management

Backend machine RPC authorizes `catalogList`, `directoryList`,
`workspaceCreate`, `workspaceUpdate`, and `workspaceDelete`. Workspace creation
requires ordered, unique, absolute directory paths. The first is the default;
there are no aliases or independently managed Worktrees. A Workspace's main
Worktree uses its actual directories. Session creation chooses either generated
Git worktrees or the original directories. Directory browsing always runs on the
target daemon, using that machine's path rules.

Archive removes Session-owned generated checkouts, including uncommitted changes
and untracked files, while retaining Worktree records and committed HEADs for
restore. Directory Sessions leave source files intact. Archived Sessions still
own their Workspace and block its deletion.
Workspace deletion leaves the configured source directories intact.
See [Agent Sessions](../../agents/docs/agent-sessions.md) and
[terminals](../../agents/docs/terminals.md) for persistence and lifecycle details.

## Agents through ACP

The daemon connects installed CLIs to ACP through the
[Codex ACP adapter](https://github.com/agentclientprotocol/codex-acp),
[Claude Agent ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp),
and [Pi ACP adapter](https://github.com/svkozak/pi-acp). These are pinned pnpm
dependencies and ship inside the headless executable. Install and authenticate the
CLI before sending prompts; the daemon uses that CLI's credentials.

The desktop **New session** flow creates a persistent Session and its isolated
Git Worktree. Its conversation, queued inputs, runs, approval decisions, and
command audit are stored in the same SQLite catalog. Closing a client leaves
execution running; reopening replays the journal over the `deskfleet-acp`
DataChannel. The composer can queue a message or steer the current turn, and a
pending candidate can also be selected for steering. Stop retains the backlog;
the next message, or an explicit `session/resume`, reuses the saved provider
conversation. Archive stops the provider and Session-owned terminals, then removes
generated checkouts while preserving conversation history, audit, queued inputs,
and terminal transcripts. Restore recreates checkouts at their saved paths and
committed HEADs and returns the same Session to active use without starting
processes. Uncommitted and untracked files removed by archive are not restored.
The archived Sessions page exposes deletion with hold confirmation; authenticated
APIs invoke the same cleanup of local records, owned resources, and retained refs.

The backend authenticates and binds SDP to a user, login session, Team, target
machine, and 24-hour peer grant. Conversation operations use the DataChannel
extensions documented in [Agent Sessions](../../agents/docs/agent-sessions.md).
The daemon records the verified actor supplied by the grant.

Run `mise run desktop:smoke-agent` to verify the production Electron flow with
real WebRTC, SQLite, and Git worktrees using a scripted provider and no paid
inference. The one-shot CLI below remains useful independently of persistent
desktop Sessions.

After `mise run install`, check ACP initialization or run one prompt from source:

```sh
mise exec -- node apps/daemon/src/main.ts agent codex --check
mise exec -- node apps/daemon/src/main.ts agent codex --cwd /path/to/repository --prompt 'Explain this repository'
mise exec -- node apps/daemon/src/main.ts agent claude-code --check
mise exec -- node apps/daemon/src/main.ts agent cursor --check
mise exec -- node apps/daemon/src/main.ts agent grok --check
mise exec -- node apps/daemon/src/main.ts agent pi --check
mise exec -- node apps/daemon/src/main.ts agent omp --check
mise exec -- node apps/daemon/src/main.ts agent codebuddy --check
mise exec -- node apps/daemon/src/main.ts agent deepseek-harness --check
mise exec -- node apps/daemon/src/main.ts agent antigravity --check
```

`--check` initializes ACP and exits without creating a session or sending a
prompt. A prompt invocation creates one ACP session, prints newline-delimited
JSON events for initialization, session creation, updates, and the stop reason,
then closes the connection. On Unix, SIGINT cancels the active prompt.

Agent configuration uses these common options:

| Option | Meaning |
| --- | --- |
| `--name <label>` | User-facing label, defaulting to `Codex`, `Claude Code`, `Cursor`, `Grok`, `Pi Coding Agent`, `Oh My Pi`, `CodeBuddy Code`, `DeepSeek Harness`, or `Antigravity`, separate from the provider ID |
| `--binary-path <executable>` | Provider executable; omitted or empty discovers an installed DeepSeek Harness CLI, or uses `codex`, `claude`, `agent`, `grok`, `pi`, `omp`, `codebuddy`, or `agy` on PATH |
| `--env KEY=value` | Add or override an environment variable; repeat for multiple keys |

The selected binary path takes precedence over `CODEX_PATH` or
`CLAUDE_CODE_EXECUTABLE` in the environment, so the Claude adapter never falls
back to the SDK's optional bundled binary. Cursor is not an adapter: the daemon
runs `` `<binary> acp` `` and then `authenticate` with `cursor_login` when that method
is advertised. `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` are ordinary environment
overrides; root CLI flags, if required, belong before the `acp` argument and are
not added by DeskFleet. Cursor continues a saved conversation with `session/load`.
Grok is also native ACP: the daemon runs `` `<binary> agent stdio` ``. It then
calls `authenticate` with `xai.api_key` when `XAI_API_KEY` is set and advertised,
and otherwise with `cached_token`. `grok login` caches that token. Interactive
methods are left unused, and `--always-approve` is not added, so permission
requests reach the client. When the caller accepts questions, `cursor/ask_question`,
`x.ai/ask_user_question`, and `_x.ai/ask_user_question` are answered through that
form. `cursor/create_plan` uses the same form path as a plan-approval card
(Accept / Reject / Cancel → nested Cursor outcomes). Cursor's notification
methods stay unrecognized.
Pi uses the bundled `pi-acp` bridge to run `` `<binary> --mode rpc` ``; the
selected path overrides `PI_ACP_PI_COMMAND`. It supports saved-session loading
and model/thinking configuration. Pi executes tools locally, and the bridge does
not expose additional Workspace directories. The bridge registers injected stdio
and Streamable HTTP MCP servers when creating or loading a session, using Pi's
built-in MCP support from 0.99.0 onward. Legacy SSE is unsupported.
Settings installs Pi with the official `pi.dev` installer. For login, start `pi`,
enter `/login`, then `/quit` when setup is complete. Executable discovery leaves
its credential status unknown; **Test Connection** opens a session using existing
credentials.
Oh My Pi uses native ACP: the daemon runs `` `<binary> acp` `` with `omp` as
the default executable and uses existing provider keys or OAuth credentials.
It supports model, thinking, and mode configuration, saved-session resumption
and forking, and client-provided MCP servers. Settings installs the standalone
binary through the official `omp.sh` installer. **Log in** opens
`omp --allow-home`; enter `/login`, complete authentication, then `/quit`.
Discovery leaves credential status unknown; **Test Connection** opens a session
without sending a prompt.
CodeBuddy Code uses native ACP as `codebuddy --acp`, starting in the selected
workspace. Settings installs the official standalone CLI without requiring
Node.js/npm. **Log in** opens its interactive interface; follow its startup
prompts or enter `/login`, then `/exit`. Existing CLI credentials or
`CODEBUDDY_API_KEY` authenticate sessions. In Settings, turn **Use China edition**
on for China or off for international accounts; it sets
`CODEBUDDY_INTERNET_ENVIRONMENT` to `internal` or `public` for all setup and
session operations. The one-shot CLI can set the same variable through `--env`.
Detection leaves credential status unknown, and **Test Connection** checks
session creation without invoking interactive ACP authentication.
DeepSeek Harness speaks ACP over stdio through `dsh --profile acp`.
On standalone machines, install the
[official DeepSeek Harness desktop application](https://www.deepseek.com/en/download/)
on macOS or Windows, or install the CLI on Linux with Node.js 24.9+ and
`npm install -g @deepseek-ai/dsh@0.2.2-rc.5`. Install it on the machine running the
daemon. The official application's launcher works while its window is closed.
On macOS, the standard launcher is
`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`.
On Windows, it is `resources\runtime\cli\bin\dsh.cmd` under the
application's installation directory. Set an explicit executable path in
**Advanced** for a custom installation or a CLI outside the daemon's PATH.
An automatically discovered CLI uses a registration-local Harness home unless
the provider sets `DSH_HOME`. The installed application's default home is
separate. Configure `DEEPSEEK_API_KEY` in **Advanced**, or set up an account and
select the account model in that CLI's ACP profile.

DeskFleet Desktop bundles Harness on its Electron Node host. Its **Log in** action opens a terminal
with a browser authorization URL. On a remote machine, paste the browser's full
loopback callback URL into that terminal if the browser cannot reach it directly.
The official Harness account services own the PKCE exchange and credential save.
Login, detection, and sessions share a registration-local credential file without
moving existing Harness profiles or session history. An explicit provider
`DSH_HOME` selects that home's credential store. Saved accounts use `deepseek-account`;
a configured `DEEPSEEK_API_KEY` takes precedence and keeps `deepseek-official`
(with optional `DEEPSEEK_BASE_URL`). Discovery checks credential availability,
not remote validity. Discovery and login read provider environment overrides,
inherited variables, the Harness-home `.env`, and saved credentials. Project
`.env` files are loaded when launching ACP in the session's primary
worktree directory, which is supplied before ACP initialization. Connection tests
use an empty temporary directory.
The ACP server does not advertise interactive authenticate methods.
An explicit external executable uses its own credential configuration.
`packages/dsh-runtime` owns DeskFleet Desktop's bundled runtime and smoke checks.

Antigravity uses native ACP: the daemon runs `` `<binary> acp` `` with `agy` as
the default executable. Settings installs the CLI through the official installer
and runs `agy acp --login` for interactive sign-in. For standalone CLI use, run
`agy login` on the same machine first. Discovery runs `agy login --status`,
usage reads run `agy usage --json`, and **Test Connection** opens a session with
existing credentials. The default profile configuration file is
`~/.gemini/antigravity-cli/settings.json`, and `GEMINI_HOME` overrides the
profile root. See
[provider configuration](../../agents/docs/agent-sessions.md#provider-configuration)
for installation paths, credential details, and supported platforms.

`--cwd` sets an unmanaged ACP session's working directory and defaults to the
current directory. This one-shot development helper does not create a team
Session. Use the authenticated Web or Electron client for persistent Sessions;
the former `--workspace-id` local development path is unavailable in the CLI.

The CLI cancels permission requests and emits `permission_cancelled` events.
It has no approval UI; prompts requiring approval cannot proceed through it.

The pinned adapter uses
[`patches/@agentclientprotocol__codex-acp@2.3.0.patch`](../../patches/@agentclientprotocol__codex-acp@2.3.0.patch).
It makes steering return `promptRequired` when the target turn ends, allowing the
daemon to start and track the next prompt. It also clears the app-server shutdown
timers after the child exits, so configuration discovery does not wait through an
unused two-second grace period. The termination deadlines still apply to a child
that has not exited. See the
[steering contract](../../agents/docs/agent-sessions.md#codex-steering-boundary)
for capability negotiation and delivery semantics. Remove each patch hunk when
the pinned adapter provides its corresponding behavior upstream.

The Pi adapter is pinned to `0.0.34` with
[`patches/pi-acp@0.0.34.patch`](../../patches/pi-acp@0.0.34.patch). The patch reuses
its static `spawnSync` import instead of top-level await and imports its package
metadata statically to preserve its identity in bundles. It also retains the
agent handler directly so closing the adapter
terminates its Pi subprocesses; the upstream shutdown code accesses a handler
that the ACP SDK does not expose. The patch hands the session's MCP configuration
to a Pi extension through a private temporary directory and removes it when the
Pi subprocess or adapter exits.

Source and standalone launches route adapter subprocesses through `--codex-acp`,
`--claude-agent-acp`, or `--pi-acp` on their own entry point.
`--claude-agent-acp` starts the adapter's exported stdio server directly.
The Electron daemon configures its bundled main entry as the
adapter host and starts it with `ELECTRON_RUN_AS_NODE=1`, including from ASAR.
That entry routes to the bundled adapter before loading Electron UI or daemon
lifecycle code. Adapter processes use the same installed binary selection and
can terminate naturally when their ACP input closes.

The packaged executable accepts the same arguments:

```sh
./apps/daemon/dist/deskfleet-daemon agent codex --check
```

## Standalone executable

```sh
mise run build
mise run daemon:smoke
```

The build embeds JavaScript and the native addon in
`apps/daemon/dist/deskfleet-daemon` (`deskfleet-daemon.exe` on Windows). This file
runs without a system Node installation or adjacent addon.

```sh
./apps/daemon/dist/deskfleet-daemon --info
./apps/daemon/dist/deskfleet-daemon --port 8081
```

Use `mise run daemon:pack` to build just the standalone daemon.

Packaging uses the mise-selected Bun to compile the headless entry point and
embed the native addon. macOS builds receive an ad-hoc signature.

The native addon is extracted into a private temporary directory before loading.
Unix removes it after loading. Windows attempts removal on exit, but mapped DLLs
may remain until the temporary directory is cleaned.

Supported platforms are Linux x64/arm64, macOS arm64/x64, and Windows x64.
On Apple Silicon, use the following commands to cross-compile the Intel server
and daemon and smoke-test the daemon with Rosetta installed:

```sh
mise run build:macos-x64
mise run daemon:smoke macos-x64
```

The Intel daemon is written to `apps/daemon/dist/macos-x64/deskfleet-daemon`.
See the [CI guide](../../agents/docs/ci.md) for build artifacts and smoke tests.
