# Scheduled tasks and Agent MCP tools

Scheduled tasks belong to one enrolled Machine and one Workspace. The daemon
owns their timer, configuration, and recent execution records in
`<machine directory>/scheduled-tasks.json`. Electron and Web manage them through
the authenticated machine RPC API. Closing a window or disconnecting a viewer
does not stop the timer; quitting the hosting Electron application or stopping
the headless daemon does.

The daemon also publishes a public, read-only task snapshot to central PostgreSQL
on connection and after committed task changes. This snapshot supports Team-wide
search over task titles and prompts and lets clients inspect the last synchronized
task details while a Machine is offline. Editing and execution still require the
owning daemon. The snapshot excludes saved actor delegation and internal dispatch
operation IDs. Each publication replaces that Machine's task inventory, so deleted
tasks disappear after synchronization. Retries read the latest committed snapshot;
chat streaming does not repeatedly publish unchanged schedules.

## Targets and timing

A task contains a title, prompt, enabled state, optional YOLO flag, Workspace,
execution target, and trigger. A new-Session target captures the provider ID,
model/reasoning/mode selection, and directory or generated-worktree context.
Worktree targets accept an optional `baseBranch`. Saving validates the Workspace's
Git sources and the selected branch before scheduling. Each run resolves that
branch again using the Machine's local or remote-tracking refs. There is no
implicit fetch. An empty selection uses the current checkout's HEAD. An
existing-Session target retains that Session's provider and execution context.
Workspace is required, and cannot change after task creation. Removing a
Workspace requires removing its scheduled tasks first. Deleting a task retains
its existing Sessions, Worktrees, and history. Completed `target.kind === "new"`
runs archive their Session by default once the run finishes (and any hosted
report settles) when the worktree is clean, so capped Team active-session
quotas are not exhausted by repeated schedules. Set `archiveCompleted: false`
to keep those Sessions active. Existing-Session targets are never auto-archived.
Schedules with private Super Agent follow-up subscribers also keep Sessions
active so evidence remains readable.

YOLO is off by default and omitted from saved tasks that never enabled it, so
older `scheduled-tasks.json` files and clients that omit the field keep the
previous approval behavior. When enabled, a new-Session dispatch creates the
Session with YOLO; an existing-Session dispatch enables YOLO on that Session
before submitting the prompt and leaves it enabled afterward. YOLO never turns
off a Session that already has it. Older daemons that ignore unknown schedule
fields still accept create/update payloads that include `yolo`, and they keep
manual permission approval.

Triggers are manual, a minute interval, daily, or selected weekdays. Daily and
weekly triggers store an explicit IANA time zone and `HH:mm` wall time, so a
different viewer's clock does not move the schedule. A browser time control
that reports seconds is stored at minute precision. A nonexistent daylight
saving time is skipped; a repeated wall time uses its first occurrence only.
The UI shows the next occurrence and its time zone. Intervals advance from the
current dispatch time and do not replay a backlog of missed occurrences.

Missed-run policy is shared across daemon restart and late timer wakes (for
example after OS sleep). A due `nextRunAt` that is still inside the misfire
grace window (default five minutes, overridable by the scheduler) remains due
and is dispatched once. Past that window the occurrence is recorded as a
`skipped` history entry with an explicit missed-deadline error, `nextRunAt`
advances to the next future occurrence, and there is no catch-up burst. A late
wake inside the grace window still claims that one due occurrence and advances
normally. Pause disables automatic triggers; Run now can still execute a paused
or manual task. Switching a task's target withdraws any unstarted pending
scheduled input on previous target Sessions and, when confirmed in the editor,
cancels an active turn started by that task without affecting unrelated turns;
other edits affect future claims only. Changing model, mode, or other
configuration on a new-Session target counts as a target change for
`cancelPrevious`.

## Execution and recovery

The scheduler persists a claim and operation IDs before creating a Session or
submitting its prompt. It uses the same Session creation, captured directories,
configuration, input backlog, command audit, provider supervision, and approval
flow as an interactive user. Without YOLO it never answers a permission or user
question. With YOLO it relies on the Session's ordinary auto-approve path.
An existing Session receives an ordinary backlog input. If an earlier run on
the current target still has a pending or dispatching input or an active turn,
another occurrence is recorded as skipped rather than creating overlapping
scheduled work; an interrupted turn whose input ended in `uncertain` does not
block subsequent occurrences, and runs from a previous target never block a
newly selected target. New directory-context Sessions consult the shared
busy-directory conflict guard and MCP dispatch reservation before create,
and also treat sibling schedules that already claimed the same Workspace
(before their Session is busy) as conflicts. A manual Run now that collides with
a busy directory Session or in-flight create records a skipped conflict entry
(including late races after claim) instead of starting concurrent directory work
or marking the run failed. Automatic ticks defer the due occurrence when the
Workspace is busy — they leave `nextRunAt` unchanged, remember that deadline as a
directory hold, and check conflicts before misfire so a busy Workspace cannot
expire the occurrence as missed even after the grace window.
Deferred dues re-arm with backoff (instead of spinning every 10ms), including
when the same tick also claims unrelated work; journal reconcile clears that
backoff when a holding Session finishes so siblings retry promptly. A late MCP
reservation race on an automatic claim marks the claimed run skipped, restores
the due `nextRunAt` under a directory hold, and emits `run_skipped` so follow-up
does not keep a ghost `run_started`. If the schedule was paused, rescheduled, or
moved out of directory mode during dispatch, the newer timing takes precedence.
Manual Run now still records skipped
conflicts without clearing an automatic directory hold on the same `nextRunAt`.
Restart preserves a matching directory hold past grace so the held occurrence
stays eligible. Leaving directory mode (or rescheduling) drops the hold so
stale deadlines miss normally; directory→directory model/mode/provider edits
keep a matching hold. Tick passes stay non-blocking so unrelated schedules that
become due during a long ACP turn are not held past grace. While a tick pass is
active overlapping `tick()` callers await that pass (re-armed timers do not
start a second claim pass), and misfire grace for that pass is judged against
the observation clock at tick start so serial dispatch latency does not mark
later siblings as missed.
Once a Session finishes archiving, its retained inputs no longer block later
occurrences. Restoring it makes any still-pending input on the current target
count toward overlap again. A Session still closing during archive continues to
block dispatch.

Recent runs record claim/running/completed/failed/interrupted/skipped state,
timestamps, associated Session, input, and turn IDs, and errors. Completion follows
the journal's actual input/turn outcome, not just a successful RPC response.
The most recent 50 runs are retained. A run that is still blocking, or an
archived run whose pending input would block again after restore, is kept when
that cap would otherwise drop it. Provider removal, an archived target, failed
provisioning, and authorization failures appear in run history.

Restart recovery inspects durable command receipts and the recovered Agent
journal. It never automatically repeats an uncertain prompt submission.
Pending or uncertain inputs remain subject to the existing Session recovery
workflow. A failed authorization or dispatch advances the automatic schedule;
there is no hidden retry loop.

### Hosted Super Agent run reports

When a hosted Super Agent creates a new-worktree schedule, the authenticated
gateway binds the original conversation, login, user, target registration and
schedule ID. The scheduler receives an opaque subscription through the private
control socket. The public schedule exposes `reportsToChat`, the `notifyOn`
policy, the run's delivery status and its reported outcome. The private
binding and report text stay out of schedule snapshots.

By default (`every_run`), each eligible terminal run reports to that
conversation. With `exceptions_only`, a worker's explicit success is recorded
as `not_requested` without starting a hosted chat turn. Failures, blockers,
interruptions, skipped runs and unverified results still reach the chat.
Changing the policy only affects future runs. A worker may report
success, failure or a blocker in its final answer. Missing evidence leaves the
result unverified. A completed turn alone does not establish successful work.
Only a single-owner scheduled input can contribute final text. An unrelated
manual runner cannot send a report. Changing owners or moving to an existing
Session or shared directory disconnects the subscription.

The daemon freezes a bounded report before delivery and retries transient
failures on a separate sync lane, including after reconnect or restart. One
receipt per subscription, run and worker turn prevents duplicate delivery.
Explicitly retrying the input in a new turn supersedes the previous turn's
pending notification and can produce a new report. At most 2,000
pending reports per schedule can outlive the normal history window. Deleting
the schedule drops pending reports. Delivery requires current host consent,
registration access, the original active login and conversation, rollout and
credit allowance. A refused delivery is marked unavailable. Reports use the
automated worker channel and convey no new user instructions or permission.

## Authorization

Create/update stores the verified initiating user's identity, not a login
credential. Saving changes adopts the saving user's delegation. Run now uses
the requesting user; automatic execution uses the saved user. Before every
dispatch the machine authenticates to `/api/daemon/authorize-delegation`, which
checks that the user is still a member of that machine's Team. The machine
credential fixes the target; request arguments cannot choose another machine.
An expired login does not erase saved schedule intent, but membership removal
or machine revocation prevents new dispatch. Backend unavailability fails the
occurrence without granting offline authorization.

## Independent MCP server

`@deskfleet/mcp` implements the standard MCP stdio server independently of an
ACP provider. It accepts a tool dispatch callback when embedded as a library.
The standalone entry uses `DESKFLEET_MCP_ENDPOINT` and `DESKFLEET_MCP_TOKEN` to
reach the daemon's private loopback bridge. These values are issued for one
running Agent Session; neither is the local discovery token or a central login
credential.

The daemon injects its built-in `deskfleet` server through ACP `mcpServers` on
each managed Session creation or resume. Its executable entry is bundled into
the standalone Bun executable and Electron runtime as `--deskfleet-mcp`.
ACP requires stdio MCP support. Configuration probes do not receive execution
authority.

Each built-in grant binds the initiating user, machine, Workspace, and Session.
Calls recheck current Team membership and the issuing Session's active state.
Provider shutdown, failed startup, archive, and daemon shutdown retire the
grant. Tools expose the scoped catalog, Workspace creation (for machine-scoped
Sessions), public provider identities, provider model/configuration discovery
(`deskfleet_provider_configuration`), Session state/history/creation/prompting
(with configurable Agent provider and model/reasoning/mode/config options on
both creation and backlog prompt delivery), and schedule
list/create/update/delete/run operations. Workspace Sessions remain
isolated to their own Workspace by default; enabling **Allow Workspace sessions
to delegate across local Workspaces** (`allowLocalCrossWorkspace` in
`<host directory>/remote-agent-settings.json`, read live on every call) allows
them to inspect sibling local Workspaces and list, inspect, create, or prompt
Sessions in them while keeping Workspace creation and other machine-scoped
Sessions isolated. Machine-scoped Sessions can inspect all local
Workspaces, register new Workspaces, and inspect, create, or prompt Workspace
Sessions without seeing other machine-scoped Sessions. When the built-in
`deskfleet` server is attached and the provider supports system-prompt append
(including Antigravity's `_meta.antigravity.systemPrompt.append`), the daemon
appends concise instructions scoping DeskFleet MCP Session tools to task
orchestration rather than subagent scenarios, and directing the Agent to
inspect available providers and model parameters before selecting them.
Generated arguments cannot replace the actor or retrieve provider launch secrets. Child Sessions
created through `deskfleet_session_create` or `deskfleet_remote_session_create`
inherit YOLO permission auto-approval by default when the issuing Session has
YOLO enabled (passing `yolo: false` opts down to manual approval), and reject
`yolo: true` when the issuing Session is not YOLO. The separate
remote tools below extend discovery and operation to other machines without
expanding a Workspace Session's local delegation.

Local and remote Session create/send calls require a caller-generated UUID in
`requestId`. Save it before dispatch. When a receipt is lost, repeat the same
call with the original ID and arguments. A new instruction gets a new UUID even
when its text is identical. To replace an assignment, give its successor the
previous UUID in `supersedesRequestId`. A superseded worker's journal still
records what it did. When creation includes a prompt, the response also
includes `delegationReceipt.inputId` for the canonical input.

Use `deskfleet_session_ask` for a question that needs a specific answer. Supply
the target Session, the question and a request UUID. A remote target also
requires its Machine ID. The recipient calls `deskfleet_session_reply` with
the question ID and its answer. `deskfleet_session_waits` lists exchanges
for the calling conversation. An eligible owner can receive a result after its
initiating turn and client connection have ended.

## Cross-machine Agent access

In desktop **Preferences → This computer**, **Allow Super Agent to use this
computer** grants all hosted machine tools with one switch. Agents running on
other machines have separate switches for reading this computer, operating it,
forwarding loopback TCP ports, starting and messaging Sessions, and creating
Workspaces.
All switches default to off.

Headless operators can configure these switches with
`deskfleet-daemon settings set remoteAgents.<key> <true|false>` (for example,
`deskfleet-daemon settings set remoteAgents.allowSuperAgent true`) or edit
`<host directory>/remote-agent-settings.json` directly. A file containing
`{"allowSuperAgent": true}` enables hosted access. In an existing file, add that
field alongside the machine-agent preferences. The preferences apply across the
host's registrations. Every call stays within the initiating Session's Team and
backend.

The issuing daemon checks the active Session and its user's current membership,
then calls `/api/daemon/mcp` with its own machine credential. The backend repeats
membership checks for source and target, resolves the target's Team registration,
and forwards a dedicated management RPC with the verified source Machine and
Session. For hosted Super Agent calls, the backend identifies the source as
the Team's hosted Session and forwards the initiating user's identity.
The target validates this context and reads the current host preference.
These internal RPCs are absent from the public management method allowlist.
Machine discovery asks online targets for live consent with a five-second
deadline per target and omits offline, denying, or unresponsive machines. A slow
target does not discard other machines' responses. No synchronized history is
returned without a live target permission check. Calls cannot replace the
originating user or pass an arbitrary management method, executable, endpoint,
or credential.

| Tool | Permission for Agents on other machines | Result |
| --- | --- | --- |
| `deskfleet_remote_machines` | Read, operate, port forwarding, session, or workspace | Other online machines in the same Team and their current permissions |
| `deskfleet_remote_machine` | Read, session, or workspace | Catalog, Workspaces, directories, and public provider identities |
| `deskfleet_remote_provider_configuration` | Read or session | Available models, reasoning efforts, modes, and provider configuration options (optionally scoped to a Workspace or partial configuration) |
| `deskfleet_remote_sessions` | Read | Sessions, optionally filtered by Workspace |
| `deskfleet_remote_session` | Read | Session state and conversation snapshot |
| `deskfleet_remote_session_history` | Read | Recorded event pages, using `afterSeq` and a limit of 1–200 |
| `deskfleet_remote_session_create` | Session | Create a Session (in a Workspace or the remote home directory) with chosen provider/model configuration and optionally submit its initial prompt |
| `deskfleet_remote_session_send` | Session | Submit a backlog or steer prompt to a remote Session, optionally switching provider or updating model/configuration before backlog delivery |
| `deskfleet_remote_workspace_create` | Workspace | Register existing remote directories as a new Workspace |
| `deskfleet_remote_mcp_servers` | Read or operate | Enabled configured server IDs, names, and transports |
| `deskfleet_remote_mcp_tools` | Read or operate | MCP tool schemas, with cursor pagination |
| `deskfleet_remote_mcp_call` | Operate | The original MCP tool result, including content, structured content, and errors |
| `deskfleet_remote_files` | Read or operate | Directory listing (including home directory and filesystem roots) or file/directory stat |
| `deskfleet_remote_file_upload` | Operate | Upload a local file or directory to a destination directory on the target machine |
| `deskfleet_remote_file_download` | Read or operate | Download a remote file or directory into a local destination directory |
| `deskfleet_remote_file_copy` | Read or operate on the source and operate on the destination | Copy a file or directory between two other machines |
| `deskfleet_remote_port_forward` | Port forwarding | Bind a local TCP listener and connect it to a remote loopback service |
| `deskfleet_remote_port_forwards` | Issuing lease | List this Agent's active forwards |
| `deskfleet_remote_port_forward_stop` | Issuing lease | Release the specified listener and connections |

### Handing results to another Agent

For a build on Machine B and a test run on Machine C, the coordinator on
Machine A calls `deskfleet_remote_file_copy` with the two IDs returned by
`deskfleet_remote_machines`. Use absolute paths in each host's filesystem.

```json
{
  "sourceMachineId": "2",
  "sourcePath": "/build/output",
  "destinationMachineId": "3",
  "destinationDirectory": "/tests/incoming",
  "conflict": "rename"
}
```

On success, pass the returned `destinationPath` to the receiving Session in its
next prompt. The receiving host chooses the final path, including any rename.
The default `ask` reports a conflict. Use `skip` to leave an existing item alone
(check `skipped`), or `replace` to overwrite it. If A is one endpoint, use
`deskfleet_remote_file_upload` or `deskfleet_remote_file_download` with a single
`machineId`. All three operations use the [file transfer manager](files.md).
The daemon streams file chunks through the authenticated backend management
route. A remote copy passes through A in memory. The MCP result contains
metadata, so the Agent can hand off a path without including bytes in its prompt.
The local MCP gateway allows 15 minutes per transfer. Before the daemon
sends `commit`, closing the lease or disconnecting the caller cancels the
transfer and initiates cleanup. Once commit starts, the daemon waits for
the receiver's published path, skip decision or error. If the caller
disconnected before receiving that result, inspect the destination before
retrying.

For a live service on B, the Agent that needs the connection calls
`deskfleet_remote_port_forward` with B's `machineId` and `targetPort`. Use
`127.0.0.1` and the returned `localPort` on the caller's machine, then pass the
returned `id` to `deskfleet_remote_port_forward_stop`. See
[TCP forwarding](ports.md) for the independent host permission and lifetime.
File transfers and TCP listeners require a machine-hosted Agent. Hosted
coordinators can delegate these steps to a worker.

### Remote tool activity

Chat displays remote MCP calls as cards with the target's name from the current
Team directory (or its Machine ID when unavailable), the tool/action, and returned
image previews. Cards remain visible alongside the final reply, with raw call
details in a separate disclosure. AUV `invoke` receipts alone do not contain an
image; screenshots appear when an image-returning tool such as
`artifact_read_image` supplies the image content. Rendering never initiates another
remote operation or reads screenshot paths from the source Agent's machine.

Tool discovery and execution create a request-owned MCP connection on the target
using its saved stdio or HTTP settings. For HTTP servers in automatic protocol
mode, the target probes Streamable HTTP first and falls back to legacy SSE on
non-auth 4xx/501 protocol errors (or tries its cached SSE detection first and
falls back to Streamable HTTP if the server upgraded), persisting the detected
protocol without bumping the settings revision. Stdio starts in the host
directory. Launch environment and HTTP headers stay on that target. Every tool
call requires operate permission, regardless of the server's `readOnlyHint`.
Consent and server configuration are rechecked after initialization; closing the
daemon cancels pending remote MCP requests. Connections close when requests finish.
Streamable HTTP sessions receive a best-effort DELETE even after cancellation,
using a separate five-second cleanup deadline. Cleanup failure is logged without
replacing the tool's result or original error.
An in-progress tool can already have side effects when a deadline expires or
permission changes; no automatic retry is performed.

`deskfleet_remote_mcp_call` cannot invoke the built-in DeskFleet server, its
schedule mutations, or permission approvals; cross-machine Session creation and
prompting use the dedicated remote Session tools above. Configured third-party
MCP tools execute with the target OS user's existing authority when operate
permission is enabled.

Requests and results pass through the existing backend management transport and
its transient cross-instance inbox, within that transport's size and time limits.
The central backend therefore remains inside their trust boundary. The request
retains the initiating user, Session, and source Machine when applicable. The source Agent's MCP
tool activity uses its existing conversation recording. Connection configuration
and saved secrets are never included in server discovery responses.

## Additional MCP servers

Settings has a separate machine-level **MCP Servers** section that lists only
user-configured servers. The built-in `deskfleet` server is not displayed there;
it remains automatically injected and cannot be replaced by a user-defined
server. Configured servers have their own enabled state and transport
configuration; they apply the next time a Session starts or resumes.
Stdio entries configure command, arguments and environment. HTTP entries
configure URL, headers, and an optional advanced protocol override (defaulting
to automatic Streamable HTTP / SSE probing on save or lazily before session
start, with legacy persisted `sse` entries migrated in place). HTTP servers
require the selected ACP agent to advertise the corresponding resolved
transport capability (`http` or `sse`). An unsupported enabled transport
produces an explicit startup error rather than disappearing silently.

Additional server launch settings and secrets stay in the owning machine's
private configuration, outside synchronized catalogs and conversation history.
These settings are machine management operations for authenticated Team members;
the built-in Agent tools cannot edit MCP server credentials. Each server row shows
its live connection status and advertised tools. A status check opens a fresh
connection with the saved machine settings, follows tool-list pagination, and
closes it afterward; disabled servers report disconnected without launching.
Failures report disconnected with the connection message, and settings changes
during a check invalidate its stale result. Only tool names, titles, and
descriptions return to the settings client.

### Importing an Agent's MCP configuration

Codex and Claude Code entries in Settings → Agents offer an optional MCP import;
Settings → MCP Servers also offers **Import from Agent** for those configured
Agents. The owning daemon reads the selected Agent's effective configuration directory,
including its shell environment and saved environment overrides. Discovery reads
global settings and known project configuration files; it does not start an MCP
server, contact its endpoint, or edit the original files. Each candidate includes
its source file and user/project scope. Entries with unsupported server settings
remain visible with a reason and cannot be selected.

| Agent | Sources | Compatible settings |
| --- | --- | --- |
| Codex | `CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and `.codex/config.toml` in its known, existing trusted projects | Stdio commands/arguments/environment, local `env_vars`, Streamable HTTP, static/environment headers, bearer-token environment references, and disabled state |
| Claude Code | User and project entries in `.claude.json`, plus `.mcp.json` in known existing projects; `CLAUDE_CONFIG_DIR` selects the configuration directory when set | Stdio, HTTP (including `streamable-http`), SSE, environment expansion, static headers, and per-project disabled entries |

Supported environment and header references resolve using the source Agent's
effective environment and are saved as a snapshot. Later edits to source files
or environment variables are not synchronized. Codex project overrides retain
inherited user-configuration fields; Claude scope entries remain separate
candidates. Provider-specific tool restrictions, timeouts, explicit working
directories, remote-executor settings, dynamic authentication helpers, and OAuth
configuration cannot be preserved and are shown as unsupported. Cached OAuth
credentials, plugins, managed policy, and project approval rules are not migrated.

Users select compatible entries before saving them through the existing MCP
server creation operation. Existing names are not overwritten. Importing a
project entry saves it in the current Team's machine registration, where it
applies to future Session starts and resumes across Workspaces. Its source
project is provenance, not a continuing execution scope or synchronization link.

Discovery uses authenticated management scoped to Team and Machine and resolves the saved
provider inside that registration. It is unavailable through the unaffiliated
local discovery socket or delegated Agent MCP tools. Compatible command,
environment, URL, and header settings travel to the authorized client through
the backend management transport so users can import them. These responses can
contain credentials; they remain outside synchronized catalogs, conversation
history, and request diagnostics, within the existing management transport's
trust boundary.

## Validation

Scheduler tests exercise calendar/time-zone boundaries, persistence, missed
deadlines, concurrent claims, overlapping inputs, journal completion, and crash
recovery. MCP tests use a real stdio MCP client and cover scoped authority and
lease retirement. Remote MCP tests also exercise HTTP/SSE credentials, cursor
pagination, permission changes, and tool-error forwarding. UI tests cover
schedule editing and machine settings. Central delegation and cross-machine
Team-isolation HTTP tests require a real PostgreSQL `TEST_DATABASE_URL`.

ACP references: [MCP integration](https://agentclientprotocol.com/protocol/session-setup)
and [capability negotiation](https://agentclientprotocol.com/protocol/initialization).
