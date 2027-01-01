# Agent Session persistence and ACP transport

The daemon owns persistent Agent Sessions, their provider processes, and their
conversation journal. Clients share one ACP facade over remote DataChannels or
the direct local message channel used by Electron for its registered local machine.
This document owns the collaboration, persistence, and transport
contract; [architecture](architecture.md) owns the resource hierarchy.

The [Super Agent delegation contract](super-agent-delegation.md) describe
proposed collaboration between Team coordinators and worker Sessions.

The target [identity and billing requirements](identity-billing.md) add Team
capacity admission and per-Session turn limits. These are planned capabilities;
the current journal and execution behavior below are not proof of enforcement.

## Ownership and collaboration

All authorized clients can operate on a Session simultaneously, without a control
lease. The daemon orders state
changes, input delivery, and permission decisions within the owning Team
registration. One physical daemon can host several Team registrations under the
same public Machine ID on one backend. Each registration has a separate catalog origin,
conversation journal, provider settings, Session service, and terminal registry;
equal local Session IDs in different Teams refer to different resources.
Switching the selected Team changes the client scope without stopping another
Team's Sessions. Client connections, provider processes, and durable Sessions
have separate lifetimes: closing every viewer leaves the Agent running and its approvals pending.

```mermaid
flowchart LR
    A[Client A] <-->|ACP messages| D[Daemon Session service]
    B[Client B] <-->|ACP messages| D
    D <-->|One ACP connection per running Session| P[Agent / ACP adapter]
    D --> S[SQLite catalog and Session journal]
    S -.->|Future history synchronization| C[Central server]
```

A managed Session ordinarily belongs to one Workspace and records an immutable
`context`. A Session can also be machine-scoped with no Workspace: creation then
uses directory context in the machine user's home directory. A `worktree`
Session owns generated checkouts; a `directory` Session uses the Workspace's own
directories in place, or the home directory when no Workspace is selected. Its
captured ordered directories are the execution context; the first supplies `cwd`.

Agents that advertise `sessionCapabilities.additionalDirectories` receive the
remaining paths when a Session starts, resumes, or forks. Agents without that
capability still run in the default directory; the daemon omits the additional
paths and records the capability in the Session. For Sessions with multiple
directories, the conversation shows a non-blocking warning that the remaining
directories were not added automatically. Sending messages remains available.
Later Workspace edits do not retarget existing Sessions. Session creation also
retains a failed provisioning record when Git setup fails or a directory is
missing. Stopping a provider preserves the Session and its files. The deletion
path removes a worktree Session's disposable checkouts, retained Git refs,
ownership manifest, and `<machine directory>/session-attachments/<sessionId>/`
before deleting the catalog resource. A directory Session's workspace or home
files are never removed. The new-session composer offers both contexts when a
Workspace is selected and remembers the last choice on that device.

### Git automation policy

Daemon Git preparation, inspection, watchers, file-reference discovery, branch
discovery, and generated-checkout lifecycle share the daemon's `git/execution.ts`
and `git/client.ts`. Repository discovery, local/worktree config policy validation,
index tracking/submodule reads, and `.gitignore` matching run in-process through
pure-Rust `gix-*` sub-crates in `@deskfleet/native` without spawning preflight
or `check-ignore` subprocesses. Status, diffs, refs, network operations, and
worktree mutations remain on system Git so DeskFleet preserves single-engine
parity across `reftable`, SHA-256, combined conflict diffs (`--cc`), and
worktree writes. Inherited `GIT_*` overrides are removed. Every invocation
disables repository hooks and fsmonitor; diffs disable external commands and
text conversion, and checkouts disable all discovered filter drivers. Only HTTPS,
SSH, and local-file transports are allowed. Private remotes use trusted host
system/global credentials and SSH configuration, never repository-selected
credential or SSH helpers. Fetch does not recurse into submodules, whose remote
targets have not been inspected. Policy preflight and the final command share
the caller's timeout budget. Local `~` and `~user` remote paths use Git's path
interpolation rules before inspecting their metadata.

For directory preparation, Git identifies untracked files that block the
checkout. After explicit confirmation, the daemon rechecks each listed file
and unlinks that entry only. Even a literal `git clean` pathspec can recurse
if another Session replaces a file with a directory. The daemon never follows
a symlink to delete its target. Reset, switch, and fast-forward still use Git.

Repository-local and enabled worktree config allow unrelated tool metadata,
unknown keys, filter drivers (including Git LFS), `core.fsmonitor`, and
`core.hooksPath`. Settings already overridden for automatic commands do not
reject the repository or prevent watching its changes. Filter overrides cover
initialized submodules as well as the root checkout. Dynamic filter overrides use
a temporary config file included at command scope, preserving names containing
`=` and empty values without requiring Git's newer environment-pair interface.
The file remains available to all child commands and is removed when the
operation completes or fails.
Names requiring an override must be valid UTF-8 without NUL or newline bytes so the
JavaScript boundary preserves the exact driver name; metadata-only
filter sections do not need overrides. The wrapper rejects other
known executable helpers, includes, and transport settings that could override
its policy; automatic Git maintenance is disabled. This targeted list must be
reviewed when Git operations or supported Git configuration features change.
Git still reads permitted settings, so unknown future Git settings are not
guaranteed to be harmless.
Initialized submodules and local fetch targets are checked too. `core.worktree`
is accepted only when its target points back to the same Git directory and, for checkout operations,
matches the checkout discovered independently from its `.git` metadata. Common
or worktree-local configuration cannot redirect an operation to another directory.
Unsupported local policy must be removed or
configured by the host owner at the trusted global/system scope; DeskFleet does
not rewrite source configuration. Repositories relying on checkout filters (for
example Git LFS materialization) need those steps run explicitly outside this
automation. Rejection during archive/delete preserves ownership manifests for
retry instead of falling back to deleting source files.

This is an application Git policy, not an OS sandbox. Repository content remains
untrusted display data, and an Agent started in it retains the daemon OS user's
intentional execution authority. A same-user process can change Git metadata
between checks and execution; registrations do not provide filesystem isolation.

### Session titles

Default Session titles come from the first prompt line (client create, or a daemon
submit fallback when the title is still empty) and from provider ACP
`session_info_update` titles. Those generated titles are truncated to 40 UTF-16
code units so tab labels stay usable. The bundled Codex adapter starts automatic
title generation when the first prompt turn starts, using that prompt's text in a
separate temporary provider thread. Generation runs alongside the main turn and
publishes its title through ACP `session_info_update`; it does not wait for the
main turn to finish. The adapter attempts generation once for an untitled
conversation and retains existing titles. A turn cancelled or failed after
starting can still receive a generated title; a prompt rejected before its turn
starts does not trigger generation.

Authorized Team members can rename workspace and machine-scoped Sessions while
the owning machine is online, including archived Sessions. Rename trims surrounding
whitespace and requires a nonempty title of at most 200 characters. It preserves
the Session identity, provider conversation, execution state, history, and files.
The Session header menu and the sidebar or archived-list context menu offer Rename.
The context menu also offers Archive, Retry archive, or Restore for the current state;
opening it does not navigate away from the selected Session. Shift+F10 or the context
menu key opens the same menu from a focused row. Failed saves retain the edited name.
The daemon commits the customized title, command receipt, and Session event together;
normal journal synchronization updates other clients and retained central history.
The persisted `titleCustomized` flag makes a user rename take precedence over later
ACP `session_info_update` titles, including after daemon restart or restore.

### Pinned Sessions

The Session context menu offers Pin and Unpin for unarchived Sessions, including on
offline machines. Pinned Sessions appear together above Workspaces in the sidebar;
their original Workspace or machine association is unchanged. Completed archives
automatically remove the saved pin once local or retained remote metadata confirms
the archive. Archived Sessions cannot be pinned, and restoring does not re-pin them.
The section is hidden when there are no visible pins. Opening a pin switches to its
owning machine when needed, then opens that Session in the machine's isolated
application scope.

Pins are personal preferences stored on the current device, scoped by server,
account, and Team. Each entry uses the central machine ID together with the local
Session ID, so equal Session IDs on different machines remain distinct. Pinning
does not mutate the daemon or synchronize preferences between devices. The active
machine supplies live titles; other machines use retained central Session metadata
with a cached title while history is unavailable. Removed machines are not shown.
Embedded demos keep their pins in memory so separate demonstrations stay independent.

### Forking a conversation

The Session menu and the latest Agent response footer offer Fork when the provider
advertises `session/fork`. Historical responses offer Copy; forking always inherits
the current conversation and does not truncate it at an earlier reply. Copy keeps
the final answer's source text, including Markdown, without folded work or tool output.
The footer actions appear on hover or keyboard focus, matching User messages. Forking
requires an active, ready Session between turns, with no pending approvals or
questions. Its dialog chooses either worktree or directory context; the new
Session initially inherits the source title.
The daemon creates a new Session under the same Workspace and provider, provisions
its own execution context, and opens a fresh provider connection to fork the
source provider Session. Model, reasoning, and mode selections carry over.

Forking copies the conversation, not the source Session's files. Execution paths
follow ordinary Session creation: worktree context uses new checkouts from the
Workspace repositories' committed HEADs; directory context uses the Workspace's
current directories. Source worktree changes and uncommitted files are not copied.
The dialog explains this before creation. Each Session retains its own provider
lifecycle and owned resources.

The new transcript inherits delivered messages, tool activity, and resolved
questions and approvals through the captured source journal watermark. It does
not inherit queued inputs, live turns, pending requests, or accepted URL flows
still awaiting completion. Inherited history is display-only and cannot reenter
the execution backlog. Provider run generations remain separate from subsequent
child activity, including when providers reuse tool IDs.

Under the target subscription rules, fork also captures the source's consumed
turn total as an immutable inherited baseline. The child adds its own subsequent
consumption; further forks inherit the full total. This accounting is separate
from copying display history and does not synthesize executable turns. See
[turn limits and inheritance](identity-billing.md#per-session-turns-and-fork-inheritance).

An operation ID identifies one fork; retrying cannot allocate another Session.
A provider or provisioning failure remains a failed child Session and cannot
fall back to a blank conversation. A rejection before allocation remains an
error on retry. The UI refreshes the catalog and opens the resulting Session.

## Archive and restore in the backend release

The sidebar footer links to `/sessions/archived`, a dedicated page for the selected
machine's archived Sessions. Completed archives are hidden from the machine,
Workspace, and Pinned sidebar lists; they
remain available through this archive page. Sessions still archiving remain in
their ordinary lists so failed archive cleanup can be retried. Restoring a Session
returns it to the ordinary machine and Workspace lists. The page supports direct
navigation and browser history; changing machines keeps the archive route and loads
the new machine's list. It hides
the resource details panel and retains the last Conversations destination within the
mounted machine scope. A fresh machine scope resets that destination to New session.
Reading a Session opens its history without restoring it. The restore action confirms
before restoring and opening the Session; failures retain the confirmation for retry.
Each archived row offers Delete. Its confirmation dialog initially focuses Cancel.
Pointer users hold Delete for 1.2 seconds. Keyboard and assistive technology users
can activate the dialog's Delete button directly. Deletion removes the Session
from the list. Failures remain in the dialog for retry.
Rows keep Rename and Restore in the Session context menu, without Pin/Unpin. Offline
history remains readable, while restoration and other daemon mutations require the machine
online. The page shows loading, empty, and retry states for list reads.

Archive is the normal user action for ending active use of a Session. It closes
execution and applies this computer's archived-worktree cleanup setting. When
that setting is disabled or local changes are protected, the generated checkouts
remain on disk and the Session still becomes archived. Archive preserves Session
and Worktree identity, directory metadata,
queued inputs, configuration, conversation/tool history, terminal records, and
full audit. Compact Git refs and the ownership manifest retain each checkout's
last committed HEAD for restoration, and cleanup preserves named branches.
Directory Sessions leave their Workspace source directories untouched. The
archived Sessions page and authenticated
management/Agent APIs also expose the separate deletion path documented below.

Archive requires the owning machine online. Before changing archive state, the
daemon prepares retained commits for every generated checkout. If a checkout has
no recoverable commit, the request fails without changing archive state or stopping
resources. The daemon then blocks new execution and backlog dispatch, closes the
provider and its pending permission callbacks without granting them, and stops
Session-owned terminals while retaining their final output and metadata. It
records the resulting execution/permission transitions
without deleting their history, captures committed HEADs again when cleanup is
enabled, then removes eligible generated checkouts. The prepared refs remain a
fallback if a checkout disappears during shutdown. Archive completes only after live resources have closed
and the configured cleanup has completed or retained protected checkouts.
Cleanup failures remain retryable. There is no queued offline archive. Automatic
cleanup can reclaim retained archived checkouts according to current preferences;
an explicit archive request also reapplies those preferences to an archived Session.
That request keeps the Session archived throughout cleanup and retains its quota
slot; it does not reopen execution admission or restart resource closure.
If cleanup was interrupted after removing only some repositories, disabling
cleanup or protecting remaining changes restores missing checkouts from their
saved commits while preserving surviving files, so later restore can complete.

Restore reuses retained checkouts without resetting their local files. Removed
checkouts are recreated detached at the same paths and saved committed HEADs.
Restore returns the same Session to active use without starting the provider,
dispatching queued inputs, or creating terminals. Local files removed by cleanup
are not restored. The next explicit message can resume the provider using its
existing capabilities. A later terminal start
creates a new PTY while preserving the ended terminal's record and transcript.
Reading an archived Session cannot trigger implicit resume or terminal creation.
Archive state must be durable and synchronized, distinct from provider process
state. Archived Sessions retain their Workspace ownership and Worktree records.

The active Session quota counts every unarchived, non-deleted Session. Archive
and deletion release the slot while archived Sessions remain readable and
searchable; restore reserves a new slot and requires available capacity.
Archive and restore preserve consumed turns and inherited usage.

Archive cannot reuse Session destruction or terminal hangup, both of which delete
retained records and history. See [terminal archive behavior](terminals.md#ownership-and-lifecycle)
and the [backend scope](backend.md#session-archive-and-restore).

### Worktree cleanup preferences

Desktop Settings → Worktrees owns host-wide branch naming and cleanup preferences
in `<daemon directory>/worktree-preferences.json`, alongside the existing worktree
root setting. They apply to every Team registration on this computer. Each Team
runtime scans only its own journal and ownership manifests, beginning 60 seconds
after startup and repeating 15 minutes after each pass. Passes do not overlap;
shutdown stops scheduling and waits for an in-progress pass. A failed Session
inspection is reported without preventing later Sessions from being checked.

| Rule | Default | Eligibility |
| --- | --- | --- |
| Archived Sessions | Enabled | The Session is already archived; retained backlog is history rather than pending execution. |
| Merged worktrees | Enabled | The latest turn completed, every repository's HEAD is included in its default branch, and every branch has a merged GitHub PR. |
| Inactive worktrees | Enabled, 5 days | The latest durable Session, input, turn, or viewer activity is at least this old. |
| Settled worktrees | Enabled, 6 days | The latest turn completed at least this long ago, with no pending work or input. Zero days selects the next pass. |
| Unchanged worktrees | Enabled | The latest turn completed and no checkout has commits beyond its default branch. New checkouts are not removed before their first completed turn. |

Active Sessions must be idle: no starting, running, or cancelling turn; pending,
dispatching, or uncertain input; or pending permission or elicitation. A connected
viewer or running user terminal also prevents automatic cleanup. ACP-owned
terminals close with the provider. The inactive and settled clocks use durable
timestamps, so daemon restarts do not reset them. Archived Sessions are governed
by the archived rule rather than the active-Session time or Git rules.

The default **Uncommitted changes** protection retains a Session's checkouts if
any repository has staged or unstaged edits or untracked files. Ignored files,
including `.env`, do not prevent removal. **All local files** also protects
ignored files, including those inside initialized submodules. **Do not keep**
allows removal of all local edits, untracked files, and ignored files; restore
can recover only committed content. Directory Sessions and Workspace source
directories never participate in worktree cleanup. Explicit Session deletion
remains destructive and is not governed by these retention preferences.

Git-based checks refresh the advertised default branch from `origin`, or the
only remote when no `origin` exists, without switching or resetting a checkout.
Repositories without remotes use a local `main` or `master`; ambiguous or
unavailable defaults do not establish eligibility. All repositories must pass
the ancestry check. The merged rule queries GitHub through the backend using the
Session's saved user author, current machine-management authorization, and current
GitHub App opt-in. The machine credential fixes the Team registration; user
tokens stay on the backend. A missing grant or failed lookup cannot establish a
merged PR. The unchanged rule does not require GitHub authorization.

Before removal, the Session transition gate rechecks the saved event sequence,
current preferences, activity, presence, terminals, local changes, and, for
Git-based candidates, checkout/default-ref identities. Changes during inspection
skip that candidate. Eligible active Sessions follow the archive lifecycle;
cleanup preserves history, catalog identity, named branches, and committed-HEAD
refs. Local changes that appear during shutdown retain the checkout and return
the Session to active state. Reopening an archived Session still requires restore.

Branch naming is applied before the first generated-worktree turn. **Semantic
prefix**, the default, adds a first-prompt instruction asking the Agent to create
a task-derived branch such as `feat/add-search` before editing, using a unique
suffix if necessary. **Session identifier** creates
`deskfleet/session-<origin-prefix>-<session ID>` directly, with a repository suffix
for additional checkouts. Neither overwrites an already selected branch or
renames later turns or inherited fork conversations.

## Provider configuration

The daemon owns a separate `agent-providers.json` in each Team registration's
runtime directory. The first uses `<daemon directory>/machine/`; later
registrations use `<daemon directory>/machines/<uuid>/`, recorded in the host's
`machine-registrations.json`. Configuration is isolated by Team while installed
executables and the OS user's CLI credentials can be shared. Settings → Agents
lists those providers and supports adding, editing, and removing them through authenticated backend
management RPC to the target daemon.
The machine tabs list every machine in the selected Team. Selecting a tab switches
the active machine while keeping the Agents settings route open, so provider
operations and installation or login terminals share that machine's runtime.
Offline machines remain selectable, with provider configuration disabled until
they reconnect.
New machines start with no configured providers. Add a provider through
Settings → Agents, where executable discovery, installation, login, and
connection testing are available. Startup preserves existing provider settings,
including an empty list after all providers are removed.

Adding Codex or Claude Code offers an optional Workspace import step. The same
action is available from an existing provider's menu. The target registration's
authenticated `providerDiscoverWorkspaces` management operation reads the
provider's project directory records using its effective environment, including
shell inheritance and explicit overrides. Codex reads the `projects` table in
`$CODEX_HOME/config.toml` (default `~/.codex/config.toml`); Claude Code reads the
`projects` object in `$CLAUDE_CONFIG_DIR/.claude.json` (default `~/.claude.json`).
Discovery returns existing absolute directories and source paths, with warnings
for unreadable or malformed configuration. It does not launch an Agent.

Users choose which directories to import; each selected directory creates one
Workspace through the existing `workspaceCreate` operation in that Team and
Machine. The UI reads the daemon's live catalog when discovering and before
importing, so recent Workspace changes do not depend on catalog replication.
It marks directories already present in Workspace configuration and retains
completed imports if another directory fails. Import creates catalog
records only: it does not copy files, credentials, MCP settings, trust decisions,
rules, or conversation history. Skipping or failing import retains the saved
provider. Other provider templates do not currently offer project discovery.

Background ACP and MCP subprocesses started by DeskFleet must hide their Windows
console windows. Each nested launch needs its own `windowsHide` option; hiding
the outer ACP process does not configure its descendants. This covers the AUV
bridge and the pinned Codex and Pi adapter patches. The remote MCP and bundled
DSH stdio transports, and the Claude SDK launcher, already request hidden windows.
MCP subprocesses launched inside separately installed provider CLIs remain owned
by those CLIs. Interactive login terminals retain their existing behavior.

A provider has a stable ID, a template, a display name, an optional icon, an
optional binary path, and environment overrides. On macOS and Linux, providers
load exported variables from the user's interactive login shell by default; the
setting can be disabled for each provider. Windows defaults to disabled because
shell environment loading is not supported there.
Discovery, installation, login, connection tests, and Agent launches use those
variables over the daemon's environment; manually configured variables take
precedence over both. Shell aliases, functions, and variables that were not
exported are not included. Shell startup runs for each operation; failures or
timeouts are reported instead of silently using an incomplete environment.
Icons are bundled catalog slugs;
omitting one uses the template's default icon. Icon selection affects display
only and does not change execution. The Codex template runs the installed Codex CLI
through the bundled ACP bridge; its default binary is `codex`. The Claude Code
template runs the installed Claude Code CLI through the bundled
[Claude Agent ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp);
its default binary is `claude`. The Cursor template runs the installed
[Cursor CLI](https://cursor.com/docs/cli/acp) directly as `agent acp`; its default
binary is `agent`. Each process starts in the Session worktree's first directory,
because Cursor ACP loads project skills, rules, and subagents from its launch
directory. The `session/new` working directory still selects file tools. One
process serves one project, and each run starts its own. Sign in with `agent login`,
or set `CURSOR_API_KEY` or `CURSOR_AUTH_TOKEN`, before starting a session. When a
session can ask the user a question, `cursor/ask_question` is answered through that form.
`cursor/create_plan` becomes the same shared approval surface with Accept,
Reject, and Cancel mapped to Cursor's nested `accepted` / `rejected` /
`cancelled` outcomes. Cursor's `cursor/update_todos` notifications become an
ID-addressed plan, retaining merge/replacement semantics. `cursor/task` becomes
tool activity, and `cursor/generate_image` can include a file resource link in
that activity. These notifications belong to the connection's current provider
Session; a task notification alone does not declare a child Session.
Unrecognized requests receive JSON-RPC method not found. The Grok template runs
the installed [Grok CLI](https://docs.x.ai/build/cli/headless-scripting) directly
as `grok agent stdio`; its default binary is `grok`. After initialization it
calls `authenticate` with `xai.api_key` when `XAI_API_KEY` is set and that method
is advertised, and otherwise with `cached_token` from `grok login`. Interactive
methods are not passed to `authenticate`. DeskFleet does not add
`--always-approve`, so tool approval stays on the existing permission UI.
`x.ai/ask_user_question` and `_x.ai/ask_user_question` use the same question form.
The Pi Coding Agent template runs the installed `pi` CLI through the bundled
[`pi-acp`](https://github.com/svkozak/pi-acp) adapter, which starts Pi in RPC mode.
It supports model and thinking-level selection and loading saved sessions.
Pi executes its tools locally. Additional Workspace directories and ACP
filesystem and terminal delegation are unsupported. The adapter registers
client-provided stdio and Streamable HTTP MCP servers as direct tools when
creating or loading a session. Enable Pi's built-in MCP support, introduced in
0.99.0, to connect these servers. Legacy SSE is unsupported. An entry in Pi's own
`mcp.json` takes precedence over an injected server with the same name.
Pi extension select/confirm requests use the permission UI. Extension free-text
input requests are unsupported.
The Oh My Pi template runs the installed [`omp` CLI](https://omp.sh/docs/acp)
directly as `omp acp`, using its existing provider keys or OAuth credentials.
Its native ACP server advertises model and thinking configuration, Default and
Plan modes where enabled, and saved-session loading, resuming, and forking.
It accepts client-provided MCP servers and delegates filesystem and terminal
operations when the client advertises those capabilities.
The CodeBuddy Code template runs its
[native ACP server](https://www.codebuddy.ai/docs/cli/acp) as `codebuddy --acp`,
starting in the Session worktree's first directory. It uses cached CLI credentials
or `CODEBUDDY_API_KEY`. Settings exposes **Use China edition**, writing
`CODEBUDDY_INTERNET_ENVIRONMENT=internal` when enabled and `public` when
disabled. This choice applies to discovery, login, connection tests, and sessions;
advanced enterprise environment values remain unchanged until the user changes
the switch. **Log in** opens the CLI's interactive terminal: complete its
startup prompts or enter `/login`, then `/exit` to return to setup. Executable
detection leaves credential status unknown; **Test connection** opens a session
without sending a prompt. Neither startup nor testing calls ACP `authenticate`,
which clears the existing CodeBuddy account before starting interactive login.
Executable detection validates a bare `--version` response against CodeBuddy's
`--help` output. Each metadata command allows 10 seconds for cold startup and
Windows npm launchers, within a shared 30-second detection deadline across all
candidates; optional shell environment loading has its own additional budget.
CodeBuddy 2.182.0 advertises saved-session loading, image and embedded-context
prompts, and HTTP/SSE MCP support. Standard ACP configuration, permission,
filesystem, and terminal operations use the shared client. CodeBuddy's private
Agent Teams metadata is not projected into DeskFleet's subagent interface.
The DeepSeek Harness template runs the bundled
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) CLI (`dsh`)
as `dsh --profile acp`, using Electron's Node mode in Desktop or the private Node
runtime in standalone releases. An empty executable path
selects the bundled version; an explicit path uses that external CLI. For the
bundle, **Log in** opens a setup terminal with a browser authorization URL. Open
that URL and finish signing in. If the browser is on a different machine and
cannot reach the loopback callback, paste its full callback URL into the login
terminal. Successful login closes the helper and refreshes the credential status.
Cancelling or failing login does not replace an existing account credential.
Each registration uses its own credential file, shared by login, detection, and
sessions. Existing Harness profiles and session history keep their original home;
set the provider's `DSH_HOME` to use that home's credential store explicitly.
Alternatively, set `DEEPSEEK_API_KEY` (optional `DEEPSEEK_BASE_URL`). A configured
API key takes precedence over account login; otherwise a saved account selects
the `deepseek-account` route. Detection checks local credential availability,
not whether a remote service still accepts the key or account.
Detection and login use the provider's inherited environment and Harness-home
`.env`, plus saved credentials; they do not read a project `.env` from their
working directory. Bundled ACP starts in the session's primary worktree directory
before initialization, so it loads that directory's `.env`. Draft configuration
uses the workspace's primary directory; connection tests use an empty temporary
directory.
The ACP automation profile itself does not advertise interactive authenticate
methods. No Node.js, npm, or global dsh installation is required. A missing
bundled runtime requires reinstalling DeskFleet. Explicit paths keep external
credential setup and have no built-in login action; clear the path to use the bundle.
Bundled version detection allows 30 seconds for cold startup. Timeouts and
launch failures surface as detection errors rather than missing installations.

On Windows the bundled ACP profile checks the session workspace before the
first `workspace-write` PowerShell call. A user can have Modify access yet lack
`WRITE_OWNER`, which Windows requires to set the sandbox's Low integrity label.
The check covers the root and samples up to 64 immediate children. When the
owner already has the required rights, the provider applies DSH's normal
standing grant and checks the result before dispatch. Windows can label the
root while leaving an existing child at a higher integrity level.

For an affected owner-managed local workspace, the provider requests manual
approval before running the command. Approval lets it temporarily grant the
owner inheritable `WRITE_OWNER`, apply the normal DSH workspace rules and
remove the temporary entry. The DSH capability, delete protection and Low
label remain across sessions. A forced process termination during setup can
interrupt cleanup. Parallel calls share the pending setup. An explicit
rejection blocks that shell setup for the live session. If approval is
cancelled or unavailable, or setup fails, a later call can request approval
again. The agent can still use its file tools. Read-only sessions, custom
runners and external installations keep their existing behavior.

The Antigravity template runs the native
[Antigravity CLI ACP server](https://antigravity.google/docs/cli/acp/) as
`` `<binary> acp` ``, with `agy` as the default executable. Settings installs
the CLI from the official installer (`https://antigravity.google/cli/install.sh`
on macOS and Linux, or `https://antigravity.google/cli/install.ps1` on Windows).
Discovery searches `PATH`, `~/.local/bin` on macOS and Linux, and
`%LOCALAPPDATA%\agy\bin` on Windows. Discovery runs `agy login --status` to read
the sign-in state without starting a login flow. It reports `authenticated` on
exit code `0`, `unauthenticated` on exit code `1`, and `unknown` on unexpected
errors. The **Log in** action runs `agy acp --login` in a setup terminal for
interactive Google sign-in. Usage reads run `agy usage --json`. `GEMINI_HOME`
sets the profile root for `agy acp` through `--gemini-dir`, and
`~/.gemini/antigravity-cli/settings.json` is the default configuration file.
`agy login --status` and `agy usage --json` read OAuth credentials from the OS
keyring and do not accept `--gemini-dir`. **Test Connection** uses existing
credentials and reports that authentication is required when credentials are
missing. `agy acp` keeps `session/prompt` open while non-daemon background tasks
and subagents run.

The ACP template
runs an ACP-compatible executable directly over stdio, with `acp-agent` as its
default binary. Blank paths use the template default. Overrides are added to the
daemon's inherited environment at process startup.

Adding a provider first chooses its template; editing opens the form directly.
The form probes the selected machine as soon as it opens or the template
changes, and again after executable or environment edits. Discovery
checks the configured path or the machine's PATH and official user installation
locations, confirms the built-in CLI's identity, and reports its resolved path.
The resolved absolute path is used when saving the provider. Credential status
is read separately where the CLI supports it; an unavailable status remains
unknown. Executable discovery never starts an ACP session or login flow.
The dialog reduces the result to one status: ready, installed with unknown
credentials, not signed in, not installed, unusable, or a failed check. The
resolved path is the default shown for the executable field, which sits with
environment overrides in a collapsed Advanced section unless the provider
already overrides either.

Missing built-in providers offer **Install**, using the vendor's official installer
on supported platforms. Installed providers
offer **Reinstall** to repeat installation for updates or repairs, regardless of
sign-in status. **Log in** is a separate action once a CLI with interactive login
support is found, and reads **Re-login** when the provider is already authenticated.
The composer provider menu and the SuperAgent configuration dialog start the same
login flow and hide it when the provider does not report login support.
Installation and login run in dedicated machine-owned terminals, with captured output
and explicit cancellation in the dialog. The terminal stays hidden while the command
runs, can be shown for interactive prompts, and appears automatically after a
successful exit. A failed setup shows an alert that leads with what stopped, quotes
the provider's own error line, and keeps the exit status and remaining output under
its details. The daemon selects the command
and passes environment overrides directly to the process. Installation does not
imply authentication: completion triggers a new probe, and successful installation
fills the executable's absolute path. Custom ACP providers have discovery but no
built-in installation or login action. Setup uses authenticated machine management
RPC; terminal interaction uses the shared terminal message transport.

The sidebar collects available CLI upgrades across all tools and machines into
one notice. Its confirmation lists each tool's target version and lets the user
select individual tool/machine pairs; offline machines cannot be selected.
Progress remains reviewable, and dismissing the notice does not cancel an
installer. Dismissals apply to the current target version within the account's
client session, scoped by Team and Machine, and survive sidebar remounts. A new
target version is shown again.

Background upgrades use non-interactive installers, including
`CODEX_NON_INTERACTIVE=1` for Codex and `-NonInteractive` for PowerShell installers.
Before stopping agent sessions or installing, the daemon probes the installed
version again. If a manual update already satisfies the target, it clears the
stale notice and refreshes other registrations on the same host without stopping
sessions or reinstalling. Interactive Settings installation retains its terminal
and prompts.

Pi installation uses the official `pi.dev` installer. Its **Log in** action opens
Pi; enter `/login`, complete provider setup, then `/quit`. Discovery leaves Pi's
credential status unknown because its credential check requires a specific model
or model provider. **Test Connection** checks whether a session can be opened.
Oh My Pi installation uses the official `omp.sh` installer in binary mode, so
it does not require a separate Bun runtime. Discovery checks `PI_INSTALL_DIR`,
`~/.local/bin`, and Bun's binary directory (`$BUN_INSTALL/bin` or `~/.bun/bin`),
as well as PATH. Existing Bun-based installations require `bun` on the daemon's
PATH. Its **Log in** action opens `omp --allow-home` in the machine
user's home directory; enter `/login`, complete provider setup, then `/quit`.
Discovery leaves credential status unknown; **Test Connection** opens a session
using existing credentials without sending a prompt.

The provider dialog's **Test Connection** button sends the unsaved settings to the daemon, which starts the agent,
initializes ACP, and opens one session in an empty temporary directory without
sending a prompt, then closes it. The test runs beside other management requests,
gives up after 30 seconds, and reports the agent's own failure details: the
first line is shown inline and the full output on request. It only
uses existing credentials. Codex's bridge default-login setting is disabled for
tests, and Cursor tests skip `cursor_login`, which can otherwise open browser
authentication. Missing authentication asks the user to use **Log in**.
Template selection is
immutable after creation because it determines the launch and configuration
contract; the name, icon, path, and environment remain editable.

The desktop bundles monochrome marks from
[`@lobehub/icons-static-svg`](https://github.com/lobehub/lobe-icons) for its
searchable icon chooser. Icons follow the interface color and work offline.
The selected mark appears in provider settings, the composer, and Session links.

New Sessions select one configured provider and persist its ID in `provider`.
The daemon checks that ID before allocating a Session. Each process launch,
including resume after a stop or daemon restart, resolves the saved ID to the
latest configuration. Editing or removing a provider leaves its running
processes and existing Session history intact. A removed provider cannot start
new processes, so resuming one of its stopped Sessions records an explicit
startup error. Provider environment values stay in machine settings and are
never copied into Session creation commands or the conversation journal.

## Identity and audit

Database resource IDs remain signed 64-bit integers, encoded as decimal strings
on the wire. A persistent catalog origin UUID qualifies remote references as
`{ originId, id }`. Every Team registration has its own database and origin.
Public APIs additionally qualify a resource by backend, Team, shared Machine ID,
and local resource ID; the public Machine ID alone cannot select a Team's
Session. Session IDs, opaque provider conversation IDs, and connection-local
JSON-RPC request IDs are distinct.

Leaving and rejoining the same Team retains the catalog origin, Session IDs,
conversation history, and admission generations. The backend reactivates the
existing registration and rotates its execution credential. Retained admissions
stop counting while the registration is revoked; rejoining checks retained
unarchived Sessions and live admissions against current Team capacity and can
fail with `active_session_limit`. After reconnection,
the daemon reconciles those same receipts against durable Session outcomes.

Every mutation has a client-generated UUID `operationId` and a daemon-assigned
command ID. Its actor comes from the authenticated connection, never request
parameters or `_meta`. The actor contains `kind`, optional `userId`, an optional
qualified `sourceMachine`, and optional `deviceId`. For Session creation and
prompt submission through local or remote MCP tools, the target daemon marks
the actor with `via: "mcp"` for a regular Agent or `via: "super_agent_mcp"`
for a Super Agent. The issuing Session determines this attribution. The
Session's `createdBy` records the creator
even when creation has no initial prompt. Each input records its own author,
so a human and an Agent can send messages under the same account in one Session.
Earlier records can lack provenance. Input authors and the people selecting
those inputs for steering are recorded separately. Default backlog dispatch is
a system action. The target machine is the daemon's catalog identity.

Central signaling binds peers to verified users and login/device identities.
Resource creation requires a verified DeskFleet account and Team enrollment. A Web client can
have no enrolled source Machine; `sourceMachine` is then absent. The target
machine is never assigned as the browser's identity. Local discovery credentials
permit host setup; `local_token` actors remain only in explicit in-process test
fixtures and internal development helpers.
The [WebRTC authorization context](webrtc-security.md) binds that actor to the
authenticated SDP exchange, target Team registration and Machine, allowed actions,
and a maximum 24-hour peer lifetime. The daemon supplies the actor from this context and
enforces revocation/expiry; neither ACP parameters nor a channel label grants
authority. Peer closure detaches viewers without stopping the provider or
resolving pending approvals.

Canonical operation IDs are unique within the catalog. Repeating the same actor,
method, target, and parameters returns the saved receipt/result. Reusing an ID
with different parameters or identity appends a rejected noncanonical command
linked to the original. It never replaces the original audit. JSON-RPC IDs can
coincide between clients without referring to the same operation.

Commands returning Session state store `{kind:"session_snapshot",sessionId}` as
their result, including in command events. Rename, read, unread, archive and
restore return only `{session}`. A retry reads the current record without
repeating the mutation. Updating this metadata leaves the open reader's
journal position and conversation intact. Commands that return a conversation
snapshot still resolve that snapshot from the current state on retry.

Commands retain actor, target, parameters, received/completed timestamps, status,
result, and error. Deleting a Session clears live foreign keys while retaining
immutable target IDs and audit JSON, including the delete receipt. A retry of an
interrupted delete resumes cleanup, or completes its receipt if the target was
already removed. Failed operations require a new operation ID to attempt again.

## Persistence model

The local SQLite catalog is the authoritative Agent database. PostgreSQL stores
queryable replicas of its snapshots, events, and command audit. `deskfleet-store` owns
SeaORM entities and transactions, `deskfleet-model` owns typed records, and `deskfleet-node`
exposes thin JSON bindings. The daemon owns scheduling, Git orchestration, and
ACP callbacks. Records preserve ACP payloads as JSON; indexed columns enforce
ownership, lookup, and active-resource constraints.

| Table | Key | Responsibility |
| --- | --- | --- |
| `catalog_identity` | Singleton | Persistent catalog origin UUID |
| `agent_id_allocator` | Singleton | Durable IDs for commands, inputs, turns, and permissions |
| `workspace_sessions` | Existing `id` | Canonical Workspace ownership |
| `agent_sessions` | `session_id` | Provider identity, title, lifecycle, archive state, capabilities, journal watermark, timestamps/error |
| `agent_runs` | `(session_id, generation)` | Provider process state and start/end timestamps/error |
| `agent_commands` | `id`; canonical `operation_id` | Immutable request audit and mutable receipt/outcome |
| `agent_command_revisions` | Singleton | Monotonic revision allocator for changed command receipts |
| `agent_inputs` | `id` | Content/author, submission command, acceptance sequence, requested and actual delivery, dispatch command/actor |
| `agent_turns` | `id` | Initial input/dispatch command, run generation, execution state, stop reason, provider-reported token usage |
| `agent_permissions` | `id` | Original ACP request/options, run/turn, winning decision command/actor |
| `agent_events` | `(session_id, seq)` | Ordered domain transitions and original ACP notifications |

Session metadata reads and journal-watermark checks use the Session row directly.
The daemon reads a working set for dispatch, approval and cancellation. It
includes the latest run, active turn, first queued input, dispatching inputs,
pending actions and any explicitly requested records. Quota checks aggregate
consumed turns. SQLite indexes immutable input classifications for reply style
and first-task branch naming, and selects provider configuration events in
reverse sequence order. Telemetry batches state counts by Session. Compact
subscriptions project the viewer state in SQLite with a 64 KiB recent input
budget measured in UTF-8 JSON bytes. The full text remains in history.

Reconnect queries pending system inputs and outstanding delegation results by
index. A result candidate identifies its turn and relevant participants,
including any continuation and original assignment. The daemon verifies the
delegation and deduplicates delivery using the canonical result receipt. It
can retry when an early completion precedes its creation receipt.

Full snapshots load child records through Session/order indexes when a caller
needs conversation state. Each command receipt write also advances a durable
revision in the same transaction, including changes that emit no Session event.
Replication reads changed receipts by Session and revision; migrated receipts
start at revision zero and the first read starts at minus one.

Each Session upload carries at most 200 events and 200 changed receipts.
SQLite sizes the indexed ranges before loading JSON, with separate 2 MiB
budgets for snapshots, events and receipts across up to 16 Sessions. Large
groups split. A single larger snapshot, event or receipt can travel on its
own within the 64 MiB server limit. The daemon targets 8 MiB per grouped
request and retains only cursors between rounds. It schedules new Sessions
before draining older continuations. The receipt cursor uses revision and
command ID within a frozen upper bound so migrated rows with equal revisions
can span multiple pages. The first page carries the captured snapshot.
SQLite tracks the last
transaction that changed inputs, permissions or elicitations in
`agent_sessions.detail_seq`. When an acknowledged snapshot covers those
changes, SQLite skips all three detail queries. The first page then carries
`baseSeq` and only the Session, run and turn records. PostgreSQL verifies the
base against its stored snapshot watermark and merges those records into the
existing snapshot under the Session lock. Later pages carry the captured
`snapshotSeq` watermark. A snapshot can lead the contiguous event cursor.
Each cursor advances independently. If the server reports
`history_base_missing`, the daemon retries only that Session from its local
journal. PostgreSQL checks indexed registration membership and locks the
Session watermarks. It compares existing events in one query, rejects gaps
or conflicting duplicates, and inserts new events and receipts in batches.
The receipt cursor advances on the final receipt page acknowledgement, even
when more event pages remain. A lost response replays unacknowledged changes. Identical
replays do not rewrite the stored snapshot or command JSON.

Catalog uploads carry a `revision` allocated by the durable local ID allocator
before snapshot capture. Central ignores older or repeated inventory and provider
snapshots. A newer complete Session inventory marks absent central Sessions with a deletion
timestamp. Those tombstones survive stale history and catalog replay; physical
history cleanup is deferred. Session creation can retry history synchronization
after its ID has reached the central catalog.

Each registration stores coalesced publication work in SQLite
`sync_outbox` in the same transaction as its source changes. A row per
Machine and Session tracks the event, head and receipt obligations.
Session ID zero denotes the inventory. A new version replaces the old
token even when multiple writes coalesce. The inventory samples its token
before capture. A Session requires the corresponding event and snapshot
progress, explicit acceptance of the head ID and completion of the required
receipt page. Acknowledgement deletes only the exact version covered.
A write racing with that deletion therefore survives. Skipped IDs in a
successful head POST remain pending.

In addition to immediate notifications, a connected daemon checks the
indexed outbox every second, reading 128 keys per page and yielding 10 ms
between full pages. A busy key or failed upload cannot continually displace
later Session IDs. Automatic history rounds take up to 16 new captures
(up to eight with active priority) and rotate up to 16 continuations.
Payloads remain in the existing tables until selected for a page.

The daemon retires outstanding catalog, head and resumable history sends on
disconnect. A replacement connection can bootstrap before an old response
returns. Only the current send can acknowledge membership or consume a dirty
head, and only if its local change token still matches. When a new revision
waits behind a catalog or head send for 500 ms, the scheduler cancels that send
and schedules the latest state. It waits for a success before allowing another
replacement. Schedules and hosted reports retain ordered delivery.

The initial index compares local and Central progress for the registration.
Automatic history passes reuse the admitted ID set and visit only dirty IDs,
unfinished pages and due retries. Allocation and a receipt committed without
an event wake that Session independently of provider startup. A membership
change can retire IDs while a page is being sent. The next pass removes
their cursors after the active pass has released them. Explicit drains
still read the journal list. A fresh handshake recovers from a lost reply
using the committed event, snapshot and receipt watermarks separately.

The catalog transaction maintains `cp_catalog_members` per registration.
Before the first complete inventory, uploads serialize with catalog writes.
Afterward, a key-share lock preserves registration identity while the Session
membership lock orders same-Session deletion and ingestion. The transaction
checks the registration credential again before commit. Search, notifications
and usage share its outcome. A receipt-only continuation reads neither the
catalog document nor the prior snapshot.

Central sidebar lists read persisted Session metadata, the last message
timestamp, active work and pending request markers. Notification reads keep
the completed turn identifiers, end times and request history required for
deduplication. Both omit conversation inputs, provider runs and full requests.
Opening a conversation requests a compact snapshot with `compact=true`
and paged event history. A direct snapshot read defaults to the complete
record.

Catalog and history uploads arrive independently. Clients keep a known Session
and its conversation while the daemon list, Central catalog, or retained history
still includes its ID. A create or fork can succeed before either Central source
knows the ID. Until one of them lists it, the creating client keeps the Session
through failed or unavailable daemon reads. A successful daemon list that also
omits the ID, or an acknowledged deletion, still clears it. Metadata follows the
newest observed Session event sequence even while an older conversation snapshot
or missing history pages are loading, so titles and archive state cannot regress
during reconciliation.

When a refresh reaches an offline reader already loading a checkpoint, the
reader coalesces those hints into one follow-up check after that load. An
unchanged partial checkpoint does not trigger polling. After transport retries
are exhausted, transient summary failures stay pending by registration and
Session. Retries back off from 500 ms to 30 seconds, with up to four concurrent
retries per store. A new hint can satisfy the retry early. A missing filtered
row gets at most three background rechecks and cannot establish deletion.

Session metadata also owns shared unread state. Each live turn that finishes,
is cancelled, fails, or is interrupted records its terminal event sequence in
`lastCompletedSeq` and emits a Session event in the same transaction. The sidebar
shows unread when that sequence exceeds `lastReadSeq`; both absent values mean
zero. Opening a conversation acknowledges only its observed history watermark
through `_deskfleet/session/read`. The daemon advances `lastReadSeq` monotonically
and rejects watermarks beyond its journal, so a delayed acknowledgement cannot
hide a newer completion. `_deskfleet/session/unread` lets a person mark that
latest completion unread again by rewinding `lastReadSeq` to the sequence
immediately before it and recording `markedUnreadSeq` equal to
`lastCompletedSeq`. The UI renders a manual unread mark differently from a newly
completed result (hollow ring vs. solid dot) while keeping both in the unread
filter and counts; acknowledging the completion through `_deskfleet/session/read`
or finishing a newer turn clears `markedUnreadSeq` so new completions always
take precedence. A conversation that already displayed the completion
does not acknowledge it again, and marking the currently open Session unread
suppresses auto-acknowledgement for the rest of that visit even if history is
still syncing or scrolled to an earlier page. Leaving that conversation starts a
new visit
even when the next Session is still loading or has no completion, and opening
it again acknowledges the mark. A newer completion displayed during the same
visit is acknowledged too. The acknowledgement and unread
mark are shared by all viewers, survive restart, and are included in
synchronized history and central Session summaries.
Ordinary subscriptions, history reads, and agent MCP reads do not acknowledge
anything. Archived Sessions can be acknowledged or marked unread without
restoring them; neither action updates their activity timestamp. The visible
conversation acknowledges after its history loads successfully, including later
completions while it stays open. Hidden windows and retained machine stores do
not acknowledge results.
Offline history stays unread until the owning daemon reconnects and the open
conversation can acknowledge it.

Session lifecycle is `provisioning`, `ready`, `provision_failed`, or `deleting`.
Independent `archiveState` is `active`, `archiving`, or `archived`. After preparing
retained commits, archive persists `archiving` to close admission, then stops
provider processes and owned terminals, applies worktree cleanup preferences, and only
then commits `archived`. A failed
close or checkout cleanup retains `archiving` and can be retried with a new
operation ID after restart. Restore permits only
`archived` to `active` after retained-checkout reuse or checkout recreation; it does not start processes or
dispatch backlog.
Runs are `starting`, `running`, `stopping`, `stopped`, `interrupted`, or `failed`.
Each new provider process gets a new generation, including when resuming a saved
conversation. Busy/idle/awaiting-approval are derived from turns and permissions.
Process handles and connected viewers stay in memory.

Inputs are `pending`, `dispatching`, `delivered`, `failed`, `withdrawn`, or
`uncertain`. Requested delivery (`backlog` or `steer`) and requested target turn
remain distinct from actual delivery (`turn_start` or `steer`) and actual turn.
One turn starts with one input and may receive several steering inputs. A
candidate does not allocate a turn until dispatch. An explicitly retried failed
input can acquire another turn; its earlier attempts remain in commands/events.

Turns are `starting`, `running`, `cancelling`, `completed`, `cancelled`,
`interrupted`, or `failed`. Permissions are `pending`, `resolved`, or `cancelled`.
Selecting a reject option is a resolved decision; cancellation means the request
is no longer live.

When an ACP `session/prompt` response includes `usage`, the daemon saves that
original object on the turn, including input/output totals, optional cache and
reasoning counts, and metadata. Usage commits with the turn's terminal state and
matching event, including when the provider returns `cancelled`. An omitted or
null usage object remains absent rather than becoming zero; reported zero counts
are preserved. Turn usage survives snapshot reads, history replay, daemon restart,
and central replication through the existing JSON records. Context-window
`usage_update` snapshots do not supply turn consumption or fill missing counts.

At dispatch, a turn also captures the confirmed ACP model selection as optional
`model: { id, name }`. Later configuration changes do not rewrite that snapshot.
This identifies the configured model, not any internal model routing performed
by the provider. Missing model selections and older turns remain unattributed.

Team AI usage in [the backend](backend.md#team-ai-usage) aggregates these persisted
turns without replaying events or interpreting context-window updates as spend.

### Transaction boundaries

- Native constraints allow only one live run and one live turn per Session.
  Inputs, turns, permissions, and event references must belong to that Session.
- State changes and their events commit together with a compare-and-set journal
  watermark. Event sequences increase within the transaction. Publish only
  committed journal events; use one Session queue for domain commits and ACP callbacks.
- Text-only Agent message and thought chunks appear immediately through a
  separate preview feed. Preserve the original chunks in memory and commit them
  together five seconds after the first chunk in a window; subsequent chunks do
  not postpone that deadline. Domain operations and non-text ACP updates flush
  the preceding tail before reading or changing Session state. Turn completion,
  cancellation, provider disconnect, and orderly shutdown therefore flush it too.
  Central synchronization reads committed state without flushing this window.
  An abnormal exit may lose the uncommitted tail; previews are never durable
  acknowledgements and do not advance history or read cursors.
- Atomically claim an input before any provider call. A withdraw, backlog dispatch,
  and steer cannot each consume the same candidate. Delivery callbacks must match
  the recorded dispatch command before changing the input.
- Permission resolution checks the pending state inside the same transaction as
  the decision audit and event. Invoke the upstream callback only after commit.
- Never hold a database transaction while waiting for Git, a provider, a prompt
  response, or a human decision.

After losing a create response, the composer compares the saved execution
parameters with the retry, including provider configuration and ordered
directories. The prompt-derived title can change independently. For the same
target the client consumes a completed receipt or replays the original request
with its original operation ID. A different target gets a fresh operation ID
and the first input follows the new Session. Any Session already created for
the earlier target remains in the catalog.

Creation atomically allocates the catalog Session, provisioning metadata, and
command binding before filesystem work. Interrupted create retries return a full
Session snapshot rather than allocating another Session. Interactive new-Session
creation sets `deferStartup: true` so `_deskfleet/session/create` returns the
initial `provisioning` snapshot immediately while Git checkout setup and initial
provider startup proceed asynchronously. Clients open the Session view right away
with the user's sent-message transition and submit the first prompt into the
shared backlog while `provisioning` is still active; once setup and startup
complete, the daemon drains the backlog with the create command's selected model,
reasoning effort, and mode. Stopping the Session during `provisioning` prevents
automatic provider startup when setup finishes while retaining queued inputs.
Inputs submitted while the Session is idle or stopped project directly into the
conversation transcript and remain there when a turn starts; additional inputs
submitted while startup or a turn is already active stay in the `Queued`
backlog panel until dispatched.
Deletion marks the
Session `deleting`, stops admission, closes the provider and pending permissions,
removes any owned checkouts, retained Git refs, ownership manifests, and Session
attachments, and removes Session records. Incomplete cleanup retains
the deleting resource for an explicit retry. Source checkouts are untouched.
If the recorded source repository no longer exists, deletion still removes owned
paths and local records, skipping Git metadata cleanup at that missing location.
Other repository access failures remain retryable errors.

The composer accepts text alongside image (`image`), folded pasted-text (`resource`
with inline `text`), and file (`resource_link`) attachments. Each submission must
contain at least one non-empty `text` or text `resource` block. Local non-image
files start uploading immediately when dropped, picked, or pasted into the
composer, displaying a circular byte-progress indicator and blocking Session
creation or prompt submission until every attachment finishes uploading; removing
an attachment aborts an in-flight upload and failed uploads can be retried inline.
An existing Session uploads directly into
`<machine directory>/session-attachments/<sessionId>/`; a pre-Session draft stages
files under `<machine directory>/session-attachments/.drafts/<draftId>/`, and the
first `_deskfleet/input/submit` atomically adopts those staged files into the
Session's attachment directory and rewrites their `resource_link` URIs. Stale
unclaimed `.drafts` entries older than 24 hours are swept automatically.
Target-machine files selected in the file
picker reference their existing path directly as a `resource_link`. Pasted text
of at least 25 lines or 1,500 characters folds into a `resource` attachment chip
in the composer and renders as a collapsible card in conversation history. When
dispatching a prompt or steer to a provider that does not advertise
`promptCapabilities.image` or `promptCapabilities.embeddedContext`, the daemon
materializes unsupported inline `image` or text `resource` blocks into
`<machine directory>/session-attachments/<sessionId>/` and passes `resource_link`
blocks to the provider while keeping the original blocks in the journal.
Provider content, plans, tool patches, and unknown metadata remain in the journal.
Credentials stay on the executing machine and are not stored in audit records.

### Composer references and commands

In a Session whose Workspace has a GitHub remote, the GitHub panel pages through
issues or pull requests from the selected repository, most recently updated first.
The panel opens with open items. **Show closed** also includes closed issues,
closed pull requests, and merged pull requests. Changing the repository, list, or
filter returns to the first page. Dragging an item into the
composer adds a removable reference to that draft. Submitting embeds its repository,
number, title, canonical URL, and Markdown description in the Session input so
the provider can read the selected snapshot using the ordinary prompt path.

The textarea offers completions at the cursor for `@` files and Sessions, `$`
skills, and `/` commands at the start of a message. Selected file, Session, and
skill identities remain associated with their text and appear as removable
reference chips. Editing a selected token turns it back into ordinary text.
Enter used to confirm an input method candidate leaves the draft in the
composer. A subsequent Enter can accept a completion or send the draft.
References and attachments share prompt serialization before the durable input
is submitted, including on new-Session creation.

File search runs on the target daemon across all ordered captured Session
directories, or the Workspace directories for a draft. It searches paths with
bounded traversal, skips `.git`, Git-ignored paths and directory trees, and does
not follow symlinks. Non-Git directories remain searchable. A draft file reference
retains its directory position, observed source binding, and relative path. After
Session creation, resolution uses that position in the captured directories;
generated worktrees therefore receive their own file URI. A source-only file
missing from the generated checkout produces an explicit error. Changed source
bindings require reselection. File mentions are live `resource_link` blocks, not
uploads or content snapshots. Composition without a Workspace has no `@`
candidates and never searches the home directory implicitly.

Session mentions select other Sessions in the same Workspace, including archived
ones, and retain catalog-origin-qualified IDs. Resolution emits text identifying
the Session and instructing the provider to inspect `deskfleet_session`, then read
the latest 100 recorded events with `deskfleet_session_history` using the current
snapshot's `session.lastEventSeq`. It does not copy a conversation or resume the target.
This requires the built-in MCP server and an authenticated user; the existing
Workspace delegation is unchanged. When that capability is unavailable, Session
search returns no candidates while file search remains available; resolving a
selected Session reference still fails. Existing Sessions use their initiating
actor's MCP delegation; drafts use the current viewer's identity for creation.
Team-wide and cross-machine references
are outside this scope.

The `/` catalog comes from ACP `available_commands_update`, including descriptions
and argument hints. Draft discovery reuses the configuration probe, and live
updates replace the catalog. Journal replay retains the latest catalog from the
current provider run; a new run clears old commands until it advertises its own.
Discovery can wait briefly for the initial notification without resuming a
stopped conversation. Slash commands are ordinary prompt text and enter the
backlog for a new turn, including when typed manually; they are not steered into
the current turn.

The `$` menu uses the same provider-advertised catalog. Codex's `$name` entries,
Pi and Oh My Pi's `skill:name` entries, and Claude entries with explicit skill
metadata are recognized as skills. Submission uses the provider's native
invocation spelling; Pi, Oh My Pi, and Claude skills use slash invocations at
the start of the message and enter the backlog. Other advertised commands remain
in `/`. The daemon does not scan skill directories or infer universal skill
invocation semantics.

The daemon's `agent/composer-references.ts` owns file/Session discovery and
resolution; `agent/composer-commands.ts` owns the initial command-notification
wait. Shared `composer-mentions.ts` and `composer-prompt.ts` own token
identities and prompt assembly. Both reference RPCs require `agent:execute` on the authenticated Agent
peer, return reference metadata rather than file contents, and do not write the
journal. Provider prompts retain the existing submission and delivery audit.

## Backlog, steering, and cancellation

Ordinary messages enter a shared backlog ordered by acceptance sequence. An idle,
running Session takes its oldest pending input. During an active turn, the
composer follows the running-turn send setting in `Settings -> Preferences -> Input`.
The default is `Add to backlog`. When a client selects `Steer now` and the
provider supports steering, the composer steers the active turn directly. Slash
commands and unsupported providers always enter the backlog. Any authorized
client can steer or withdraw a pending candidate in the backlog. A confirmed
failed candidate offers an explicit retry. Failed and uncertain inputs never
auto-retry.

Submission returns a durable receipt with `operationId`, command ID, input ID,
and Session ID. This receipt is distinct from the provider's `session/prompt`
response, which arrives only when the turn finishes. The facade does not expose
`session/prompt` to the composer; it uses the input extensions to preserve queue
and steering semantics.

A selected candidate keeps its original content and author. Steering records the
selecting actor and observed turn, claims the input, and reserves dispatch while
the provider answers. Competing delivery attempts fail and leave the unconsumed
input available for explicit retry.

### Strict steering boundary

Project conversations can pass `requireUnshared: true` to `_deskfleet/turn/cancel`.
The daemon verifies the named turn inside the journal transaction and rejects
this request if another input is joining or already shares that turn. Clients
stopping an explicitly selected whole turn omit the flag. A steer arriving
after cancellation starts uses the existing next-turn fallback.

The pinned `@agentclientprotocol/codex-acp` 2.3.0 package has a repository patch
for strict steering. The bundled `@agentclientprotocol/claude-agent-acp` 0.116.0
already implements the same idle behavior; its patch advertises that support.
Both advertise `_meta.steering.supported` and
`_meta.steering.supportsPromptRequired`. The request is `_session/steering` with
`_meta.steering.idleBehavior: "promptRequired"`; DeskFleet also includes its
delivery command ID under `_meta.deskfleet`.

The Antigravity wrapper advertises this steering capability for `agy acp`.
When a turn is active, the wrapper sends another `session/prompt` and merges
token usage across the turn. When no turn is active, the wrapper returns
`inactive` without calling `agy acp`.

The adapter returns `injected` if it accepted the input into the active turn.
If the turn ended before injection, it returns `promptRequired` without starting
an internal prompt. The daemon then waits for the old prompt's completion and
starts a normal, tracked `session/prompt` with the steering input. This preserves
stream attribution and the final prompt outcome, including inline commands and
adapter follow-up work. Backlog dispatch stays reserved across that boundary.
An already-replaced observed turn is a stale target and is not steered.

The upstream fallback's `startedNewTurn` acknowledgement hides the final prompt
response, so it is not used. Generic failures or lost steering responses do not
prove non-delivery: mark them `uncertain`. Advertise steering only when the
strict capability is negotiated. The patch and active/idle/turn-ending cases are
covered by provider tests against the installed adapter implementation.

The timeline shows normal prompts as **In progress** until completion and steering
inputs as **Sending** until acknowledged. Unknown outcomes stay visible for
inspection and are not automatically retried.

Cancellation names a specific `turnId`. An active target becomes `cancelling`;
provider completion supplies its final state. A completed target is an audited
no-op. Recheck the active turn after asynchronous work so a late cancellation
cannot cancel the next turn or its approvals. Withdrawal affects only the named
input. Stopping a provider retains pending backlog until the next request.

A new or retried message to a stopped, interrupted, or failed agent resumes it;
archived Sessions require explicit restoration before this path.
Successful startup then drains the backlog in acceptance order. The UI shows no
stopped or resume state. A provider that cannot resume its saved conversation
rejects the message instead of queueing it, and the UI explains that a new
Session is needed. A startup failure is recorded on the run and Session, keeps
the message queued, and is retried by the next request.

## Shared permissions

Persist each request with a stable permission ID before showing it. All attached
clients see the same options. The first valid decision wins; later decisions
return that outcome and retain their own command audit. Only the winning commit
invokes the live provider callback.

Each viewer also receives standard `session/request_permission` with a
connection-local RPC ID and the durable permission ID in `_meta.deskfleet`.
The UI records a button click through `_deskfleet/permission/respond`; a mirrored
resolution merely closes its outstanding fan-out with `cancelled`, so spectators
are not recorded as making a decision. Standard selected responses are also
supported and yield `_deskfleet/permission/receipt` notifications.

The composer's YOLO toggle requires confirmation before activation, warning that
the Session will approve Agent permission requests automatically, including
requests already pending. Requests marked `_meta["deskfleet/requireManualApproval"]`
remain pending for an explicit response, including Windows DSH sandbox repair.
Enabling YOLO persists the flag and
authorizing actor on the Session via `_deskfleet/session/create` or
`_deskfleet/session/yolo` so it remains active across connected and
disconnected clients. The daemon immediately approves eligible pending requests and
subsequent `session/request_permission` calls by selecting the offered
`allow_once` option, falling back to `allow_always`, attributed to the
authorizing actor. Cancelling the confirmation leaves YOLO disabled; turning it
off takes effect without another confirmation and leaves future requests for
manual approval.

The service broadcasts resolution and the deciding actor. `$/cancel_request`
closes obsolete fan-outs. Disconnects and RPC errors leave the shared request
pending until an approver responds, the turn ends, or the provider cancels it.

## User questions

Managed providers receive the ACP `elicitation.form` and `elicitation.url` capabilities and send
`elicitation/create` requests for structured user input. Codex maps its
`request_user_input` tool to this interface. The daemon accepts session-scoped
forms and URL requests; request-scoped elicitation is not supported. Direct CLI
invocations without an input callback do not advertise elicitation support and do
not register vendor question methods.

Cursor's `cursor/ask_question` and Grok's `x.ai/ask_user_question` and
`_x.ai/ask_user_question` are translated into that form when the callback is
installed. Cursor's documented request has no session id, so the question is
scoped to the session this connection most recently opened or prompted. An
answered form becomes Cursor's nested `{ outcome: { outcome: "answered", answers } }`
result, using option ids, or Grok's `{ outcome: "accepted", answers }` map of
question text to selected labels. Decline is Cursor `skipped` and Grok
`cancelled`; cancel is `cancelled` for both. Grok's plan interviews also offer
`chat_about_this` and `skip_interview` as explicit actions. They carry no form
answers, are validated only for a plan interview, and use the same shared,
audited elicitation decision path.

Cursor's `cursor/create_plan` uses the same elicitation persistence and
`_deskfleet/elicitation/respond` path. The request carries the plan markdown and
todos in `_meta.deskfleet.cursorPlan` so the desktop can render an approval card
instead of a question form. Accept maps to `{ outcome: { outcome: "accepted" } }`,
decline to `rejected`, and cancel to `cancelled`. A request that
cannot be shown is cancelled rather than left unanswered.

Each request is persisted with a durable elicitation ID, its provider run and
turn, and its original form schema before clients see it. Snapshots and
`elicitation` journal events carry the shared state. The desktop renders questions
inline, including choices and their descriptions, free text, optional additional
answers, and the primitive fields supported by ACP forms. Secret fields use
masked inputs and are redacted from persisted answers and command audit.

Clients submit through `_deskfleet/elicitation/respond` with an operation ID and
an ACP response (`accept` with content, `decline`, or `cancel`). The daemon
validates accepted answers against the requested schema. The first valid
decision wins and invokes the provider callback only after commit; later
responses return the recorded outcome. Reconnecting or navigating away leaves
the question pending. A provider cancellation or timeout, turn completion, or
provider loss closes unanswered forms; daemon restart cancels requests whose
provider callbacks no longer exist.

URL requests display the provider's message and destination host, with an explicit
HTTP(S) link that opens the system browser in the desktop app. Opening the link
records consent (`accept` without content); it does not imply that the external
flow finished. The UI shows a waiting state until the provider sends
`elicitation/complete`. A separate durable `completedAt` timestamp preserves that
distinction across viewers and reconnects. Completion can race with consent or
turn completion; it is matched to the same live provider generation and URL
elicitation ID. Unknown, duplicate, or stale completions have no effect.
Decline and cancel close the request without completing the external flow.

## Provider filesystem callbacks

The ACP client advertises and implements `fs/read_text_file` and
`fs/write_text_file` using the executing machine's filesystem. Paths must be
absolute, and requests must name the Session active on that provider connection.
Callbacks during new, fork, and resume setup are bound to the Session being
opened; unrelated Session IDs and closed connections cannot use those callbacks.
These checks establish Session ownership, not a filesystem sandbox for the agent.

Reads return UTF-8 text and support ACP's one-based `line` and optional `limit`,
preserving line endings. Writes replace UTF-8 content and create missing parent
directories. Filesystem failures return request errors without terminating the
provider connection. These callbacks do not allocate TerminalSessions.

Managed Sessions also provide ACP v1 `terminal/*` callbacks through the executing
daemon's terminal service. Commands are owned by the Session's Worktree and are
read-only to human viewers, with a distinct Agent icon in tool calls and terminal
tabs. Handles are bound to the active provider Session, and provider shutdown
stops outstanding commands while retaining their output. See
[ACP command terminals](terminals.md#acp-command-terminals) for lifecycle and
output retention semantics.

## ACP message transport

Each client initializes an independent, reliable, ordered JSON-RPC connection,
multiplexing its Session subscriptions. Remote connections use the
`deskfleet-acp` DataChannel. Electron connections to the registered local machine
use the [direct message channel](architecture.md#local-message-channel)
without constructing a WebRTC peer. Both expose the same DataChannel-compatible
message, lifecycle, and buffering surface to `AgentClient`.
The daemon terminates that connection and owns the separate ACP SDK connection
to each provider. RPC IDs are never forwarded between viewers and providers.
`PROTOCOL_VERSION` remains `1` while contracts are provisional.

The wire format is UTF-8 NDJSON in binary chunks, at most 16 KiB per chunk (or the
browser's negotiated SCTP limit when lower for WebRTC). Chunks are not JSON
boundaries.
Readers reconstruct split JSON and Unicode; writers finish a message before
starting another. A reconstructed message has a 32 MiB limit, advertised at
initialization. Viewer queues and outstanding requests are bounded. Each viewer's
writer awaits transport capacity independently of the provider and other viewers.
Reconnection reads SQLite again.

The receive loop dispatches requests concurrently instead of waiting for one
request to finish before accepting approvals and cancellation. Authentication is
bound to the connection's verified grant; a channel label is not authorization.
The local adapter carries the same ACP messages through Electron's
narrow IPC bridge and the daemon's existing dispatcher. It preserves actor and
action checks, expiry/revocation, framing, backpressure, concurrent request
dispatch, and journal replay. It does not introduce another conversation API or
use discovery credentials as Team authorization. Main claims a one-use secret
from a centrally authorized local grant bound to the selected server, Team,
Machine, and catalog origin. The host routes the claim to that registration;
the renderer never receives the secret.
Local binary frames share a bounded delivery window. The owning renderer's ACKs
replenish that window as it processes incoming messages.

The Agent channel collects outgoing NDJSON bytes until the next event-loop turn
and packs queued messages into frames of at most 16 KiB. A frame may contain
several messages or a fragment of one. Each sender on Mux reserves the
17-byte frame header, leaving 16,367 bytes per full chunk. The writer drains
interactive replies and live notifications ahead of waiting history pages,
always finishing an in-progress NDJSON line before switching queues.
The client starts a
60-second RPC response deadline after submitting the full request to the
channel. A late reply expires only that request. A timed-out initialization
requires a fresh channel for the next handshake.

| Operation | Contract |
| --- | --- |
| `initialize` | Negotiate protocol, facade capabilities, byte limit, and catalog identity |
| `_deskfleet/session/list` | Read persisted Session summaries |
| `_deskfleet/agent/configuration` | Discover provider configuration and advertised commands/skills for a draft in the Workspace's default directory, or home without a Workspace |
| `_deskfleet/composer/references` | Search file or same-Workspace Session metadata for the current compose context; requires `agent:execute` |
| `_deskfleet/composer/resolve` | Resolve selected references into prompt blocks against the receiving Session's captured context; requires `agent:execute` |
| `_deskfleet/session/create` | Idempotently create a worktree or directory Session with a configured provider ID, apply optional model/reasoning/mode selections (or `readOnly: true`, which strips inherited write modes and clamps startup mode to an advertised read-only or non-auto-write default execution mode while keeping ordinary `yolo` inheritance unchanged), and start it (or return the initial `provisioning` snapshot immediately when `deferStartup: true` while setup and startup proceed asynchronously); return snapshot |
| `_deskfleet/session/fork` | Idempotently fork an idle Session's conversation into a new worktree or directory Session under the same Workspace and provider; return the child snapshot |
| `_deskfleet/session/configuration` | Read the Session's confirmed configuration and advertised commands/skills |
| `_deskfleet/session/configure` | Audit and apply model/reasoning/mode changes to a Session without changing its provider |
| `_deskfleet/session/switch-agent` | Audit and replace a ready, idle Session's Agent, clear its provider conversation, and start the replacement; clients confirm the cache/context loss first |
| `_deskfleet/session/subscribe` | Attach and return a snapshot with the `session.lastEventSeq` watermark. The `historyRestore` capability allows gzip responses. The `historyRanges` capability allows viewers to request `compact: true`. |
| `_deskfleet/session/unsubscribe` | Release this channel's subscription for `sessionId` (cancelling its mirrored permission callbacks and detaching subscriber presence), or with `mode: "transcript"` stop `acp`, preview, and live forwarding while retaining control updates and attachment until pending work finishes. |
| `_deskfleet/session/history` | Page events after a sequence. Defaults to 100 events and accepts up to 1,000. Continue from the final sequence, even on a short page. Optional `pageBytes` targets the UTF-8 NDJSON size before compression. The first event can exceed this target within the hard message limit. With `tail: true` the range ends at a known snapshot sequence (`afterSeq + limit`) and the server returns an ascending suffix. Viewer reads set `contentPage: 0` and can request a subsequent zero-based part with `limit: 1`. With `responseEncoding: "gzip"`, either read may return `{ encoding: "gzip", data }` with base64-encoded gzip JSON when smaller. |
| `_deskfleet/session/verify-history` | Older viewers can check a prefix digest through `throughSeq` in the authorized Session. Requires `agent:read` and returns a boolean. Current viewers do not call this method. |
| `_deskfleet/session/read` | A person acknowledges shared history through an observed `throughSeq` with an operation ID. Requires `agent:read` on peers and returns `{session}` |
| `_deskfleet/session/unread` | A person rewinds the shared read watermark to just before the latest completion with an operation ID. Requires `agent:read` on peers and returns `{session}` |
| `_deskfleet/git/status` | Inspect the Session's captured checkouts, branch/HEAD, and staged/unstaged/untracked files |
| `_deskfleet/git/diff` | Read one changed file's patch by Session, repository, relative path, and change kind; optional `ignoreWhitespace` applies `git diff -w`, and `includeContext` adds before/after text (`oldContent`/`newContent`) for hunk context expansion |
| `_deskfleet/input/submit` | Persist prompt content (`text`, `image`, inline text `resource`, and `resource_link` blocks, with at least one non-empty text or text-resource block) with operation ID and backlog/steer intent |
| `_deskfleet/input/steer` | Claim a candidate and steer toward the observed turn |
| `_deskfleet/input/retry` | Make a confirmed failed input pending again |
| `_deskfleet/input/withdraw` | Withdraw a pending or confirmed failed input |
| `_deskfleet/turn/cancel` | Cancel only the named execution turn |
| `_deskfleet/permission/respond` | Audit an offered permission decision |
| `_deskfleet/elicitation/respond` | Validate and audit an answer or dismissal of a shared user question |
| `_deskfleet/session/event` | Deliver committed domain and original ACP events |
| `_deskfleet/session/preview` | Display uncommitted text with a transient stream ID, durable base sequence, and chunk offsets |
| `_deskfleet/session/live` | Deliver transient provider authentication status and user notices; never append them to conversation history |
| `_deskfleet/command/get` | Read the receipt/outcome after response loss |
| `_deskfleet/session/resume`, `/stop` | Explicit provider lifecycle operations; input submission also resumes |
| `_deskfleet/session/archive`, `/restore` | Reclaim or recreate generated checkouts, preserve history and return `{session}`. Require an online daemon |
| `_deskfleet/session/delete` | Delete local Session records and owned resources, including retained worktree refs. The archived Sessions page prompts for confirmation. |
| `_deskfleet/session/rename` | Rename an active or archived Session through management RPC or ACP, preserve execution and return `{session}` with its customized title |

Conversation ACP notifications, including provider Session IDs, are carried in
journal events and projected once by the renderer. Mode metadata is normalized as
described below. The facade advertises only supported
methods. Managed creation may omit a Workspace; directory context then uses the home
directory as `cwd`. Otherwise a Workspace's directories determine `cwd`.

Managed providers opt into boolean configuration, structured plans, compaction,
notices, and subagent updates. A known provider Session can announce a child with
`subagent_update` before that child's callbacks or updates arrive. Ownership stays
within the same provider connection and run; unknown or reassigned children are
rejected. Child provider IDs remain distinct from DeskFleet Session IDs and do
not allocate new Workspace or Worktree resources. Child events keep their
original provider IDs in the owning DeskFleet Session's journal, with a daemon
marker identifying descendant notifications. Child configuration, commands,
titles, and usage cannot replace the root Session's controls or metadata.
The renderer nests child activity and session messages under the owning child;
tools and message IDs are scoped by provider Session and run. Child filesystem,
terminal, permission, and elicitation callbacks use that same ownership check.
During `session/load`, historical conversation and child catalog updates are
suppressed before live ownership checks. Child declarations restore only ancestry
that connects to the loaded root, without adding journal events. This allows
out-of-order history while retaining strict scope checks for subsequent live
callbacks; repeated loads do not duplicate child cards.

`plan_update` and `plan_removed` maintain plans by provider plan ID, including
item, Markdown, and file-reference content. The original `plan` update remains supported.
`compaction_update` and `compaction_summary_chunk` retain compaction status and
summary content by compaction ID. These are journal projections and survive
viewer replay and conversation forks.

`_auth/status_update` and `notice` use the separate live channel. Authentication
exposes only the provider's display identity fields; the current status is
replayed to newly subscribed viewers, including an explicit cleared status when
no identity remains, and cleared when its run stops. Notices are
live, dismissible hints and are not replayed to later subscribers. Neither kind
enters the journal, central history synchronization, or browser conversation
cache. Disconnect clears the viewer's live state.

Git reads require a ready Session and resolve its owned Worktree through the
catalog, including captured paths for directory Sessions. They do not accept
caller-supplied working directories, start a provider, require an operation ID,
or append journal events. Repository IDs select only checkouts resolved from
that Session's paths. Diffs distinguish index changes from working-tree changes
and include untracked file previews. Binary files and truncated patches are
reported explicitly. Checkout errors do not hide healthy checkout results.

### Model, reasoning, and mode configuration

The composer's menu has Agent, Model, Reasoning, and Mode submenus. A draft can select
any provider configured on its machine; an existing Session keeps its saved
provider identity until a user confirms an Agent switch. Users can change the
model between turns in the same Session;
the conversation and provider identity remain unchanged. Available models,
efforts, and modes come from that provider's ACP select options, including
grouped options. Mode names and descriptions retain the provider's wording:
they can describe permission policies or workflows such as Plan, and are not
mapped onto a shared permission scale. A provider that offers no mode choices
has no selectable modes.

Each Team registration warms draft model catalogs in the background at startup,
after provider settings change, and for new or moved Workspace directories.
Discovery visits each configured provider in the home directory and each
Workspace's default directory. Temporary ACP sessions use existing credentials
and empty MCP server lists. They never prompt, log in, or allocate a managed
Session or Worktree. Startup proceeds independently.

The daemon keys each catalog by provider, adapter, launch settings, Workspace
ID, and resolved directory. It saves the default options and up to 64 confirmed
model variations under a digest of that key in the registration directory.
Files are replaced atomically and limited to 512 KiB each and 128 per
registration. The projection excludes raw launch settings, ACP extensions,
commands, and skills. Missing, malformed, or oversized files fall back to live
discovery. A saved catalog can supply a display preview only. Configuration
validation, including permission defaults, requires a live discovery result.

Discovery publishes the initial options as soon as ACP opens the session.
Only command consumers wait for command discovery. Warmup restores and checks
the default configuration before trying each alternative model, records its
confirmed dependent options, and closes the process. Two contexts warm at a
time with a two-minute budget each. Other selections use a private foreground
probe that restores the draft's confirmed choices. The in-memory graph retains
up to 256 configurations and 4,096 transitions per context, then keeps up to
32 recent exact requests. Separate drafts never share mutable ACP state.

Successful warmups renew after six hours. Failures retry after 30 seconds with
exponential backoff capped at 30 minutes. A matching directory Session can
report a changed model list on open, resume, or `config_option_update`. This
triggers fresh discovery. The Session's own selections never become draft
defaults. Changes outside the daemon can go unnoticed until the next signal,
scheduled refresh, or explicit reload.

Draft menus request `cache: true`, `includeMatrix: false`, and `preview: true`
through the existing local or remote configuration route. A `selectionPending`
reply exposes model choices while a regular read confirms the draft. A
`stale` preview can predate the requested model. The client waits for fresh
confirmation before reporting its removal and preserves the user's preference
until a replacement is chosen. A machine runtime reuses an exact confirmed
selection for up to one minute within its Workspace and provider revision.
Reopening an expired draft menu rechecks it in the background. Existing Session
configuration writes still wait for the live provider's response.

The configuration API also retains caller-scoped `probeId` sessions for direct
clients that do not request the cache. Their keys include the verified user and
login session, provider, Workspace directory, and launch settings. Requests
without a probe ID or cache flag remain one-shot discoveries.

The same menu exposes every additional advertised select or boolean option,
retaining the provider's name, description, category, and option groups. This
includes collaboration mode, Fast mode, Ultracode, or an agent profile when the
provider offers them. Categories help place the common controls; unknown or
missing categories do not hide an option. Discovery and managed connections
advertise boolean configuration support; a boolean setter sends a boolean value
with ACP's `type: "boolean"` discriminator.

`configOptions` carries the full confirmed catalog. Creation, configuration, and
scheduled-task selections may supply `configValues`, a map of provider config
IDs to strings or booleans, alongside the common model/reasoning/mode aliases.
The daemon checks each value against the latest returned catalog, applies the
common controls first, then the other selected values, and retains the provider's
confirmed response. Supplying the same option through an alias and its config ID
is rejected. Draft probe replacement, resume, and fork restore these selections,
including explicit `false` values. An explicit model replacement accepts that
model's dependent defaults instead of restoring obsolete extra options.

An existing Session switches Agents only when a user confirms the change. The
composer warns that the replacement Agent starts a new conversation: its prompt
cache cannot be reused and earlier context is not transferred, while DeskFleet
keeps the existing transcript for display. A switch requires a ready Session
between turns with no pending approvals or questions. The daemon stops the
current provider, clears `providerSessionId` and capabilities, records
`configurationSinceSeq`, and starts the replacement. Model, reasoning, mode,
additional option, and command choices recorded before that sequence belong to
the previous Agent and are not reapplied.

Public provider metadata includes a random registry revision that changes only
when settings change or the daemon reloads them. The UI uses that revision to
invalidate cached selections. Ordinary catalog and history notifications
retain unchanged contexts. Provider edits cancel the old generation and clear
its disk cache before warming new settings. Commands and skills remain
Workspace-specific. Moving a Workspace's primary directory cancels its old
discovery and invalidates pending client replies. Explicit reload replaces
that provider's catalog for the current Workspace.
The revision is not derived from credentials or environment values.

Uncached changes on one draft run sequentially. The model picker can show a pending model
while the provider confirms its dependent effort and mode options; sending a
prompt and editing dependent choices wait for confirmation. Rapid model choices
keep only the latest queued change. Failed changes retain the UI's last confirmed
choices and discard the probe, so partial provider mutations cannot leak into a
retry. An explicit reload discovers the provider's current defaults.

The composer releases its probe on unmount or context/settings changes, using
the same configuration method with `release: true` (which returns `null`). A
pending request settles before that release is sent, avoiding a late request
reopening a retired probe. The daemon closes probes after 60 seconds idle, replaces
them after five minutes, and limits retained/closing probes to eight per machine.
If a retained probe expired, an edit's `restore` selection seeds the new session
from the last confirmed choices before applying the edit. The provider still
validates those choices and reports any unsupported value; reload clears them.
Each request retains the 45-second deadline. Provider settings changes and daemon
shutdown close probes; a changed Workspace directory replaces its probe on the
next request. Launch settings and environment values stay outside the
configuration response and journal.

For agents that advertise ACP `modes` separately from configuration options, the
stdio transport presents that catalog as a mode select option and routes changes
through `session/set_mode`. A native mode configuration option takes precedence.
`current_mode_update` notifications update the same confirmed configuration used
by attached clients and resume. Normalized mode metadata retains its native setter
identity when a resumed process omits the catalog. No catalog is inferred from a
provider's name.

Provider capabilities determine which controls are available:

| Provider | Native modes | Model changes within a Session |
| --- | --- | --- |
| Codex | The bundled adapter offers Read-only, Workspace access, Auto review (Approve for Me), and Full access through its mode option. | Uses the advertised model option. |
| Claude Code | The bundled adapter offers Manual, Accept edits, Plan, Auto, and Bypass permissions where available. Auto can fall back for an unsupported model. | Uses the advertised model option; the returned configuration can also change the effective mode. |
| Cursor | Uses advertised ACP modes, including its documented Agent, Plan, and Ask workflows. These are not its Auto-review permission setting. | Uses model choices advertised by the installed CLI. Initialization requests parameterized model options so reasoning effort is separate from fast variants. Available choices depend on that CLI version. |
| Grok | Current upstream session setup advertises no mode catalog. Its startup Auto/YOLO settings are not exposed as a Session mode selector. Reasoning levels carried beside the model are not Session modes. | Model and reasoning options support changes. A model that does not advertise adjustable effort leaves the reasoning control unavailable. |
| Pi Coding Agent | Thinking levels are reasoning choices, not permission modes. | The bundled adapter advertises model and thinking-level configuration options and supports changing both. |
| Oh My Pi | Advertises Default and Plan modes when plan mode is enabled. | Uses the native ACP model and thinking-level configuration options. |

These are integration observations, not hardcoded option lists. See
[Codex permission modes](https://learn.chatgpt.com/docs/permission-modes),
[Claude Code permission modes](https://code.claude.com/docs/en/permission-modes),
[Cursor ACP](https://cursor.com/docs/cli/acp), Cursor's
[model configuration and variant limitations](https://forum.cursor.com/t/cursor-cli-acp-reports-grok-4-6-fast-despite-explicitly-selecting-the-listed-non-fast-model/174835/5)
and [Auto-review limitation](https://forum.cursor.com/t/acp-agent-doesnt-use-auto-review/171082),
and Grok's [session setup](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/mvp_agent/session_setup.rs)
and [configuration handler](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/handlers/config_option.rs).

Cursor initialization advertises `clientCapabilities._meta.parameterizedModelPicker`.
When the CLI honors it, reasoning effort is a `thought_level` option and changes
with `session/set_config_option`. Fast remains a model setting. Grok uses that
same option when it advertises one (`reasoning_effort`, `effort`,
`thinking_intensity`, or `thinking_level`, with or without `thought_level`).
Older Grok sessions omit config options and report levels on
`models.availableModels` (`supportsReasoningEffort` and `reasoningEfforts`, or
the thinking-intensity aliases) or on `x.ai/sessionConfig` rows whose category
is `mode`. DeskFleet projects those levels into the reasoning control. A
projected effort change calls `session/set_mode`; a projected model change
calls `session/set_model`. Those metadata rows are not permission modes. An
advertised reasoning option that already uses category `mode` is presented as
`thought_level` and still changes with `session/set_config_option`, so it does
not hide a real permission mode. An
explicit `supportsReasoningEffort: false`, or an empty effort list, leaves the
control unavailable instead of reusing a stale catalog.

New Session commands carry optional model, reasoning, mode, and `readOnly`
selections. Startup applies the model first, then an effort and mode supported
by that model, before draining the backlog. When `readOnly` is set without an
explicit `mode`, startup clamps the provider's mode to an advertised read-only
option (or a non-auto-write default mode when the provider's current default
auto-approves writes) before draining the backlog; `readOnly` does not override
the Session's `yolo` auto-approval setting.
Confirmed configuration is retained as ACP `config_option_update`
events and restored when the provider resumes. Until initial configuration
succeeds, ordinary startup retries retain the choices from the create command.
When an ACP response omits its optional configuration list, startup uses options
received while opening the provider session or the last confirmed catalog. Saved
values are reapplied to the provider rather than assumed to describe its current
state. An explicitly empty list remains authoritative; after a failed startup,
an empty cache still permits discovery of replacement choices. Discovered option
metadata is retained for an explicit replacement if startup again omits its list.

Reading configuration does not start or resume the managed Session. After a
failed startup, it offers the provider's available choices while retaining the
saved selection for display. If those choices are no longer in memory, a
temporary discovery session retrieves them without delivering queued inputs or
changing the saved configuration. An explicit replacement overrides the failing
selection during startup; choosing another model lets that model supply its
default reasoning effort unless the user also specifies an effort.

Mode changes use the provider's confirmed configuration, including any fallback
it applies for the selected model. Model changes in a running provider accept
the returned mode rather than reapplying the previous mode. A stopped Session
restores its saved mode along with its model when starting the next provider
process. A retained draft probe likewise accepts the provider's returned effort
and mode when changing models. ACP has no universal reset-to-default setter:
an explicit reload opens a new probe to retrieve fresh defaults.

Changing configuration is an audited, idempotent Session command; it resumes a
stopped provider if needed.
Changes require no active turn and pause backlog dispatch while the provider
confirms the options. Attached clients project the committed updates,
so a change from another client is reflected in an open selector.
Notifications received during startup configuration or an explicit change cannot
overwrite the confirmed response. A queued notification from before a newer
configuration operation is also discarded. Later unsolicited provider updates,
such as slash-command changes, remain visible and are saved for resume.

## Replay, recovery, and UI

Opened conversations remain visible during background resubscription. Only an
initial open without a snapshot shows the restoring indicator. Reading position
(including whether to follow the bottom) and manual response, activity, thought,
and tool disclosure choices live in the machine's UI store across route changes.
Search and preview deep links take precedence over a remembered reading position.

Signed-in machine runtimes also cache committed conversation snapshots and events
in IndexedDB, including in the PWA. Keys contain server, account, Team, Machine,
and Session identity. The browser-origin cache retains at most 30 conversations,
256 records and 32 MiB of estimated serialized content. Snapshot previews and
historical ranges have separate keys. Eviction removes least recently used
records. The version 3 upgrade discards disposable version 2 whole-history
previews. Preview writes are batched once per second, exclude uncommitted
streaming events, and coalesce superseded per-key updates in a bounded
background write queue. Preview and range reads run `readonly` transactions
directly without waiting behind yielding serializations, while pending
deletions cancel matching in-flight or queued writes and hide those keys from
concurrent reads. Storage failure falls back to memory and journal reads.

Disk history can supply a read-only preview while the viewer subscribes and
loads the recent tail from the daemon. Only committed events from the daemon
advance the live cursor or reconcile pending commands. On reconnect, an
unchanged in-memory cursor on a capable connection needs no empty page.

Committed history is append-only. Paging, search and print use the live
suffix for any overlap and can read older pages directly from IndexedDB.
The cache checks the Session ID and contiguous sequence numbers. Missing,
unreadable or incomplete ranges fall back to the daemon. Cached pages never
enter the live journal, even when the reader scrolls back to the latest turn.
Account changes clear the previous account's cache. Explicit deletion and
refreshed catalog membership remove deleted histories. The PWA still requires
an online sign-in and connection for mutations.

Subscribe installs an event buffer before reading the consistent snapshot. The
response precedes buffered/live events. The client uses `session.lastEventSeq`
as its snapshot watermark. The first read ends at this watermark, covering
up to 1,000 events with a 256 KiB wire target. It prefers the last three
completed turns and any active turn when a safe boundary exists. The daemon
can read backward from the checkpoint, including within a single long turn.
If the suffix contains only controls or a late delivery receipt, the viewer
can read preceding pages within the same range. It stops at the completed
turn's dispatch or acceptance, or at visible output for a running turn.
The backward pass has an eight-page limit and the same 2 MiB staging
budget. A failed optional page leaves the verified suffix readable.
When a turn's dispatch is outside the window, a receipt after its output
cannot start a duplicate response.
Only a consistent snapshot permits advancing past an unloaded prefix. The
remote preview uses a separate `preview=true` read that bounds the suffix
to 256 KiB of PostgreSQL event text per page. If a single oversized row
cannot fit, the preview requests its first display part. Previews never
advance the live cursor.
Compact snapshots keep turn metadata, the latest run, actionable inputs
and short labels for older or oversized delivered inputs. Viewer history
can return a `historyPart` with an index and count. Large bodies use
32 Ki UTF-16 code unit pages with surrogate pairs kept intact. Only a single
text block is displayed as plain text in an input. For structured bodies,
the daemon and offline reader sort JSON object keys by UTF-16 code units,
preserve array order and use ECMAScript number formatting. This keeps page
boundaries stable after PostgreSQL JSONB storage. Viewer tool titles keep up
to 1,024 UTF-16 code units without splitting surrogate pairs. For other ACP
updates shown as tool details, the title is the update name. Paging a body
replaces the previous part without changing the committed event.
Full snapshots and original event bodies remain available to other readers.

When the Machine is offline, Central applies a compact snapshot projection
and limits each requested viewer range in PostgreSQL. The snapshot can
lead the replicated events. Both previews and offline reads stop at the
earlier of the snapshot sequence and Central's contiguous event watermark.
The viewer keeps the snapshot sequence and follows the available tail so
reconnecting can catch up without a manual jump. The initial request
can return a suffix. Earlier ranges advance forward in contiguous order,
including one oversized event split into display pages. A page containing a
large control is display-only. A newer authoritative snapshot must cover
that sequence before the viewer can acknowledge the state change.

The live journal covers a contiguous suffix `(historyAfter, historySeq]`.
Live events beyond that suffix trigger gap recovery. Once the cursor is
established, events beyond a gap stay buffered until it closes. An outstanding
gap prevents writing the journal to the conversation cache. A cached
preview stops at the first missing event. A jump to the latest page and
forward paging at that gap share the live repair. If live events catch up
first, the reader can continue without waiting for the repair response.
Reading earlier events never replays command side effects. A read receipt
requires the displayed live suffix to cover the completion.

While a Machine Session pane is mounted, adjacent reads extend one contiguous
display range. Scrolling within one viewport of either end starts a read.
Short transcripts fill automatically, and wheel, keyboard and touch gestures
work even without a scrollbar. Each read covers up to six turns or 3,000
events, with up to two parallel requests targeting 256 KiB each. A long turn
can take several reads. Each adds the next adjacent events and keeps the
opposite end in place. At an edge, a whole page can join folded subagent
output without adding scrollable space. The pane yields to user input and
continues in the requested direction while the cursor advances and the
reader remains at that edge. Scrolling back through loaded rows reuses their DOM
and Markdown blocks. See
[Session layout and scrolling](conversation-performance.md#session-layout-and-scrolling).

Page assembly and projection yield between batches with a 4 ms target. The
reader rechecks the connection, request and joining event before publishing.
Reversing direction cancels an outstanding read. Commits and previews that
arrive during a prepend stay visible. Trimming the live journal leaves the
mounted transcript intact. If a new checkpoint skips a gap, the pane keeps
its committed range and can read forward to the new suffix. Jumping to the
latest message supersedes pending search or position restores. Explicit
jumps can start a different range. A failed lookup leaves both edges usable.

The 8 MiB serialized-event budget counts UTF-16 JSON for a 2 MiB live suffix,
a 2.25 MiB reader segment, 2 MiB of staging, two in-flight reads, volatile
previews and a display batch. Previously loaded pages in a mounted pane are
outside this budget. Memory for events, projections and DOM grows with the
history visited. The budget excludes snapshots, indexes and renderer overhead.
Each pane increments `AgentSessionView.readers` while mounted. Releasing
history cancels pending reads and trims the displayed range for reuse,
subject to the 24-turn and 2.25 MiB limits. The saved reading anchor can
load its turn again on return.

Up to two inactive Sessions share another 8 MiB of events. Eviction retains
pending actions, invalidates in-flight reads and calls
`_deskfleet/session/unsubscribe`. Idle evicted Sessions detach completely, while
Sessions with active turns, inputs, approvals, or questions switch to
`mode: "transcript"` (dropping `acp`, preview, and live traffic) until that work
settles and they detach completely. Reopening an evicted Session requires a new
subscription.

Search scans pages up to a fixed watermark and retains match locations. Selecting
a match or outline item loads its turn if needed. Once all pages are present,
search follows the loaded transcript directly. Ctrl/Cmd+P captures the streaming
preview when the scan starts and temporarily loads all committed pages through
that point. Printing shows all loaded rows, including those offscreen. Closing
the dialog restores the previous range and joins any contiguous live updates.
If the journal advanced beyond it, the reader can page forward across the gap.
The browser's synchronous print event alone can only render pages already present.

Remote Mux clients share a separate logical Agent stream for backfill with
independent flow control on the same peer. Direct channels keep one stream.
Pending permissions are reissued on attachment with changes during
the snapshot read accounted for. User questions are restored from the same
snapshot and event stream. Buttons depend on the current persisted request state.

After the authorized subscription response, the daemon also replays its current
uncommitted text tail through `_deskfleet/session/preview`. Each notification
contains `sessionId`, a transient `streamId`, the durable `baseSeq`, a zero-based
`offset`, and original event drafts. Live deltas extend that tail; replay starts
at offset zero. Viewers keep previews outside their durable event map and
watermarks, remove the corresponding preview chunks as committed events arrive,
and clear previews on disconnect. The next subscription supplies the current
tail, so a daemon restart cannot turn a lost preview into a stale history cursor
or a duplicate message. The protocol remains version 1.

Conversation text, thoughts, tool cards, plans, and turn outcomes are journal
projections rather than separate message tables. Use provider message IDs when
available; otherwise group consecutive same-role chunks within a turn by their
committed sequence. Entry IDs derive from the first event sequence, so replay
never depends on render timing. Apply tool patches by run/tool-call ID and their
field-presence semantics. Display submitted user content once by input ID and
ignore provider user-message echoes.

The renderer publishes text and preview arrivals together on a 33 ms display
timer; control events flush preceding arrivals immediately. Immutable journal
payloads stay outside deep Vue reactivity. The conversation projection retains
its event cursor and updates only affected entries, preserving completed entry
and response identities. Prepending an independent page can reuse the projected
suffix when its event identities and snapshot overrides still match. Cross-page
updates to the same provider entities, changes in pending input promotion and
large index merges take the ordered, time-sliced replay path. A changed snapshot
or a repair invalidates stale prepared work. The journal keeps a stable reactive
tail for usage and pending inputs as events arrive, even when the display also
contains older pages. Committed previews are promoted in place, so a persistence batch
split across several transport frames does not repeatedly replay history.

The renderer groups the output after each user message into a response. When no
turn is currently live, the earliest pending backlog input without an error is
promoted into the conversation timeline instead of remaining only in the queued
drawer, and worktree provisioning (`Preparing worktree…`), provider startup
(`Starting agent…`), or pre-step active turn state renders inline in the
conversation reply area rather than as a bottom status banner; stopping the Agent
during startup clears that inline status cleanly without unmounting the user
message bubble. A
finished turn ending with an assistant message folds its tool calls, thoughts,
and interim messages behind its duration and leaves that final message visible.
Without a final assistant message, the response stays expanded by default. If it
ends with a tool call, the final activity group and that tool's details also open
by default, so its result is visible without a click. Manual disclosure choices
take precedence. Answered permissions are shown on their tool call; only pending
ones offer choices.

The Session composer shows context utilization from the latest committed ACP
`usage_update` in its journal, with token counts and capacity in the details.
When that update includes cost, the details show the provider-reported cumulative
Session cost in its reported currency. Each update replaces the previous usage
snapshot; context can decrease after compaction, and costs are never summed.
Usage stays hidden until the provider reports it and is restored from journal
history when a viewer reconnects.

The shared renderer store survives route changes. It separates connection status
from Session/run/turn state and retains drafts during navigation. Response loss
leaves a visible operation with its original UUID; checking the result queries
the daemon instead of blindly submitting again. Receiving an accepted input
clears only the matching draft, preserving edits made while sending.
While resolving references, the Session holds the draft across composer
remounts. The pending operation takes over before that guard is released.
A late receipt check refreshes the Session only if it is still active.
It cannot select that Session or evict another reader's pending load.

The Changes tab reads live Git state through the same connection. Its polling
belongs to the visible panel and pauses when the window is hidden. After each
completed read it waits 1.5 seconds before refreshing status and the selected
file's diff; equal status letters or line counts do not suppress a content
refresh. Switching Sessions discards late results from the previous context.
Read failures retain the last result with an error until a successful refresh.
These snapshots are independent of the conversation journal and its cursors.

Daemon restart marks lost live runs/turns interrupted, outstanding dispatches
uncertain, and old permissions and user questions cancelled. Pending inputs remain queued until
the next message resumes the agent. SQLite commit and provider dispatch cannot be one transaction;
unknown delivery therefore cannot be automatically repeated. Viewer reconnect
only subscribes and replays: it never starts or resumes a provider.

Resume uses the saved provider Session ID and captured directories. Agents that
advertise `session/resume` continue with that method. Agents that instead
advertise `loadSession`, including Cursor CLI and Grok, continue with `session/load`.
That method replays the provider's history as session updates. DeskFleet already
keeps the journal, so it retains configuration updates from the replay and does
not record the rest. The stored `resume` capability means either method was
negotiated. Providers that advertise neither cannot resume.
Stop can close a connection while startup RPCs await;
resume waits for old shutdown/recovery, and old-generation callbacks cannot
interrupt the new run.

## Validation and remaining boundaries

`mise run check` covers native transaction constraints, daemon orchestration,
ACP provider fixtures and the installed steering patch, DataChannel framing and
backpressure, real native two-client WebRTC, and renderer interaction/projections.
`mise run desktop:smoke-agent` adds the production Electron renderer, real local
signaling/WebRTC, SQLite and managed Git worktrees with an injected provider.
The smoke covers creation, streaming, backlog/steering, shared approvals and user questions,
navigation, client replacement, live Git status and diff previews, and daemon
restart without using paid inference. File changes made outside the provider
also update an open diff when their status letters and line counts stay equal.

Remote account enrollment, scoped peer authorization, HTTPS cached history,
and central synchronization are subsequent work. Synchronization
will use qualified Session IDs and event watermarks; the executing daemon
remains the single journal writer.

The first backend release synchronizes Agent conversations, tool history, audit,
and archive/restore state to PostgreSQL. Archive preserves conversation/tool
content and audit locally and in central replicas while reclaiming generated
checkouts. User-facing deletion removes local Session records and owned resources.
Catalog synchronization publishes all remaining journal Session IDs, including
archived and unprovisioned Sessions. Central lists and summaries use that inventory
to exclude deleted Sessions even when their retained history is uploaded again.
Central content erasure remains separate work: it must remove conversation/tool
content and content-bearing audit parameters/results, retain metadata-only audit,
and prevent stale uploads from restoring that content. Local durable receipts
continue to serve the existing idempotency contract. See the
[backend implementation scope](backend.md) for the delivery plan.

### Remote history display

Remote clients request retained central history while attaching to the daemon.
The client assembles recent retained event pages and can display them before
the daemon journal arrives, retaining any live snapshot. This display does not advance the daemon
journal cursor. Daemon history and live events replace this temporary display
and remain authoritative, including for identical sequence numbers. Late
retained responses cannot overwrite a received daemon snapshot or journal.
A retained-history failure does not block
attachment; a failed attachment leaves already displayed history available.
Local message channels and offline retained-history reads keep their existing
single-source path. Source selection and catch-up state are internal; there is
no additional user-facing status.
