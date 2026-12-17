# Command state machines

A command can return before its effect is visible. The state that decides the next transition can live in a database row, an outstanding request, a map of handles, a renderer or a native worker. The tables below identify the owner to inspect when tracing a command past its first handler.

| Owner | State, transitions and implementation evidence |
| --- | --- |
| [Central server and persistence](server-state-machines.md) | Account and Team authority, durable allocations, receipts, routes and background writes. |
| [Daemon, ACP and MCP](daemon-state-machines.md) | Registration, Session, turn, viewer, file handle, schedule and provider process lifetimes. |
| [Clients](client-state-machines.md) | Account and Team selection, transport, request completion and presentation state. |
| [Native services and viewer](native-state-machines.md) | Helper requests, desktop binding, capture membership, TCP streams, service updates and viewer commands. |
| [Bundled DeepSeek Harness adapter](../../packages/dsh-runtime/src/helper.ts) | The [login attempt model](../../specs/dsh_login_attempt.qnt) tracks callback relay, cancellation and watch updates for one attempt. The helper selects API-key or saved-account configuration before starting ACP. |
| [Peer control plane](control-plane-verification.md) | The original eleven models cover grant/claim/offer, recovery, credential close, routing, RPC replacement and Mux stream lifetime. |

## Command vocabulary

The eleven shared TypeScript RPC interfaces declare 123 methods directly. The table lists each declaration once, including interfaces inherited by Control. In the Agent and Super Agent rows, append the listed operation to the prefix. Other dispatch surfaces include [central HTTP routes](server-http-commands.md), WebSocket messages, native commands, OS callbacks and timers. The linked owner chapters identify these separately.

| Contract | Operations |
| --- | --- |
| [Agent](../../packages/protocol/src/agent.ts), `_deskfleet/session/` | configuration, configure, switch-agent, list, create, fork, subscribe, history, read, unread, attend, leave, resume, stop, archive, restore, rename, yolo, delete (internal) |
| Agent, `_deskfleet/input/`, `turn/`, `permission/`, `elicitation/`, `command/` under the same root | input/submit, input/steer, input/withdraw, input/retry, turn/cancel, permission/respond, elicitation/respond, command/get |
| Agent configuration, composer and Git under `_deskfleet/` | agent/configuration, agent/usage, session-defaults/get, session-defaults/set, session-defaults/coordinator-options, composer/references, composer/resolve, git/branches, git/prepare, git/status, git/diff, git/subscribe, git/unsubscribe |
| [Super Agent](../../packages/protocol/src/super-agent.ts), `_deskfleet/super-agent/` | archiveTicket, archiveFollowUpRun, snapshot, send, stop, correct, linkMessage, createTicket, settings, followUpAuth, followUpSources, followUpUpdateSource, followUpRuns, feedbackSubscribe, feedbackUnsubscribe, feedbackProcess, summary, markRead |
| [Control](../../packages/protocol/src/control.ts) | permissionsRefresh, permissionRequest, centralStatus, centralPrepareEnrollment, centralEnroll, localOpen, localSend, localAck, localClose, hello, shutdown, capabilities |
| [Machine operations](../../packages/protocol/src/control.ts) exposed through [registration RPC](../../packages/protocol/src/management.ts) | capabilities, terminalList, terminalDial, terminalHangup |
| [Catalog](../../packages/protocol/src/catalog.ts), [filesystem](../../packages/protocol/src/filesystem.ts) and [system](../../packages/protocol/src/system.ts) on a registration | catalogList, workspaceCreate, workspaceUpdate, workspaceDelete, directoryList, systemStatus |
| [Provider](../../packages/protocol/src/provider.ts), on a registration | providerList, providerCreate, providerUpdate, providerRemove, providerTest, providerProbe, providerDiscoverWorkspaces, providerDiscoverMcpServers, providerInstall, providerLogin |
| [Files](../../packages/protocol/src/files.ts) | list, stat, resolve, openRead, read, closeRead, begin, mkdir, write, finish, commit, abort |
| [Terminals](../../packages/protocol/src/terminal.ts) | attach, detach, input, resize. Output acknowledgement is a separate cumulative-offset frame. |
| [Schedules](../../packages/protocol/src/schedule.ts) and [MCP server settings](../../packages/protocol/src/mcp-servers.ts) | scheduleList, scheduleCreate, scheduleUpdate, scheduleDelete, scheduleRun, mcpServerList, mcpServerCreate, mcpServerUpdate, mcpServerRemove, mcpServerStatus |
| [Central WebSocket](../../crates/protocol/src/control.rs) | Authenticate, Ready, Request, Response, PeerEvent, PeerRevoked, ReconcilePeers, CatalogChanged, MachinesChanged, Presence, Ping, Pong |
| [Remote MCP](../../crates/protocol/src/control/remote_mcp.rs) | teamObjective, sessionAsk, sessionReply, sessionWaits, sessionResult, machines, machine, providerConfiguration, sessions, session, history, sessionCreate, sessionSend, workspaceCreate, mcpServers, mcpTools, mcpCall, filesRead, filesWrite |
| [Native viewer](../../crates/desktop-viewer/src/protocol.rs) | Start, Answer, Candidate, Stop, SetControl, Ui, Clipboard, Input, Text, PauseInput, Close |

A lookup may participate in a transition. For example, a Session lookup can finish after its viewer has left, and a read of the current account can finish after logout. Their models therefore split admission and completion into two actions. Duplicate requests, late callbacks and error paths appear as actions or disabled transitions in the corresponding module.

## Corrected command sequences

| Interleaving | Required outcome | Implementation regression |
| --- | --- | --- |
| Open a remote file handle, then issue an operation from a different delegation. Withdraw host consent while an owner still has a handle. | The receiving endpoint checks the original delegation for reads, writes, commit and cleanup. The owner can release outstanding resources after consent is withdrawn. | [Remote MCP tests](../../apps/daemon/src/mcp/remote.test.ts) |
| Start an attendance lookup and then leave or disconnect before it resolves. Receive an ACP permission callback after cancellation or provider replacement. | The lookup cannot add the departed viewer. An expired callback returns cancellation even for a Session that normally approves automatically. | [Session tests](../../apps/daemon/src/agent/sessions.test.ts) |
| Restore an archived follow-up while a writer holds an older snapshot, then save the old progress. | The committed archive choice and newer timestamp survive. The archive and progress paths each merge their changes within a SQLite transaction. | [Store regression](../../crates/store/src/super_agent_follow_up.rs) |
| Receive an old status response after logout or exchange. Change accounts while an outgoing cookie request waits for CSRF or sign-out waits for cleanup. | Old status and 401 responses cannot overwrite the new owner. An operation waiting to send is retired when its owner changes. A newly discovered replacement account releases the prior account's resources. | [HTTP client tests](../../packages/client/src/http-central.test.ts), [account UI tests](../../packages/components/src/composables/useAccountSession.test.ts) |
| A Team-list request completes after the user signs out. | A stale reload cannot repopulate Teams, members or machine selection. | [Account UI tests](../../packages/components/src/composables/useAccountSession.test.ts) |
| The reserved input channel closes during view-only playback or configuration. Desktop cleanup is the first operation to see a changed Windows desktop. | The viewer retires input readiness and the pending configuration. The input controller clears the prior desktop's clipboard echo state and releases held input. | [Viewer tests](../../crates/desktop-viewer/src/input_configuration.rs), [input tests](../../crates/input/src/session/tests.rs) |
| Android receives an external-link command directly at the Capacitor boundary. | The native handler checks for an absolute HTTP(S) address before passing it to the OS. Local HTTP previews still work. | [Android URL tests](../../packages/capacitor-bridge/android/src/test/java/io/github/yet_another_ai/deskfleet/nativedesktop/ExternalWebUrlTest.kt) |
| A worker receives the reply-style command from a checkout with CRLF line endings. | Parsing the installed skill's heading succeeds and the command can complete. | [ACP command integration](../../apps/daemon/src/agent/sessions.test.ts) |

## Running the models

Run from the repository root with its locked tools.

```sh
mise run spec:test
mise run spec:verify
```

The first command typechecks each module, executes its named witnesses and simulates 200 traces of up to 20 transitions using seed 1. The second checks every declared `inv_*` predicate symbolically to the bound printed for each module. Each model defines its finite populations, identifiers and failure events. The implementation tests exercise selected production paths independently. Inventory-only rows, native OS behavior, external services and interleavings outside the recorded bounds remain open coverage areas.
