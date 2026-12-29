# DeskFleet architecture

DeskFleet manages AI agents and their working environments across a team's
computers. Users can browse workspaces and session history, inspect Git state,
and access terminals or desktops on the machine doing the work.

The central Actix Web API uses PostgreSQL for application sessions, Teams,
machine enrollment, access grants, and synchronized catalog/history. Electron
and the Web app share the Vue UI and authenticated client operations. Each
TypeScript daemon connects outbound to the backend and keeps
its execution journal in SQLite through napi-rs. Management uses authenticated
backend APIs. Remote Agent interaction, Git, files, terminals, and desktop
streams use WebRTC. Electron uses a direct authenticated channel for Agent, Git,
and terminal messages on its registered local machine.

The daemon runs from source, as a standalone Bun executable, or inside the Electron main
process. It owns ACP providers, the shared backlog, steering, permissions,
Session archive/restore, and native media. Electron retains a sandboxed renderer
and stays in the tray after its windows close. Explicit client exits and update
restarts inspect running Sessions on the in-process daemon within the signed-in
account's Teams, prompt through the independent NSH/GPUI `deskfleet-native-ui`
process (falling back to an Electron main-process system dialog if the native
host cannot start so a hung or crashed renderer can never block quitting),
interrupt confirmed runs and turns, and optionally queue a
system-authored backlog continuation that resumes once each registration
reconnects on the next launch. The local discovery socket serves
host setup, enrollment, and shutdown; it does not authorize team resource access.
Session-scoped MCP tools and Scheduled Tasks run alongside those daemon services.

Desktop smoke tests use the discovery socket for host lifetime and supply a
fixture registration for resource operations. That registration calls
`MachineOperations` and binds grants to `AuthorizedPeers`. Discovery has no
test mode that grants machine access.

On Windows, macOS, and Linux, Electron supplies Chromium's HTTP and WebSocket
transports to the account client and hosted daemon's backend connections. Both
follow the system proxy configuration, including PAC, without proxy environment
variables. Account and machine authentication remain bearer-based in the main
process; these connections do not use the renderer's session cookies. Web clients
use browser networking, and the standalone daemon uses Bun's networking stack.

The Linux, Windows, and macOS desktop clients open remote desktops in a separate
native viewer process by default. Native Android/iOS clients use their native
viewer, while browser and PWA clients use the embedded viewer. Electron retains
authentication, peer grants, and signaling;
the viewer owns only its window, receiving media peer, decoder, input forwarding,
and GPU presentation. The machine daemon continues running inside Electron's
main process. Native viewer closure releases that viewing session without
changing the daemon's lifetime.

Native viewers share a pure-Rust NSH control surface: the floating toolbar, its
Control, Config, and Monitor dropdowns, and the Hacker Keyboard use the same
components, translations, theme, and typed actions. The workspace Rust nshm
`deskfleet-viewer-controls` computes ordered effects from each window’s current
state. GPUI, Kotlin, and Swift apply those effects on their UI thread. Desktop hosts these components
in GPUI. Rust mounts the video surface, system IME editor, and NSH overlay inside
an Android activity or iOS view controller. One Rust layout places and hit-tests
the controls on both platforms. UIKit's Metal view receives hardware key presses
and indirect pointer events. Android dispatches key and motion events from the
activity. Both feed the same Rust viewer input queue and video coordinate mapping.
Swift and Kotlin supply lifecycle and system IME adapters. Kotlin connects
Android's clipboard to the shared Rust policy. On iOS the mounted Rust video
view owns the policy and accesses UIKit's pasteboard through `objc2-ui-kit`.
The native window owns its presentation device. Its frame queue retains PyroWave
YUV textures imported onto that device, or packed pixels when texture sharing
is unavailable. Both stay inside the native viewer. Control gathers input (pointer, keyboards, shortcuts, clipboard, and
mobile pinch zoom); Config gathers display, video codec, control permission, full screen, and
the connection; Monitor shows receiver-side stream health.
One desktop viewer process keeps
its window while Electron replaces or stops the receiving peer. Per-window
platform hooks forward physical keyboard positions through the existing input
contract. The [native viewer guide](media.md) records runtime validation and
GPUI presentation measurement limits.

## Components

```mermaid
flowchart LR
    Client["Electron / Web client"] <-->|"HTTPS / WebSocket: catalog, history, signaling"| Server["Actix Web server"]
    Server <-->|"Outbound connection: presence, history, signaling"| Daemon["Machine daemon"]
    Client <-->|"WebRTC: operations, files, terminal, media"| Daemon
    Client <-->|"Electron local IPC: Agent, Git, terminal messages"| Daemon
    Client <-->|"Native viewer control and signaling"| Viewer["Rust desktop viewer"]
    Viewer <-->|"WebRTC: desktop video and input"| Daemon
    Daemon <-->|"ACP"| Agent["Agent process / adapter"]
    Agent <-->|"MCP tools"| MCP["DeskFleet MCP facade"]
    MCP <-->|"Operations on a target machine"| Target["Target daemon"]
    Daemon <-->|"napi-rs"| Native["Rust native capabilities"]
    Client -.->|"Relay fallback"| TURN["TURN service"]
    TURN -.-> Daemon
```

| Component | Responsibility | Implementation |
| --- | --- | --- |
| Central server | Team membership, machine registration, catalog, stored session history, presence, access control, signaling, and optional Web static hosting | Rust / Actix Web |
| Machine daemon | Workspace configuration, agent supervision, ACP clients, terminals, Git access, and history synchronization | TypeScript library; standalone Bun or bundled Electron host |
| Native libraries | OS integration and performance-sensitive transport, capture, input, and media work | Rust with napi-rs bindings |
| Desktop application | User interface, platform integration, and daemon installation/management | Electron / TypeScript |
| Native desktop viewer | Default independent remote desktop window for desktop clients, receiving media, input forwarding, and bounded decoded-frame queue | Rust / NSH / GPUI; platform H.264, HEVC, and AV1 decoding |
| Web application | Frontend for catalog, history, and browser-supported remote access, served by the central server or an independent static host | Vue / TypeScript |
| MCP facade | Let agents discover resources and operate on explicit remote targets | TypeScript, sharing DeskFleet client operations |

The server owns team membership and shared access policy. Each daemon owns its
machine's workspace configuration, files, processes, and live session state. The
server stores synchronized views so users can browse history while a machine is
offline; clients show when that data was last observed.

The backend is open source in this repository under Apache-2.0. Shared resource
and protocol types remain independent of Actix Web and Node-API.

Web and Electron share the optional Statsig integration for behavioral events
and UI experiments. A build-time client-public key enables the renderer SDK.
Electron permits only the configured Statsig origins through its renderer
Content Security Policy.
Verified billing conversions originate in the Rust server; a transactional
billing outbox delivers them independently from payment reconciliation. Frontend
actions and server conversions share account and Team identifiers.
Experiment decisions never grant authorization, subscription entitlements, or
quota capacity; those remain server and daemon responsibilities. The
[analytics guide](analytics.md) owns identity, event scope, and configuration.

Google Tag runs in the Web document and in a separate, sandboxed Electron
`WebContentsView` with a locally handled HTTPS origin. GA4 rejects Electron's
custom application protocol. The application renderer retains consent, identity,
and event ownership; a main-frame-only IPC bridge relays tag commands to this
isolated host without exposing application APIs to Google scripts. Revoking
consent or losing the owner document destroys the host and its pending commands.

Optional Sentry error reporting also belongs to the shared Vue frontend. Web
and Electron renderers use a build-time public DSN; an absent or invalid DSN
disables reporting. Each renderer captures Vue and unhandled JavaScript errors,
including errors from its separate machine-surface applications. Electron also
passes bounded central API diagnostics and client runtime metadata through
its preload bridge; the renderer owns reporting. Both client adapters report
handled transport, response decoding, rate-limit, and server failures after
their public API operation has finished internal recovery. Callers explicitly
scope known background work and user actions; unclassified calls remain unknown.
The shared renderer bounds repeated background network/server reports and emits
occurrence counts; it retains individual user-action and unknown failures.
Electron permits only the DSN's origin through its renderer Content Security Policy. The
[error-reporting guide](error-reporting.md) owns configuration and collected data.

All product-owned TypeScript JSON API calls use `packages/client/src/api-request.ts`,
backed by Ky. Web/Electron account requests, daemon backend requests, and the
loopback MCP gateway share timeout, retry, JSON decoding, and error normalization.
The transport retains HTTP status, API error codes, supported recovery reasons,
and bounded diagnostics; business callers decide how to present or act on them.
Streaming MCP connections remain with the MCP SDK, binary assets use their
resource transports, and the Rust backend's external HTTP clients use reqwest.

GET/HEAD requests retry transient network failures, per-attempt timeouts, and
HTTP 408/429/500/502/503/504 at most twice. Ky owns exponential backoff and
`Retry-After` handling. Reads default to fifteen seconds per attempt and forty-five
seconds total, including waits and response decoding. Network configuration
uses five seconds per attempt and fifteen seconds total, and also retries
transient route 404s. Writes default to a single attempt with a 105-second
deadline, allowing the backend's 60-second RPC/negotiation deadline to return a
structured error over a remote link. Peer connection and media startup each
have an outer 120-second deadline covering signaling and transport setup.
The server retains that existing deadline so older clients with a 65-second
HTTP budget and API instances in a rolling deployment share the same limit.
Operations with explicit shorter deadlines keep them. Retry eligibility does not
change these timeout budgets. Admission writes opt into retries using their
stable operation IDs and generations. A structured `503 machine_offline`
during Session creation or local Agent grant setup permits one more attempt
after one second within the original deadline. Each attempt checks the same
admission immediately before dispatch. Creation reuses the exact operation ID
and parameters. Failed local setup has issued no claim to the client, so the
server authorizes a fresh grant. Ambiguous network failures and timeouts do
not trigger either retry. Other RPCs, MCP tools, authentication, checkout and
peer mutations keep their single attempt.
Catalog/history synchronization retains its own durable retry mechanism.
Caller cancellation and daemon shutdown stop active requests and backoff waits.

### Hosted Super Agent

The optional `apps/super-agent` Node service runs a conversational coordinator
using eve and its PostgreSQL Workflow world. Actix authenticates clients,
authorizes Team access and binds every root eve Session to its owning Team.
The API evaluates the Statsig `super_agent` rollout for the account and selected
Team on every client request. Web and Electron discover the decision through
the Team availability endpoint. The meter keeps settling accepted work after
rollout removal. The server uses a private service credential for the runtime.
On each message, Actix supplies the sender's login ID, Team and bound cloud
Session to Eve's authenticated channel. Eve's DeskFleet MCP connection forwards
the active turn's principal to the API. Each tool call resolves the active
login and rechecks Team access, rollout and Session ownership. The API uses
the shared remote MCP relay to reach the target registration. Target daemons
recognize the cloud Session as a Super Agent source and check the host's
`allowSuperAgent` setting on discovery and execution. This single opt-in
grants the hosted tool catalog for that machine. Agents running on other
machines use the host's separate remote Agent permissions.
The cloud service owns conversation execution and replay. The control store owns Team membership,
request receipts, Session bindings and the cloud token ledger. Each API instance
can claim outstanding Session streams to meter. The cursor advances after the
usage facts are durable. Each fact retains its raw token counts and the credits
charged at first settlement, including when the stream is replayed after a rate
change. [Super Agent setup](../../apps/super-agent/README.md) describes
runtime configuration and the API, and [billing](identity-billing.md#monthly-credits)
defines the allowance.

The hosted coordinator uses the same authenticated relay for its direct tools
and its searchable MCP connection. It loads the sender's current task summary
at turn start. `deskfleet/work` and the Team work endpoint share a projection of
objective revisions, assignment receipts and live Worker status. The target
registration verifies the original submission before returning a Worker link
or a pending input type. The private `deskfleet/work/control` method uses
the sender's task IDs for follow-ups, recovery and stops. The server resolves
the original registration and checks the current delivery's human authority.
The conversation retains the final decision. See
[Super Agent delegation](super-agent-delegation.md) for the ownership rules.

Eve's notes provider calls the private memory endpoint using the same current
sender. The control store scopes notes and edit receipts to Team membership,
and deletes them with that membership. Automated Worker deliveries have a
distinct issuer and no human request proof. They can reconcile an existing
objective but cannot edit or recall notes, supply new criteria or create,
modify, delete or run a schedule. A shared conversation can contain facts
already disclosed in replies even after the sender forgets them.

The Team conversation list includes active and archived Super Agent Sessions.
For hosted conversations, the Team binding records the archive flag. Archive
requests cancellation in Eve and preserves read access. Restore reopens the
same conversation. Delete ends the Eve Session and tombstones its Team binding.
The tombstone acknowledges repeated deletion by the owning Team and blocks
transcript access and replay of create and message receipts. The meter can
still settle previously accepted work. Eve retains its workflow data.
For BYOA conversations the owning Machine executes archive, restore, and
delete. The Team list reads archive state from that registration's synchronized
Session summary and observes deletions from its inventory.

### Multiple API instances

API instances share one PostgreSQL database and the same public service origin.
Each process owns its open WebSockets, while PostgreSQL owns expiring process
leases and the current process/connection identity for each Team registration.
One physical daemon opens an independent control connection for each registration;
routing uses its internal registration ID, so another Team's connection cannot
replace it. Management requests reach that owner through a short-lived PostgreSQL inbox; responses,
client events, and revocation notices use the same routing. An HTTP request and
the daemon or client socket it addresses can land on different instances, without
load-balancer affinity or a separate message broker.

Machine reconnection atomically replaces the route. When an API instance
replaces its own daemon socket, it retires RPCs already bound to the old
connection as `503 machine_offline`, including requests forwarded by other API
instances. The replacement accepts fresh work immediately after it becomes
current. Connection identities fence late responses and disconnect cleanup from
the old socket. The daemon may already have applied a command when its connection
is replaced. Callers use operation receipts for commands that support them.
A database failure or expired process lease stops that process from using its
local sockets as authority. Closing signaling for recovery does not revoke an
already authorized WebRTC connection or stop the daemon's execution.

Control-plane congestion is scoped to its work, not interpreted as Machine
offline. Each socket coalesces catalog, terminal list, roster, and presence invalidations
separately from its bounded command queue. Up to eight pending Session IDs per
`(Team, Machine)` keep their individual hints. The ninth or an inventory
change replaces them with one whole-Machine refresh at the first affected
queue position. Under pressure the socket can also coalesce hints within
other registrations. If the bounded set of distinct invalidations still
fills, the server reconnects only that viewer's signaling
socket with code 1012. Old and new clients use their existing reconnect and
authoritative roster recovery; no new wire event is required. The retired queue
rejects further sends and wakes pending producers. This does not disconnect the
daemon or revoke already authorized peers. Refreshes receive service even during
continuous command traffic.
A full daemon request queue returns `machine_busy`; it does not remove the route
or replay the operation. A genuinely stalled client's critical delivery has a
30-second deadline and closes only that client's signaling socket. Socket text
writes and the initial authentication frame also allow 30 seconds.

Peer-event work has a bounded pending queue and bounded concurrency, independent
of the daemon socket reader. Early ICE waiting for an SDP answer cannot stop
that same socket from delivering the answer, heartbeats, or other RPC responses.
Overflow fails the affected peer through its existing authorization and
revocation path instead of disconnecting the Machine. Global worker saturation
waits within each socket's bounded work budget. Socket teardown cancels its
workers so old connections cannot retain signaling capacity. Rejection work is
also bounded; negotiation deadlines remain the fallback under sustained overload.
Outgoing ICE candidates have their own bounded queue and do not consume the
critical command budget or wait on a stalled viewer. Excess candidates are
dropped; state changes and revocations retain critical delivery. A transient
event-processing or shared rate-limit failure is logged without revoking a
healthy grant.

Durable revocations that encounter a full daemon command queue request a fresh
grant reconciliation. Its snapshot has a reserved queue slot and retains the
registration gate's ordering with peer offers. A queued snapshot remains in its
original FIFO position; subsequent reconciliation requests coalesce into one
fresh query after that snapshot is delivered. New commands cannot continually
push revocation cleanup to the back of the queue. This recovery preserves
unrelated active peers and the Machine's presence.

The API node's lease renewal runs independently of bounded inbox batches.
Database deadlines apply to lease and inbox operations, rather than the aggregate
time to deliver a batch. A failed envelope does not fence the node. Actual
database failure or lease loss still cancels pending dispatch, marks routing
unhealthy, and closes old sockets before recovery.
Cross-instance requests retain their original expiry while waiting for the
registration gate; an expired request is retired without enqueueing it later.

A batch of Session heads uses one Team membership read and one PostgreSQL
fan-out statement. Each Session retains its own notification. The API node
polls the inbox alongside an ordered worker with 32 waiting control slots.
Only catalog, terminal list and machine list invalidations may pass a slow control delivery.
A disconnect is a barrier for all later notifications. A full worker queue
applies backpressure. Lease loss cancels both futures. Inbox consumption
remains at most once, so a heartbeat alone cannot establish that a viewer
has caught up.

An established control socket is not recovered by its close handshake alone: a
dead peer never answers it and the WebSocket implementation has no closing
deadline. The daemon and the client signaling socket therefore declare a link
dead after 60 seconds without traffic. The daemon abandons an unfinished close
after five seconds and starts retrying at 500 ms to replace a lost route
within one second on a healthy replica. The client uses a
two-second close grace and one-second initial retry. Both bound their backoff.
The daemon reports `connected` false as soon as the link is declared dead, so a
lost link cannot leave a machine offline until its process restarts.

The shared UI can mount with only a `HostApi` for account, settings, and device
capabilities. A browser has no implicit machine. Each opened Team registration
provides its own machine adapter to its stores. A view captures that adapter
before starting asynchronous work, so switching machines cannot retarget it.
The local-only shell supplies its adapter directly. Editable provider snapshots
belong to the settings page and stay separate from the machine's display cache.

After client signaling reconnects, opened machine adapters wait for the account's
shared machine roster read before refreshing their catalog, history, providers,
and terminal list. Presence notifications and renames do not complete that read.
Terminal lists retain their cached entries while reconciliation is pending or the
machine is offline; unchanged online machines still refresh after reconciliation.
Roster reads started before a signaling connection change are discarded. This
reconciliation preserves already authorized peers and their live streams.

Terminal changes use a separate, coalesced `terminalsChanged` hint keyed by
Team and Machine. Clients refresh the daemon's terminal list without rebuilding
Workspace and Session indexes. These ephemeral lists are outside the durable
registration log and are reconciled again after signaling recovery.

The daemon owns its registration's SQLite data. Central publishes the
committed catalog, provider, schedule, Session and command changes in a
PostgreSQL log for that registration. Deferred triggers advance a locked
watermark in the writing transaction. Concurrent writers serialize on that
row and a rollback leaves no gap. Each entry contains a sequence and an
optional Session ID. A Machine-wide entry also covers removals. Event bodies
stay in the journal. Trimming every 128 positions keeps 4,096 to 4,223
entries after warmup. Revocation and membership checks apply to the log and
the corresponding projections.

Each signed-in foreground client owns one reader per subscribed Team and
Machine, independently of which conversation is visible. Socket hints wake
the reader. Every three seconds a Team watermarks request compares the
accessible roster, presence, registration epochs, roster versions and log
positions. It uses the roster, lease and watermark tables even if every
push was dropped. Visibility and connectivity recovery request an immediate
comparison. Only a changed roster needs a new Machine list. The foreground
timer pauses in the background.

The reader samples a cut before loading authoritative metadata, then reads
changes after the cut. It checks contiguous decimal positions and applies
up to 128 changes per page, acknowledging only the last fully applied
position. Up to four registrations can progress concurrently and each
page yields to other queued readers. Duplicate IDs in a page share a
metadata refresh. Failed pages back off independently. Repeated application
failures, an expired cursor, a gap or a changed epoch force a fresh baseline.
Account and registration ownership fence late completions. Switching from
an unopened Machine to its Fleet store establishes a new baseline.

The sidebar can hydrate a partial IndexedDB preview while authoritative
reads run. Its key includes server, user, Team and public Machine ID.
Previews expire after 24 hours and cover up to 32 registrations with at
most 128 Session summaries and 64 Workspaces each. They have no write
authority or durable applied cursor. The conversation cache uses separate
storage and reads history on demand. Secondary views such as pins and
schedules consume invalidations without holding up the primary reader.
An active transcript independently retries a missing suffix even after
metadata has caught up. Sidebar updates never require opening a transcript.

A known signaling recovery immediately fences new machine work, including while
a resume ping is pending. It does not report the signaling link as down: consumers
keep the last known connection state and their authorized peers until the socket
closes or the probe misses. An unfocused window keeps the same socket, so a focus
change alone is not evidence of an outage. New machine RPCs and local or WebRTC
peer creation require a live signaling connection and a fresh online machine
roster from the current account/recovery generation. Concurrent operations share
one roster read per Team; another recovery, account replacement, disposal, or a
Team presence change invalidates it. Admission is checked again immediately
before the host fetch, after both CSRF acquisition and HTTP library preparation.
This gate does not replay writes, revoke authorized peers, or block account and
catalog reads. An online snapshot cannot prevent the daemon going offline after
the read.

Browser and installed-PWA pages suspend timers while hidden, so heartbeat ticks
alone cannot time out a stale socket. Heartbeat traffic is skipped while the
page is hidden or a native WebView is backgrounded, even if the document stays
visible. Unfocused desktop windows and tray-only hosts keep probing: their main
process can still answer. OS sleep is separate from focus; a suspended host
skips heartbeats and discards in-flight probe deadlines until resume. While
active, each 20-second heartbeat reuses the same 10-second ping probe as resume:
an unanswered ping replaces the socket without waiting for another 60 seconds of
silence. Returning to a visible page,
restoring a page from the back/forward cache, receiving an `online` event, or a
native app returning to the foreground always starts a fresh 10-second
probe—even when a heartbeat probe was already in flight—and replaces the socket
only when that round trip misses. The native foreground event covers a process
switch that leaves the WebView visible and emits neither `visibilitychange` nor
`pageshow`. A socket idle beyond the 60-second deadline is replaced immediately,
and a pending retry is executed without waiting for its backoff. Only a
persisted `pageshow` (back/forward-cache restore) enters recovery; the initial
page load must not invalidate startup admission or roster reads. Electron's
main-process client takes the same recovery path on power resume and a window
focus following blur; it does not depend on renderer DOM events. Initial focus
and repeated focus without an intervening blur leave admission unchanged. A
blur/focus transition between app windows fences new work and probes the live
socket without an outage notice; the notice appears only when the socket closes
or the probe misses.

Each daemon signaling socket also reconciles its peer grants from PostgreSQL at
its 20-second heartbeat. If a revocation commits but its broadcast is lost, the
next successful reconciliation closes the revoked peers while retaining active
ones. Snapshot reads and daemon request enqueueing share the local connection
gate, so a snapshot taken before a new peer's grant is enqueued before that
peer's offer and cannot close the new peer.

PostgreSQL also stores each peer's immutable SDP offer/options, completed answer,
and bounded early ICE candidates, so signaling HTTP calls can use any instance.
The daemon remains the owner of the actual WebRTC peer. Inbox delivery is
at-most-once with expiry; an API crash can interrupt an RPC or negotiation.
Callers check operation receipts before retrying commands and create a new peer
after a failed negotiation. These routing records are transient coordination
state, separate from durable conversation history.

The cross-instance inbox stores RPC parameters and results, including provider
environment values and one-use local-channel claim secrets when their operations
carry them. Synchronized
provider catalog rows continue to omit those values. Inbox payloads expire after
120 seconds and are deleted on consumption or expiry cleanup, without being
logged by the router. Database backups can retain these operation payloads after
the inbox rows expire; the central database and its backups therefore remain
inside the trust boundary for that sensitive data.

Expiry maintenance runs independently of the routing poll and authentication
requests. A database claim permits one pass across API replicas every 30 seconds;
the server allows 20 seconds for a pass. Each identity table and the routing inbox
use deletion batches of at most 1,000 eligible rows, skipping locked rows.
Identity, realtime, and TURN retention run independently under that shared
deadline. A failed or stalled category cannot skip the others; diagnostics name
the category and include safe database error fields. TURN retention atomically
compacts up to 10,000 raw notifications older than seven days per pass, keeping
exact billing counters in Team/minute archives.
Expired API-node deletion locks the parent before cascading to its routes and
messages, matching lease renewal's lock order. Login sessions and durable history
remain available to their existing consumers. Peer grants retain a 24-hour cleanup
window after expiry before bounded deletion. Machine lists
resolve presence in one query against current node leases and revocation state.

Instances use the existing database configuration; process identities are
generated at startup. Redis remains specific to coturn statistics. A separate
PostgreSQL lease selects the Cloudflare TURN analytics collector. Its replaceable
Team/key/period snapshots add to coturn usage for Team allowances; private
provider settings and issued ICE snapshots remain backend-owned. The existing
PostgreSQL collector lease selects one coturn subscriber, and billing work uses
its existing database claims. See [deployment operations](self-hosted.md) for
replica configuration and failure behavior.

## Identity and team access

The identity design supports the hosted service and self-hosted installations with
DeskFleet-owned accounts with public email/password registration, Passkeys, and
optional GitHub and Google OAuth login.
GitHub App integration is separate from login: central PostgreSQL stores each
user's App authorization and their opt-in to act as that GitHub user. App grants
belong to the account, not to a Team or Machine, and do not grant DeskFleet
resource access. The daemon projects GitHub repository names from each Workspace's
configured directories into its registration's catalog. The server retains App
credentials and user tokens. With Act as you enabled, it uses the viewer's grant
to page through the selected repository's issues or pull requests. The panel
shows open items by default and can include closed issues and closed or merged
PRs. Branch PR status lookups share this grant handling, which refreshes expired access tokens under
a database lock. Selecting an item for a conversation includes its title, URL and
description in the submitted prompt.
[Identity and billing requirements](identity-billing.md) define the accepted
plan model, account flows, and enforcement boundaries. Web sessions use HttpOnly
cookies; Electron exchanges a browser authorization for a secure main-process
credential. Stripe subscriptions belong to Teams; Enterprise is a separate
Site Admin override. Existing development databases must be rebuilt for this
schema; legacy identity/data migration is not supported.

The Vue Web client and the Electron client share a common UI component package.
Targeted UI movement uses the shared `createSpring` physics controller,
`useSpring` Vue composable, and `SpringMotion` renderless component in
`packages/components`. Each controller retains position and velocity when a
target changes or motion is paused. The default parameters are `duration: 0.5`
seconds and `bounce: 0.16`, with `omega = 2 * PI / duration` and
`zeta = 1 - bounce`. Duration sets the spring's natural frequency; it is not a
fixed completion deadline. The controller integrates velocity before position
with semi-implicit Euler steps, subdividing frames according to elapsed time
and natural frequency, and stops only when both displacement and velocity are
small. Vue adapters own frame scheduling and stop it on scope disposal.
Motion directives support both VDOM and Vapor lifecycles. Reka popovers and
dialogs render through the thin VDOM `SpringSurface` so their attributes,
event handlers, and positioning refs reach the animated native element.

Navigation motion follows page relationships independently of component identity.
Peer destinations fade in; Developer/NAT and Scheduled Task list/detail navigation
use opposite horizontal entrances for entering and returning. A navigation key
contains the route name and resource parameters, never filters, message anchors,
or other query state, and is not used as a Vue component key. Each mounted App
owns this state; replacing a Machine runtime starts with a nondirectional entrance.
Standalone settings shells own the same state when no Machine App is mounted.
Successful route changes update it, so redirects classify their final destination
and canceled navigation cannot animate the current page.
Views opt their main content into the navigation directive. Settings animates
only its inner content, leaving its navigation and title-bar drag regions fixed.
The directive runs for a changed navigation key, not for arbitrary DOM insertion;
loading results and same-page updates do not replay it. Mobile Session view
movement stays with the existing swipe/overview surfaces. No route animation
retains a departing live Session, terminal, or media view to wait for an exit.

Anchored overlays spring along their resolved popper side, with no movement on
the other axis. Centered dialogs use scale and opacity, sharing their spring
progress with the scrim. `UiDialog.close()` (also exposed to its default slot)
requests closure; its `close` event fires after the exit settles. Callers retain
their dialog data until that event, including picker selections and confirmation
results. Reopening reverses the current spring while preserving the original
focus destination. Reka keeps the dialog in its modal and focus stacks throughout
the visible exit, so repeated Escape cannot dismiss an underlying dialog.
Focus previews keep their last content descriptor through their fade-out and
report removal after their DOM is gone, including when a route unmounts them.
Directive-driven springs also observe reduced-motion changes during an active
animation and settle immediately; gesture surfaces retain their existing policy.

Pointer dragging directly controls position and estimates velocity in units per
second. Releasing a snapping surface continues toward its target with that
velocity; canvas panning and sliders instead use damping-only inertia and absorb
momentum at bounds without bouncing. Explicit initialization uses `jump`, while
ordinary input changes use `setTarget`, so the first input from rest also
animates. Programmatic conversation scrolling uses the same controller and
yields to user input. Native wheel/touch scrolling and scrollbar dragging keep
the browser's scrolling behavior. Reduced-motion preferences settle targeted
movement immediately and stop inertial movement at its current position.

Below 1024 CSS pixels, a Session shows one full-width view at a time.
Chat, Changes, Desktops, each terminal, each static preview, and (on Desktop
and Capacitor mobile) each persisted Web Preview form one ordered list without
nested tabs or a two-dimensional window layout. The title bar zooms the content
out into a three-column overview. Existing view instances keep their DOM parents
and original layout dimensions while their live surfaces scale and move into
cards. Selecting a card animates it back to full size. Preview content is inert;
the overview scrolls vertically and closes with its title-bar button or Escape.
Unopened terminals, Desktops, and Web Previews show placeholders. Only selecting
one of those views, including committing a horizontal swipe to it, mounts its
renderer and starts its connection. Opening the overview or canceling a swipe
does not attach or connect unopened views.
The sidebar uses a Reka UI Drawer bottom sheet with opening and closing
animations and swipe-to-dismiss. It closes on navigation and does not overwrite
saved desktop panel widths or open states.

Horizontal swipes across the content viewport select adjacent views without
relying on screen-edge strips that conflict with mobile OS back gestures.
Horizontally scrollable containers retain native horizontal scrolling via CSS
`touch-action`, and pannable diagram, image, or 3D model canvases keep their
own drag behavior. Once a horizontal window swipe locks its axis, a non-passive
`touchmove` listener and `overscroll-behavior-x: none` prevent mobile browsers
from treating mid-screen horizontal swipes as history navigation. The viewport
returns to its current view at either end of the list or after a canceled
gesture.
On touch screens, touching and dragging the conversation outline scrubs
messages immediately. Scrubbing previews each prompt and reply beside the
outline, scrolls the conversation to the selected message, isolates the gesture
from horizontal view swipes, and triggers device haptics on Capacitor clients.
Opened views stay mounted during view changes, which preserve drafts, scroll
positions, and terminal connections. Explicit terminal closure still ends its
shell. Mobile touch surfaces disable browser pinch and double-tap zoom while
retaining native scrolling. The Web viewport sets `maximum-scale=1.0` to prevent
Safari from zooming when an input receives focus, without changing input font
sizes. WebKit applies this limit to focus zoom separately from manual pinch zoom
([viewport properties](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariHTMLRef/Articles/MetaTags.html),
[focus zoom implementation](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/API/ios/WKWebViewIOS.mm)).

Settings moves section navigation above its content below 768 CSS pixels;
the same narrow layout puts account controls above the no-machine or no-team
onboarding content.
The official server image bundles the same-version Web build, served by the
Actix process alongside `/api/*` and `/healthz`. `DESKFLEET_WEB_DIRECTORY` enables
static hosting for a binary deployment; leaving it unset keeps the binary
API-only for independent static hosting or the local Vite development server.
Web static hosting serves the application entry point at `/` and `/auth/*`,
while missing API routes and assets remain 404 responses. TLS termination,
PostgreSQL, SMTP, and TURN remain separate deployment services.
Creating resources requires an authenticated user and a selected Team.
Headless machines need enrollment into that Team before accepting
resource creation; their ongoing server connection uses machine credentials,
separate from a user's interactive login.

Team members can operate all machines in their Team by default. The roles are
owner, administrator, and member. Each Team has exactly one owner, initially its
creator. Only the owner manages billing, deletes the Team, or transfers ownership.
Owners and administrators manage members and roles and remove machines.
Administrators cannot remove or demote the owner; the owner must transfer
ownership to an existing active, verified member before leaving. The former owner
becomes an administrator. Members can enroll their own machines, configure Providers,
create or delete Workspaces, and create, archive, restore, or delete Sessions.
The archived Sessions page asks for [explicit confirmation before deletion](agent-sessions.md#archive-and-restore-in-the-backend-release).
Per-Workspace sharing rules are not part of the initial role model. Server and
daemon authorization still checks the requested action and Team rather than
treating a connected peer as authority.

Site administrators have a separate installation-wide grant attached to their
existing user account. They manage runtime site settings and the target design's
manual Team Enterprise grants without selecting or joining a Team. A site grant
does not grant Team membership, machine access,
history access, or peer/MCP execution rights. Deployment operators explicitly
grant and revoke this role through the server's `site-admin` command; neither
the first login nor an email address confers authority. Each administrative API
operation reads the current grant, so existing login sessions observe revocation.

Site administration's Usage trends page reads installation-wide aggregates through
`GET /api/admin/usage-trends?period=7d|30d|90d`. UTC daily totals include disabled
users and archived Sessions, and subtract user/Session deletions from their
deletion date onward. Team totals use retained Team records; physically deleted
Teams cannot be reconstructed. Creation timestamps are separate from sync and
billing updates. Historical user dates come from UUIDv7 IDs where available,
Session dates from captured creation times, and older Team dates are approximated
from their earliest retained activity. Daily conversation counts use durable,
terminal consumed AI turns, and relay traffic combines coturn minute counters
with Cloudflare daily egress estimates. Today is partial. The page does not expose
individual conversations or grant site administrators access to Team resources.
The managed-machine total counts distinct public Machine IDs with at least one
non-revoked Team registration, including offline machines. A machine registered
in multiple Teams counts once; revoking its last registration removes it from
the total, and re-enrollment restores it. This total is current-only and independent
of the selected period: registration creation and revocation history is not
retained, so the page does not display a historical machine-count curve.

Central authorization uses resource policies with typed actions and explicit
`authorize` calls. `TeamPolicy` and `MachinePolicy` receive membership in the
target registration's Team; `SitePolicy` receives the current site grant.
`TeamScope` and `MachineScope` restrict collection queries in SQL. The policies
live alongside central store operations and do not depend on HTTP, so management,
signaling, and delegated Agent operations share the same Team rules. Existing
transaction checks, peer expiry/revocation, and daemon delegation bounds remain
part of authorization. Rules such as retaining a Team's unique owner are
transactional business invariants in addition to policy checks.

Enrollment, invitations, Team rename, and Machine rename/removal retain
authorization until commit: they lock the actor against disabling, then the Team against
membership changes, and check current membership before writing. Session
admission also locks the Team before the Machine and rechecks revocation after
waiting. Billing reconciliation and Checkout writes lock the Team before its
profile and analytics outbox, matching Enterprise updates and the outbox's
foreign-key checks. Checkout writes recheck the billing lease after acquiring
the profile lock and retain that lock through commit.
Ownership transfers lock both accounts before the Team so disabling either
account cannot race the ownership change. Invitation acceptance holds the
invitee's active status and email through commit and returns the role observed
inside that transaction.

PostgreSQL owns runtime site name, announcement, Team-creation policy, and optional
Terms of Service and Privacy Terms URLs. The public site endpoint exposes these
fields; authenticated site administrators
can edit them in the Web client's Site administration page. The administration
UI is Web-only. Web and Electron both display the public site name and
announcement and apply the Team-creation setting. The creation switch applies to
all users, including site administrators, while existing Teams and invitations
remain usable. Settings writes and administrator grant/revoke
operations record their changes atomically in central site audit. Database URLs,
authentication configuration, service origins, and transport credentials remain
deployment configuration; machine-local settings remain owned by their daemons.

The TURN URL list is a separate private runtime setting in PostgreSQL. Site
administrators edit it through the Web UI or the administrator API, with the same
current-grant checks and transactional audit as other site changes. The first
API startup seeds the list from deployment configuration; subsequent starts
preserve it, including an explicitly empty list. Peer creation reads the current
list and stores the issued ICE servers with that peer, so later signaling uses
the same snapshot across API instances. Grants issued before snapshot storage
are marked as missing and recover their snapshot once from deployment URLs, the
original expiry, and the saved relay decision. Retain deployment ICE configuration
until grants issued by old API instances expire during an upgrade.
An explicitly empty snapshot is never regenerated. The TURN shared secret remains
deployment configuration. List edits affect new grants without restarting the
API and do not control the lifecycle of TURN processes.

A Team owner or administrator can instead configure the Team's own TURN REST
server: ordered URLs and a shared secret stored in PostgreSQL. The secret is
write-only through the API and signs the Team's peer credentials in place of the
deployment secret. Like GitHub tokens, it is protected by database access rather
than application-level encryption. Peer creation checks the Team's plan and the
site switch on every grant. While both allow it, the Team server replaces the
site list in the snapshot, with no fallback to site relays. Otherwise the stored
server stays unused and the site rules apply, so issued snapshots are never
rewritten.

Authentication configuration also publishes the legal URLs. When either URL is
configured, the registration page requires explicit checkbox acceptance and the
registration endpoint rejects missing consent before issuing a mailbox challenge.
Both empty URLs preserve email-only registration. Recovery does not require this
registration agreement.

The current automatically created local Team and discovery-token actor are
development scaffolding for this flow. They do not establish authenticated Team
membership and must not authorize resource creation in the integrated product.
Local IPC remains a transport for the local client after enrollment. Existing
unauthenticated local data is development data; the first release does not
include an import flow for it.

The [backend implementation scope](backend.md) tracks the required capabilities,
existing local assumptions, delivery order, and acceptance criteria.

### Subscription and quota ownership

The target subscription model makes each Team the billing and entitlement
boundary, including single-member Teams. Central PostgreSQL owns subscription
coverage, manual plan grants, period-attributed TURN usage, and atomic Team
member/Session capacity admission. A manual grant overrides a paid subscription
without cancelling it. Self-hosted installations use the same authentication
system with unlimited allowances and no payment integration. The
[plan matrix](identity-billing.md#plan-matrix) owns exact limits.

Owner transfers change billing authority without changing the Team's provider
customer, subscription, payment methods, or billing contact. Existing payment
methods can continue to be charged until explicitly updated in billing.

The daemon remains the sole owner of Session execution. It obtains central
capacity admission before creating, forking, or restoring Sessions, including
scheduled creation. It enforces per-Session consumed turns at its new-turn
boundary and retains inherited usage on fork. Async catalog snapshots cannot
serve as a concurrent capacity-admission ledger. Paid coverage expiry gates new
work without relying on a peer reconnect; accepted work retains its lifecycle.

The server applies TURN allowances when granting new relay access. Previously
issued access keeps its original bounded lifetime after exhaustion or paid
expiry. Neither subscription limits nor Enterprise change Team authorization,
machine credentials, resource ownership, or existing peer expiry/revocation.

## Resource model

```text
Team
  Machine registration [shared public Machine ID; unique Machine + Team]
    TerminalSessions [machine scope]
    AgentSessions [optional machine scope; no Workspace]
    Workspace
      Ordered directory paths [one or more; first is default]
      AgentSessions
        Managed Worktree record [owned for the Session's lifetime]
          Generated checkouts [cleanup follows host preferences; restorable from saved commits]
      TerminalSessions [machine, workspace, or worktree scope]
```

| Resource | Meaning |
| --- | --- |
| Team | Membership and shared access boundary |
| Machine | A physical daemon installation and OS user execution context, with one stable public ID per backend |
| Machine registration | The unique association of a Machine and Team; owns that Team's catalog, credentials, settings, Sessions, and terminals |
| Workspace | A named, machine-local configuration of one or more ordered directory paths |
| Worktree | An execution context owned by one Session; the catalog also keeps an internal main context for Workspace directories |
| Directory binding | An unnamed path with a stable position; position zero is the default directory |
| AgentSession | A session with its captured execution context and provider identity; ordinarily owned by a Workspace, or machine-scoped when started without one |
| TerminalSession | A terminal owned by one Machine, Workspace, or Worktree, with a separate cwd |

A single daemon hosts all Team registrations concurrently. Each registration has
its own SQLite catalog and origin, provider and MCP configuration, Scheduled Tasks,
Agent Sessions, terminals, synchronization state, and peer authorization. The
public Machine ID stays the same across Teams on one backend; a Machine ID from
another backend belongs to a separate identity namespace. Resource APIs resolve
`(Team ID, Machine ID)` to the registration before authorization and routing.
Removing one Team's registration or switching the client's selected Team leaves
other registrations running.

At startup the host retains the full saved directory index separately from
active registrations. A catalog that fails to open after successful cleanup
remains indexed and appears in `failedRegistrations` by backend and Team.
Healthy registrations stay available. Preparing the failed Team retries its
original directory. Desktop reuses an already configured registration after
recovery. The host can supply a terminal factory. Every runtime owns a fresh
terminal registry backed by its registration's history directory, including
after a retry or runtime restart. A shared identity conflict, failed startup
cleanup or failure of every saved registration aborts startup.

This boundary isolates DeskFleet APIs, resource records, and history. All
registrations still execute as the same OS user and can use the same source
paths, installed tools, CLI credentials, and desktop. It does not provide an OS
process or filesystem sandbox.

A Workspace must be created with at least one existing directory. Its paths are
ordered and have no user-assigned aliases; the first path is the default working
directory. The catalog stores these paths in one internal main Worktree created
in the same transaction. The UI presents them as Workspace directories, without
exposing that storage record as a separate Worktree. A new Workspace has no
Sessions to display. New-session composition targets the Workspace; an existing
Session exposes its own Worktree. Updating the Workspace changes its configured
directories without retargeting existing Session contexts.

Worktrees are not independently maintained resources. Each Session record owns
one Worktree record, created and destroyed with it. Creating a Session chooses
its context. New-session composition defaults to directory mode and remembers
the user's last choice on that device. A **worktree** Session allocates generated
checkouts; archiving applies the host's cleanup preferences, and destroying it
removes them. A **directory** Session records the Workspace's
current paths and works in them directly, including their uncommitted changes
and non-Git directories; archiving it leaves those files intact, and destroying
it removes only its records. The choice is immutable. Sessions sharing directories
are not isolated from each other or from the user's own edits. For worktree
contexts, the daemon creates detached Git worktrees
from the selected base branch or the configured checkouts' HEAD commits, grouping
paths in the same checkout and preserving subdirectory positions. Uncommitted
source changes are not copied.
Desktop Settings → Worktrees controls first-turn branch naming for all Team
registrations on that host. Semantic naming, the default, adds an instruction to
the first Agent prompt to create a task-derived branch such as `feat/add-search`
before editing. Session-identifier naming creates a deterministic
`deskfleet/session-<origin-prefix>-<session ID>` branch before dispatch, with a
repository suffix when needed. Both preserve a branch already selected by the
user, and neither renames existing Sessions or inherited fork conversations.
The first path is the Session's default working directory. Workspace paths may
be non-Git for main-context terminals and directory Sessions; creating a worktree
Session requires Git-backed paths with a commit.

The new-session composer's context bar offers preparation from each repository's
latest remote default branch. Preparation always queries the remote HEAD and
can retry that read once on timeout. It skips the fetch only if the advertised
branch's remote-tracking ref already resolves to the advertised commit locally.
If the query or required fetch fails, preparation stops before changing source files.
For a worktree Session it captures a commit for each Workspace directory, and
creation uses those exact commits without resetting or switching the source
checkouts. Changing the target, context, or base branch clears that selection.
For a directory Session it switches the actual checkouts to their default branches
and advances them only by fast-forward. Tracked edits require confirmation.
If untracked files obstruct the reset, switch, or fast-forward, the confirmation
lists those files separately and explicitly asks to delete them. A changed file
or a different list requires fresh confirmation. Other untracked files are
preserved. Ignored files and nested repositories that would be overwritten block
preparation, as does divergent local history. Other Sessions sharing those
directories observe the same changes.
Preparation does not create a Session or start an Agent. Its transient Git RPC
uses the authenticated peer or local channel and requires `agent:execute`.

The Electron client can open its local Workspace directories in an installed
editor, external terminal, or system file manager. The default action opens the
first directory; each additional directory has its own action. Discovery and
launching belong to the client's native platform integration, with a maintained
application registry. The main process verifies that the requested Machine is
one of its daemon's registrations on the signed-in server and selected Team,
then resolves the
Workspace directory from the daemon's live catalog through the authenticated
`catalogList` management RPC. This read observes completed Workspace edits
without waiting for catalog replication. The renderer supplies resource IDs and
a directory position, never an executable or filesystem path.
This integration is unavailable for remote Machines and Web clients; it does not
start an editor on a remote daemon or create a forwarding connection.

Archiving is the normal way to finish using a Session. It closes the provider
and Session-owned terminals, then applies the host's archived-worktree cleanup
setting. By default, cleanup removes generated checkouts only when they have no
uncommitted edits or untracked files; ignored files, including `.env`, do not
protect a checkout. Disabling archived cleanup or finding protected local changes
keeps the checkout while completing the archive. Archive retains the Session,
Worktree identity and directory metadata, queued inputs, conversation/tool
history, terminal transcripts, and audit. Compact Git refs and the ownership
manifest preserve each checkout's last committed HEAD for restoration; named
branches are retained, and discarded local files are not recoverable through
restore. Workspace source directories are never removed. The machine must be
online, and archive completes after live resources have closed and the configured
cleanup has completed or retained the checkout. Cleanup failures remain retryable.
Restoration reuses retained checkouts with their local changes intact, or recreates
removed checkouts detached at the same paths and saved commits. It keeps the same
Session identity and returns it to the active list without starting processes. A later message
resumes the provider where supported; opening a terminal can create a new shell
while retaining old terminal history.
Archived Sessions remain owned by their Workspace and continue to prevent its
deletion until the Session is deleted. Deletion removes its Session and Worktree
records, ownership manifest, commit refs, and any remaining generated checkouts.
Archive does not invoke Session or Worktree record destruction.

Each Team runtime also checks for eligible generated checkouts 60 seconds after
startup, then every 15 minutes. Host preferences enable archived, merged,
five-day inactive, six-day settled, and unchanged cleanup by default. Settled
cleanup requires the latest turn to have completed; zero days means the next
pass. Git-based cleanup waits for a completed turn, refreshes the remote default
branch, and requires all checkout commits to be included in that branch. Merged
cleanup additionally verifies merged GitHub PRs using the Session author's current
authorization. Automatic cleanup skips live turns, pending input or approvals,
viewed Sessions, and running user terminals. It archives eligible active Sessions
while retaining their history and restoration refs. The
[Session guide](agent-sessions.md#worktree-cleanup-preferences) defines the criteria,
local-file protection choices, and race checks.

For example:

```text
Machine: development-box
  Workspace: storefront
    Directories:
      /code/storefront-web  [default]
      /code/storefront-api
    Session: investigate checkout failures
      Worktree: automatically generated checkouts for this Session
```

Each checkout retains its own Git state. Resource IDs are independent of names,
paths, and repository URLs. Resources on different machines remain distinct even
when they share a repository remote.

A terminal's scope determines its association and access policy. Its cwd can
change without reparenting the terminal. Machine and workspace terminals need no
placeholder worktree. Resource ownership itself does not sandbox a shell's
filesystem access.

### Catalog persistence

`deskfleet-store` persists resource catalogs with SeaORM. The first schema
contains `teams`, `machines`, `workspaces`, `workspace_sessions`, `worktrees`, and
`worktree_directories`. The main Worktree stores each Workspace's configured
paths; Session-owned Worktrees store derived paths. Shared types in
`deskfleet-model` remain independent of the ORM.

Resource primary keys and foreign keys are signed 64-bit integers, allocated by
their owning catalog database. SQLite uses `INTEGER PRIMARY KEY AUTOINCREMENT`;
the same SeaQuery migration renders PostgreSQL `BIGINT` identity columns.
Resource IDs cross JSON boundaries as decimal strings to preserve precision in
JavaScript. They are unique within their resource table and catalog database,
not independently allocated identities that can be merged across databases.
Identities such as public user IDs that need to conceal internal numbering use
UUIDv7 instead; no user table is introduced in this schema.

Parent foreign keys enforce the resource hierarchy. Teams and machines with
children cannot be deleted. A Workspace with Sessions cannot be deleted; deleting
one without Sessions removes its main Worktree and directory rows. Session deletion
cascades to its managed Worktree. Main Worktrees have no Session ID, and each
Workspace has exactly one main context. Directory rows are keyed by Worktree and
position, with no name column. Paths must be nonempty and unique in the ordered
collection; filesystem validation belongs to the daemon.

Workspace creation and updates write the main Worktree and its nonempty directory
collection atomically. Reads preserve directory order. The default directory is
always the first path, so no separate default flag can diverge from ordering.
Local catalog snapshots read Workspace and machine-scoped Session contexts in
one transaction. Collection reads batch child rows; machine-scoped Session
selection stays in SQL instead of expanding every Session ID into a parameter.
The store is a persistence boundary, not an authorization boundary.

`deskfleet-migration` owns explicit, reversible SQLite catalog migrations. The
central server uses independent PostgreSQL migrations in `deskfleet-control-store`
and applies them before accepting requests. Central storage owns user identities,
login sessions, Team policy, enrollment, peer grants, and replicas qualified by
internal registration and local resource IDs. `cp_machines` owns the public
Machine identity and its proof-token hash. `cp_machine_registrations` owns the
Team association and enforces `UNIQUE(machine_id, team_id)`, including revoked
rows. Catalogs, history, search, quota admissions, peers, and realtime routes
reference its internal registration ID. Public responses continue to expose the
shared Machine ID together with their Team scope.

Both stores use SeaORM entities for persisted records and SeaQuery builders for
joins, bulk operations, CTEs, and atomic updates. Runtime table and column names
come from their typed schema mappings; do not concatenate SQL or build queries
from string predicates. The local journal has its own entities alongside the
resource catalog. Central projections without a primary key use typed SeaQuery
identifiers rather than inventing an ORM key. Database transactions, lock order,
conflict predicates, pagination, and single-statement snapshot boundaries remain
part of the persistence contract.

The narrow runtime expression exceptions are PostgreSQL `EXTRACT(EPOCH FROM ...)`
and ordered JSON aggregates, which SeaQuery cannot express directly. Their
arguments, including column references, still come from typed expressions.
Historical PostgreSQL DDL/functions/triggers and the SQLite table-rebuild and
expression-index migrations retain static engine-specific SQL. These exceptions
do not permit interpolated runtime queries. Both stores have integration tests
against their actual database engines, including generated-query plans and a
check that every central table/column mapping resolves against the migrated schema.
See the [server guide](../../apps/server/README.md) for configuration and migration
commands.

After acquiring host discovery, the daemon loads `machine-registrations.json`,
which maps `(server URL, Team ID)` to each runtime directory. It opens each
registration's `catalog.db` through the thin `NativeCatalog` napi binding. The
first registration uses `machine/`; additional registrations use
`machines/<uuid>/`. Each catalog retains its own persistent origin and integer
machine/resource IDs. Enrollment binds that catalog to its central registration.

The host's private `machine-identity.json` contains an `identityToken` used to
prove the shared physical Machine identity during enrollment. The server stores
only its hash. Its role differs from each registration's execution token in
`central.json`: Team membership authorizes enrollment, the identity token proves
the Machine being joined, and the execution token authorizes only that Team's
control connection and synchronization. The public Machine ID cannot establish
that proof. Ordinary host status lists registrations without either secret;
explicit enrollment preparation returns the private bundle for a chosen backend
and Team.

On upgrade, the daemon adopts the old `machine/` directory or the directory named
by `active-machine.json` in place, preserving absolute checkout paths, catalog
origin, and history. Its former execution token seeds the host identity proof.
PostgreSQL migration 22 preserves the original public Machine and registration
IDs, backfills the corresponding proof hash, and moves existing resource foreign
keys to the registration. No source files or SQLite resources are copied.
Earlier unauthenticated development data outside the registered machine directory
is not imported.

Machine removal revokes only the selected Team's credential and access without
removing the user's Team membership or stopping accepted execution. HTTP requests
retire the daemon's stored credential only on a JSON `401` response with
`error.code = "machine_credential_rejected"`, issued when the backend rejects
the machine token. Generic `401`/`403` responses, including gateway errors and
user or quota denials, fail the request without retiring the machine. Signaling
retains its explicit `4401`/`4403` credential-rejection close codes.
Preparing the same backend and Team again reuses its directory and origin.
After removal, re-enrollment reactivates the same association and rotates only
its execution token; Workspaces, Sessions, history, and other Teams' runtimes are
retained. A rejected credential makes the daemon close that registration's peers
and persist the logout. Both steps finish before the cleanup settles. If either
fails, the next re-enrollment runs the cleanup again before verifying the new
token. A repeated failure fails only that attempt, so a fault that clears never
requires a daemon restart. Active registrations cannot be overwritten by a new
token. Adding a different Team creates a separate empty catalog under the same
public Machine ID.

Revoked registrations retain their durable Session admission receipts but do not
occupy Team capacity. Reactivation checks retained unarchived Sessions and live
admissions together with the Team's current usage under the same Team lock used
for new Session creation. It fails with `active_session_limit` if reactivating
them would exceed the current plan. Reconnected daemon reconciliation confirms or releases
the original generations from its durable local outcomes.

Authenticated backend management exposes catalog queries, Workspace
create/update/delete, and Session create/archive/restore/delete under
`/api/teams/{teamId}/machines/{machineId}/...`. The server resolves the pair to
its registration before checking permissions or selecting a daemon connection.
Presence and catalog-change events carry both Team and public Machine IDs. The
daemon validates Workspace paths as absolute, existing directories. There are no manual
Worktree mutations. Changes synchronize to the central catalog and notify Team
clients. Workspace deletion never removes its configured source directories,
and retained archived Sessions block deletion.

The shared folder dialog lists directories through backend RPC on the selected
daemon. It returns the current path, parent, home, roots, and child directories.
Clients treat paths as opaque so browsing follows the target machine's rules.

Worktree Session creation allocates a durable ID and creates Git worktrees beneath
`<machine directory>/session-worktrees/<session ID>/` by default. The host's
`<daemon directory>/worktree-settings.json` can select an absolute root directory,
configured through Desktop Settings → Worktrees → Storage. Each new
worktree Session reads the current preference and creates custom checkouts under
`<root>/<catalog origin>/<session ID>/`; the catalog origin keeps repeated local
IDs in different machine registrations separate. A changed root affects new
Sessions without restarting the daemon or moving existing checkouts. An
unavailable configured root fails creation instead of falling back to the
default disk. Directory Sessions continue to use their Workspace paths.

Ownership manifests remain beneath the machine's `session-worktrees/` directory
and record custom checkout locations independently of the current preference.
Provisioning failure rolls back partial checkouts. Archive prepares committed HEADs
in compact Git refs and the manifest before changing archive state; a missing
recoverable commit fails the request without stopping resources or changing that
state. It refreshes the retained HEADs after shutdown before removing checkouts;
restoration uses those saved locations regardless of the current root preference.
The adjacent host-level `worktree-preferences.json` stores branch naming and
cleanup rules. Each Team runtime reads the current rules on its cleanup pass;
archived checkouts retained by local-change protection can be reclaimed after
those changes are committed or the protection rule changes. Disconnect itself
never destroys checkouts. Deletion removes retained manifests and commit refs as well as any
remaining checkouts; the same destruction path supports provisioning rollback.

Electron reaches the backend through its main-process transport and narrow
preload bridge. Web uses its browser transport. `VITE_DESKFLEET_SERVER_URL`
selects the backend at build time for both clients; the UI cannot change it.
Desktop and Web development default to `http://localhost:8080`, while production
Web builds without that variable use the page's origin. Saved desktop account
addresses only scope credentials to that backend and never override the compiled
choice. Web authentication uses HttpOnly cookies, without storing the backend
address in browser storage.
Both retain an independent client adapter and store scope for each opened
Machine in the selected Team. Persistent client resource keys include server,
account, and Team as well as Machine and local resource IDs where applicable.
Selecting another Machine changes the active route view while preserving the other resource trees, drafts, and Agent and
terminal peers. Sidebar navigation selects the owning central Machine before
opening its local resource; integer local IDs do not identify resources across
machines. Closing the account, changing Teams, or removing a Machine releases
the affected scopes and connections. The UI displays synchronized history
while a machine is offline and attaches through WebRTC for remote live Agent,
Git, and terminal operations. Desktop and browser clients (outside iOS
standalone Home Screen WebClips) can open an individual Session in a focused
standalone window without the workspace sidebar; Electron keeps one window per
Team, Machine, and Session. On iOS devices where `UIApplication.supportsMultipleScenes`
is true (such as iPadOS Split View, Slide Over, and Stage Manager) and on Android,
the Capacitor client supports multiple peer windows, isolates native viewer,
port-forwarding, and audio-capture ownership per window, synchronizes saved
credentials across sibling WebViews, and opens requested Sessions in a new
native window (`requestSceneSessionActivation` on iOS; an adjacent multi-task
`SessionWindowActivity` on Android, while `MainActivity` retains `singleTask`
auth-callback handling and relays sign-in callbacks across open windows). The
local transport below replaces
WebRTC for those messages when Electron operates its own machine.
The working directory remains separate from terminal
ownership. Failed Session provisioning remains visible without a fabricated
Worktree; terminal transcripts stay solely on the daemon.

## Daemon and session lifecycle

Settings → Appearance belongs to the client viewing the team. Language, color
theme, interface font, terminal font, and terminal palette are saved under
`appearance` in the desktop profile's `preferences.json` (migrating legacy
`appearance.json`), or in browser-local storage for Web. They do not modify the
selected machine or synchronize through the backend. Changes apply to existing
client windows, including native desktop chrome and menus; new windows load the
saved preferences before mounting their UI. Font fields accept CSS `font-family`
lists, with an empty value restoring the application default. Theme cards preview
the application palette. The terminal font editor uses the same xterm surface as
live terminals, and its ligature preference updates both the preview and existing
terminals without recreating them. Terminal presets and per-color overrides also
update existing surfaces; [terminal appearance](terminals.md#appearance) describes
the palette and padding behavior.
Malformed or invalid saved desktop appearance uses defaults without rewriting
the file until a successful edit. Filesystem read errors remain visible errors.

Settings → Developer settings (`/settings/developer`) is the entry list for
developer tools and configuration. NAT diagnostics owns a separate child route,
`/settings/developer/nat`, including its transient test state and results. Links
within settings replace the history entry so **Back to app** retains the original
application destination. The NAT test uses the current DeskFleet installation's
configured STUN service from the computer running Electron,
independently of the selected Machine and the hosted daemon. The sandboxed
renderer invokes a parameterless, trusted-main-frame IPC capability. Electron
reads deployment-owned STUN URLs from authenticated `GET /api/network-configuration`
and selects the first IPv4 UDP-compatible `stun:` endpoint in deployment order.
It does not create a peer grant or accept a renderer-supplied server. Reusable UDP
probing lives in `deskfleet-native` behind a thin async napi-rs binding. Tests run
only on request and have bounded lifetimes. Results are transient and are not
sent to the backend. The Web client explains that this test requires the desktop
app because browser ICE gathering cannot perform RFC 5780 behavior discovery.
Mapping and filtering observations remain separate; conventional NAT labels are
derived from them. Missing server support or failed probes remain explicit
incomplete results. See [NAT diagnostics](self-hosted.md#nat-diagnostics) for the
STUN server requirements.

The daemon runs as the OS user whose files, credentials, and tools the agents
use. Closing a window or losing a connection must leave ongoing work running.
Local clients connect over authenticated IPC, such as a Unix-domain socket or
Windows named pipe.

Desktop Settings has a persistent **Allow this machine to be controlled**
preference, backed by the existing `localAgentEnabled` setting. Fresh installs
choose whether to enable it after sign-in, before the local daemon starts.
Existing installs retain their saved preference. The app bundles
`@deskfleet/daemon` and starts it in its own main process, with the bundled native addon and runtime. The daemon's lifetime is the
app's: it keeps running while the app sits in the tray with no windows, and the
app waits for its cleanup before exiting. The app never spawns a separate daemon
process. The standalone Bun executable is the headless distribution of the same
daemon and runs independently of any desktop app.

On Windows, an optional Rust desktop service supplies access to an already
logged-in console session while Windows is locked. It is installed separately
from the user application through an administrator-approved setup action and
runs as LocalSystem. It launches desktop-only workers in the requesting console
user's OS session. Those workers own capture, encoding, and input; the user daemon
retains Team authorization, WebRTC peers, Agents, files, and terminals. Authenticated
local named pipes carry desktop commands and encoded packets. The service does
not host a second business daemon or provide remote login after logout.

The desktop host places daemon discovery and data in `<userData>/daemon`, using
Electron's existing profile selection, including `--user-data-dir`. All desktop
daemon consumers use that directory. Standalone headless daemons default to
`~/.deskfleet`, with `DESKFLEET_DAEMON_DIRECTORY` as an override. The desktop host
ignores that environment variable and does not import data from the headless
directory.

On macOS, Linux, and Windows default profiles, the desktop host stores Session
attachments and default Session worktrees under
`$XDG_DATA_HOME/deskfleet/daemon` (or `~/.local/share/deskfleet/daemon`) on
macOS and Linux, and `%LOCALAPPDATA%\deskfleet\daemon` on Windows. This layout
keeps agent files outside configuration directories that terminal sandboxes
block and avoids spaces in default macOS worktree paths. Profiles started with
`--user-data-dir` keep all files inside `<userData>/daemon`.

Desktop first-run setup uses a welcome page: account sign-in, a choice to allow
control of this machine, then permissions for the selected capabilities. The
choice uses the same setting as Preferences. Declining stops the local daemon
and skips Full Disk Access, screen recording, Accessibility, and the optional
Windows desktop service. It leaves the client able to control other machines.
macOS still offers Local Network access for connections to other machines.
Enabling starts or reuses the local Agent, then macOS guides Full Disk Access,
screen/system-audio recording, and Accessibility. Windows offers optional remote
control while locked. Linux Wayland guides screen sharing and keyboard/mouse
control through its desktop authorization dialog. Linux X11 checks access to the
existing X server and skips Portal permission steps. Linux also guides AUV's own
screen and input authorization on every backend, because its Portal requests need
AUV's installed desktop identity. macOS and Windows need no separate AUV step;
their AUV backends use the executable's existing TCC and Windows input grants.
Linux has no Full Disk Access or macOS System Settings instructions.

The host saves the current step and a `machine-control` flow marker under
`onboarding` in `preferences.json` under its user-data directory (migrating
legacy `onboarding.json`) and resumes it after restart.
Unfinished files from the earlier permission-first flow return to sign-in and
the machine-control choice before daemon startup. Migration retains their next
permission, or remembers that an old account step already finished its applicable
permissions. If that profile had control disabled, enabling it now offers the
newly applicable daemon permissions without replaying client networking. This resume marker is
cleared after the choice succeeds. Account and machine-control steps do not start
the daemon. A profile with an existing account or desktop settings but no welcome
file is treated as finished and retains its startup preference. Completed setup
is not repeated. macOS retains permission guidance when an enabled Agent fails
to start. Linux preserves a saved Portal step while disconnected; when a later
hello identifies X11, the host keeps AUV's applicable step and drops the
now-unneeded Portal guide. Users can defer individual permissions without
blocking unrelated Agent work.

AUV authorization belongs to the Linux desktop host, separate from daemon
permission events. At startup the host runs metadata-only `doctor --portal-setup`
before exposing the bundled binary, then logs and tolerates failure so unrelated
Agent work still starts. Welcome and Settings → Permissions invoke
`doctor --portal-setup --portal-authorize --json` only on an explicit
authorization action; entry, focus, and refresh use the silent `doctor --json`
diagnostics. Authorization installs AUV's desktop identity and requests its own
screen and input grants. Ordinary local AUV CLI and MCP operations share the
default user Portal state across worktrees. No token is copied into Team catalogs
or renderer state. The UI reports saved authorization from identity and restore
records rather than asserting a live grant. Revocation, unsupported persistence,
and AUV's separate clipboard consent can still require a later prompt. The app
owns and aborts pending doctor helpers on quit; completed welcome progress
remains complete. macOS and Windows construct no AUV controller, add no welcome
step, and spawn no doctor command.

Local Network access belongs to the desktop client, independently of its local
Agent. Its welcome action calls a Rust native helper in Electron's main process.
Following Apple's [Local Network privacy guidance](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy),
the helper attempts UDP connections to randomized link-local IPv6 addresses on
broadcast-capable interfaces without sending packets. This is a best-effort
request trigger, not a permission-status check. macOS provides neither a general
silent status API nor a direct request API, so the UI reports only that the
request was attempted, or that no suitable network was available. It never
labels an attempted request as granted. The user can open the fixed Local
Network settings pane, continue, or skip. Opening the page, returning to it, and
refreshing its state never trigger a network request.

After acquiring discovery and initializing local IPC, a macOS desktop-hosted
daemon checks permissions without prompting, reporting `checking` while that
silent inspection is pending. The welcome page requests these daemon permissions
through authenticated local IPC; native checks and requests run in the owning
daemon process. Returning from System Settings refreshes checks without opening
another prompt. Standalone startup requests its permissions automatically.
Full Disk Access requires enabling the host app or executable in System Settings
and may require restarting that host. File previews have no separate consent
button or per-Session dialog. On Linux Wayland, both hosted and standalone daemons
request combined screen and input access at startup. A daemon-owned portal
session supplies both Linux welcome permission steps; the guide shows pending
authorization and existing grants, and offers an explicit retry after denial.
Refreshing or advancing the guide does not request another grant. The session
and local restore token allow unattended viewer reconnects while the
user's desktop is logged in and unlocked. Viewer lifetimes do not own that grant;
daemon shutdown closes it. Linux X11 uses authenticated access to the current
X server without a Portal session or saved grant, and reports successful access
as `not-required`. Native access, capture, and input share the process-wide Linux
backend choice; Wayland environments never fall back to Xwayland. See
[native media](media.md) for backend selection, restoration, and runtime
requirements. Settings displays OS permission status separately from daemon
availability; capture and encoding start only on explicit use.

Settings → Permissions revisits the applicable permission checks and requests
after welcome setup is complete, without resetting its saved progress. It checks
silently on entry, on an explicit recheck, and when the window regains focus.
Only a permission action opens authorization or requests access. These controls
belong to this computer even when a remote Machine is selected. Local Network
retains its request-attempt status and links to System Settings for confirmation;
Wayland screen and input permissions share the same authorization session.
The welcome screen-sharing step and Settings → Permissions explain multi-monitor
selection when the desktop offers a picker and retain an explicit action to
authorize screen sharing again after authorization. That local screen-sharing
request replaces the shared Wayland
session and its saved selection; it stops active capture/control while fresh
consent is pending. Refreshes, startup restoration, and input retries keep their
existing authorization behavior.

Startup reuses an authenticated standalone daemon only when it was explicitly
configured to own the same `<userData>/daemon` discovery directory. Explicitly
disabling the preference sends authenticated shutdown and waits for the discovery
lease to be released after cleanup. It ends live terminal processes but retains catalog and
terminal history. Quitting the app closes the daemon it hosts in the same way;
a reused standalone daemon is only disconnected. Disabling auto-start does not
kill a separately started daemon when the app next launches. Startup/shutdown
errors and retries appear in Settings.

The desktop app stays resident in the system tray (the macOS menu bar or the
Windows notification area), so its daemon and notifications stay available.
Closing its window or using an ordinary quit command hides it. The tray menu,
OS session end, or a termination signal quits the app and its hosted daemon.

Packaged Electron clients check the public GitHub release feed at startup and
every 30 minutes, including while hidden in the tray. Settings → Updates displays
the installed version and offers an explicit check against the same feed. Opening
the page only reads updater state; checking never authorizes installation.
Preferences enables automatic background downloads by default. When enabled,
Preferences also shows **Pause on metered networks** and, on desktop, **Install
updates on quit**. Both sub-preferences default to on and keep their values when
automatic downloads are disabled. The main process saves these preferences under `updates` in `preferences.json`
(migrating legacy `updates.json`). Existing files without one of the
sub-preferences use the default.

Before an automatic download, the native library reads the current OS network
cost: NetworkManager's primary connection on Linux, Windows connection cost,
and Network.framework expensive/Low Data Mode on macOS. Unknown or unavailable
cost is treated as unmetered. While an automatic transfer is active or deferred,
the main process checks cost every ten seconds. A metered connection cancels the
background transfer without an install error; an unmetered connection starts it
again. Disabling automatic downloads also cancels an active background transfer.
Explicit installation permits downloading regardless of network cost or the
automatic-download preference, including a background transfer it has joined.
The main process owns the updater and its state. The sandboxed renderer reads
snapshots and subscribes through a narrow preload API. When **Install updates
on quit** is disabled, the lower-left sidebar offers an update whenever a newer
stable version is available. When **Install updates on quit** is enabled, the
sidebar stays hidden unless installation fails, while Settings → Updates still
shows status and lets the user install immediately. Clicking **Update and
restart** downloads the update if needed, closes the hosted daemon and peer
services, and then installs and restarts the app.

When **Install updates on quit** is enabled and the user quits from the tray,
the tray hides and the main process closes hosted services immediately. If a
background download is still running, the main process waits for that download
to finish before running a silent install without relaunching. If the user
launches DeskFleet again during that wait, the main process cancels the
download and relaunches DeskFleet. OS shutdown, process signals, and in-app
restarts skip quit installation. When a downloaded update is ready to install on
quit, the tray quit item shows the target version. Failed downloads or
installation preparation can be retried. If installation fails after services
have stopped, retry the update or quit and reopen the app before continuing
work. Web clients and development launches do not check for desktop updates.
Release artifacts and feed metadata are described in
[CI notes](ci.md#tagged-releases).

The Capacitor Android client uses the same update interface, checking at launch
and whenever the app returns to the foreground, and chooses its update backend
from the OS installer package name:
- **Google Play installs (`com.android.vending`)** use Google Play flexible
  in-app updates. Play reports only the available versionCode; the client
  derives the displayed version from the Gradle versionCode formula. Clicking
  the offer opens Play's consent dialog, downloads, and then restarts into the
  update. Automatic download opens that dialog as soon as a check finds an
  update and waits for a click before restarting; a declined version is not
  offered again automatically until the next launch. The same default-on
  metered preference uses Android's active-network cost to defer automatic
  consent dialogs. Launch/foreground checks and preference changes re-evaluate
  it; manual installation bypasses it. Google Play owns transfers after consent,
  so DeskFleet cannot pause an already accepted Play download.
- **APK installs** check GitHub's `releases/latest` endpoint for a newer stable
  `deskfleet-<version>-android-arm64.apk` asset. Clicking the offer opens that
  signed APK URL in the system browser without requiring
  `REQUEST_INSTALL_PACKAGES`; automatic background download is unavailable and
  omitted from Preferences.

Web clients use the browser Notifications API for task completion and pending
input alerts while the page is running. Web and Electron share the account-wide
task monitor, including its history baseline and event deduplication. The Web
account shell owns its monitor and live notifications across machine changes.
It observes Sessions only while browser permission is granted, the notification
switch is on, and at least one alert type is enabled. Losing eligibility or
leaving the page stops observation and dismisses live alerts. Re-enabling
alerts or returning from the browser's page cache starts a fresh baseline
when eligible. Account changes also dismiss existing alerts.

Browser onboarding offers an explicit **Enable notifications** action before
continuing into the account UI. Only that click, or the corresponding action in
Notifications settings, requests browser permission. Denial, dismissal, and
skipping do not block setup. The onboarding decision and notification preferences
are stored per browser origin; the master and event switches remain independent
of the browser's permission. Settings reports denied or unavailable permission.
There is no browser push delivery after a regular browser tab closes.

Native mobile clients (Capacitor iOS and Android) use OS push notifications
through `@capacitor/push-notifications` rather than the in-page browser
notification monitor. When device notification permission is granted and the
account is signed in, the client registers its APNs or FCM device token, UI
locale, and notification preferences (`enabled`, `taskCompleted`,
`taskNeedsInput`) with the central server at `PUT /api/push/subscription`. The
registration is bound to the current `cp_login_sessions` row and cascades on
logout or session revocation. During `POST /api/daemon/history`, newly inserted
completed turns and pending permission or elicitation events for an active,
ready Session dispatch localized push notifications (including the Session
title and tool name, prompt, or assistant reply snippet) to participating Team
members' registered devices via `armature-push` (APNs HTTP/2 token
authentication and FCM HTTP v1). Unregistered or invalid device tokens reported
by APNs or FCM are deleted automatically. Tapping a notification opens
DeskFleet and selects the target Team, Machine, and Session.

The daemon is the ACP client and owns local agent processes or adapter
connections. Each AgentSession belongs to a Workspace and captures its Worktree execution
context at startup; later edits to the Workspace must not silently retarget a
running session. Additional directories are exposed through the provider's
supported configuration or tools.

Settings also has an **Agents** section for the target machine's providers.
The daemon owns their names, templates, binary paths, and environment overrides
in `<daemon directory>/agent-providers.json`. Templates are immutable after
creation. A Session retains its configured provider ID, and each new provider
process resolves the current settings. Editing or removing a provider does not
stop existing processes or delete their history; a removed provider cannot
start again. Provider launch settings remain outside the Session journal.
The same daemon probes executable paths during provider creation. Explicit
installation and login actions run in machine-owned terminals, using official
installers or pinned vendor downloads and the selected CLI's authentication
command. Their output and input reuse the terminal channel. Connection tests use
existing credentials and never start interactive login. See
[provider configuration](agent-sessions.md#provider-configuration).

The Codex template connects Codex CLI through the bundled
[Codex ACP adapter](https://github.com/agentclientprotocol/codex-acp). The Claude
Code template connects Claude Code CLI through the bundled
[Claude Agent ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp).
Both bundled adapters advertise strict steering with an idle `promptRequired`
outcome, so the daemon retains ownership of any new turn. The Codex patch
implements that boundary; the Claude patch advertises its existing implementation.
The Cursor template launches the installed Cursor CLI directly as `agent acp`;
Cursor speaks ACP and does not use a bundled adapter. The process starts in the
Session worktree's first directory. Cursor ACP loads project skills, rules, and
subagents from that launch directory; the `session/new` working directory still
selects file tools. After initialization it
calls `authenticate` with `cursor_login` when Cursor advertises that method,
except during connection tests, which use credentials loaded at CLI startup.
Cursor's question and plan requests use shared elicitation decisions; its todo,
task, and image notifications become structured conversation activity.
The Grok template launches the installed Grok CLI directly as `grok agent stdio`.
It authenticates with `xai.api_key` when `XAI_API_KEY` is set, and otherwise with
`cached_token` after `grok login`. Grok's plan-interview discussion and skip
actions use the same audited question flow as ordinary answers.
The Oh My Pi template launches the installed `omp` CLI directly as `omp acp`,
using its existing provider credentials. Its native ACP server supplies session
configuration and supports client filesystem, terminal, and MCP integration.
The CodeBuddy Code template launches the installed `codebuddy --acp` in the
Session worktree's first directory. It uses the CLI's cached login or
`CODEBUDDY_API_KEY`; the daemon never calls its interactive ACP `authenticate`
method during startup. Settings uses Tencent's standalone installer and a
separate login terminal, so installation does not require system Node.js/npm.
The CodeBuddy edition switch writes the existing provider environment setting:
`internal` for China and `public` for international, shared by setup and sessions.
The DeepSeek Harness template launches `dsh --profile acp`. The headless
daemon discovers an installed CLI on the executing machine. An explicit binary
path selects a specific external CLI. DeskFleet Desktop runs bundled dsh in an
Electron Node-mode child process and ships the pinned package tree in resources.
`packages/dsh-runtime` owns the Desktop launch, deployment, and runtime smoke
checks. The immutable runtime is shared by registrations, while provider
environment overrides remain registration-owned.
Automatic discovery on headless daemons supplies a registration-local
`DSH_HOME` unless the provider has configured one explicitly. An explicit
binary path leaves the external CLI's environment and credentials under
operator control.
Bundled login, credential detection, and ACP launches share a credential file
under the registration directory. Their Harness home, profiles, and persisted
session history stay in their existing locations. An explicit provider `DSH_HOME`
selects that home's credential store instead.
The runtime package owns a separate browser-login helper using Harness's official
credential, authorization, account, and loopback callback services. Settings runs
that helper in an ordinary setup terminal. A remote browser can return its full
callback URL through that terminal; the helper only forwards it to its own exact
loopback callback, where Harness validates state and PKCE. Credentials remain on
the executing machine. The ACP launcher selects `deepseek-account` when an account
credential is stored, unless an API key is configured. API-key configurations keep
`deepseek-official` and optional `DEEPSEEK_BASE_URL`. Detection reports local
credential availability, not a network validation of the account or key. The ACP
server itself still advertises no interactive authenticate methods. Explicit
external executables keep their own launch and credential setup.
The Antigravity template launches Google's Antigravity CLI (`agy acp`) and uses
its cached local credentials. Settings installs the CLI through Google's official
installer and runs `agy acp --login` for terminal sign-in. Discovery reads
credential status with `agy login --status`, and quota reads run `agy usage --json`.
The shared
`AgentProvider` interface accepts a user-facing name, an optional binary path,
and environment overrides. Provider-specific code selects the process; the
[ACP TypeScript SDK](https://agentclientprotocol.com/libraries/typescript) handles
initialization, session creation and forking, prompts, cancellation, and session updates.
The SDK's unstable profile supplies `session/fork`; the negotiated ACP protocol
version remains `1`, and forking requires the provider's advertised capability.
Each bundled adapter uses the installed CLI and its credentials. Adapters run as
child processes; the headless executable reuses its embedded Bun runtime.
The generic ACP template launches a stdio ACP executable directly. Empty binary
paths use the host's DeepSeek runtime selection or the template default (`codex`, `claude`,
`agent`, `grok`, `pi`, `omp`, `codebuddy`, `agy`, or `acp-agent`), and configured environment
values extend the executing daemon's inherited environment. New installations
start with no configured providers; users add them in Settings → Agents using
the machine's executable discovery, installation, and login actions. The
new-session composer chooses among the machine's configured providers. See
[Agent Sessions](agent-sessions.md) for configuration and lifecycle details.

The current agent CLI creates one ACP session per prompt invocation. With
`--workspace-id`, it asks the running daemon to allocate a managed Session and
uses its first derived directory as cwd. It closes the provider process before
destroying that Session and its generated Worktree, including on prompt or
initialization failure. Direct `--cwd` invocations remain outside the managed
Workspace lifecycle. Provider session IDs remain separate from database Session
IDs. The CLI forwards ACP updates without converting them into a history schema.
Permission requests require a client callback; without one they are cancelled.
The CLI cancels them explicitly. The ACP client advertises UTF-8 text-file reads
and writes on the executing machine, scoped to its open provider Session. It does
not advertise terminal capabilities. Managed Agent Sessions additionally provide
ACP v1 terminal callbacks using the daemon's terminal service. Those command
terminals belong to the Session's Worktree, retain their transcripts after ACP
release, and expose only read-only output to human viewers. The terminal
message transport carries their output without copying it into conversation history.

ACP capability negotiation determines which operations an adapter supports.
Managed sessions, imported history, resumed sessions, and attachment to an existing CLI
process are distinct capabilities. ACP alone does not guarantee live attachment;
a tmux connection can expose the CLI without providing structured ACP control.

The [Agent Session service](agent-sessions.md) persists provider identity,
inputs, execution turns, command audit, permissions, user questions, and an ordered event journal
in the daemon's SQLite catalog. Clients connect to a daemon ACP facade through
the remote DataChannel or local message channel; the daemon remains
the sole ACP client toward each provider process.
Credentials remain on the executing machine. ACP approval callbacks do not confine
agents that execute tools directly.

Structured plans, context compactions, child-agent activity, and session messages
are projections of this same journal. Provider child Session IDs remain scoped
to their declaring parent and connection; they do not allocate separate
DeskFleet Workspaces or Worktrees. Their original provider IDs are retained, and
child updates cannot replace the root Session's configuration, title, command
catalog, or usage. Transient authentication status and user notices travel through
a separate live channel and are excluded from the journal and history caches.

The composer discovers model, reasoning, mode, and additional select or boolean
options from the provider through the same ACP facade. Provider labels, categories,
and option groups are retained; unknown categories remain usable. Draft discovery
uses a temporary provider session in the Workspace's default directory without
creating a managed Session or Worktree.
Session creation applies the selected configuration before delivering prompts;
existing Session controls change these choices between turns on that Session's
provider connection. A Session's provider identity changes only through an
explicit Agent switch between turns, which starts a fresh provider conversation
without transferring prior context; clients warn about the lost prompt cache.
Configuration options and confirmed changes use the existing ACP event journal
so attached viewers can follow them. Arbitrary option values are restored with
the common controls on resume, fork, and draft-probe replacement; explicit model
changes accept the new model's dependent defaults.

Composer completions share this provider discovery for `/` commands and supported
`$` skill invocations. `@` file search runs on the target daemon across the
Workspace draft or Session's captured directories; draft references resolve in
the new Session's context after creation. `@` Session references use the existing
MCP history tools within the same Workspace, including archived conversations.
These references share attachment serialization and do not expand delegated
authority. Machine-scoped composition has no `@` candidates. The
[Agent Session guide](agent-sessions.md#composer-references-and-commands) owns
completion, serialization, and command queue semantics.

Composer dictation is a capability of the device displaying the UI. Its
device-local preference defaults on; the microphone button appears only when
the host reports a supported recognizer for the UI language. Chrome uses its
Web Speech service, macOS and iOS use Apple's Speech framework, Android uses
the installed system recognition service, and Windows uses an installed SAPI
dictation engine. Other hosts have no dictation entry point. System recognition
may use the platform provider's online service; no bundled model or application
ASR service is involved.

The shared composer shows only a microphone-level waveform during recognition.
Partial and final transcripts update the dictated range directly in the input;
cumulative results replace that range instead of appending duplicate text.
Editing within the dictated range stops recognition and preserves the user's
edit. Stopping or canceling retains text already entered, and no operation sends
the draft automatically. Changing Team, Machine, Session, language,
or the preference, submitting the draft, hiding the page, or closing the composer
cancels recognition. Desktop IPC restricts control and events to the owning
trusted renderer and cancels capture when its window hides or closes. Native
speech operations live behind the Rust/napi-rs boundary on desktop and the
Capacitor bridge on mobile; they do not belong to the selected remote daemon.
macOS distribution includes microphone and speech usage descriptions. The
desktop dev launcher prepares a cached, ad-hoc-signed `DeskFleet Dev.app` with
the same descriptions and a separate development bundle ID, allowing dictation
testing with Vite hot reload. A plain Electron host without those descriptions
does not advertise speech support; use the repository's dev launcher.

All authorized users and devices can operate on a Session concurrently, without
control ownership or transfer. Commands record the initiating user and source
machine separately from the executing machine. Pending inputs appear in a shared
candidate backlog; users can also explicitly steer the active turn when the
provider supports it. The daemon coordinates input delivery and permission
decisions and structured user questions, with the first valid response resolving
each shared request.
Reconnecting clients attach by journal cursor without resubmitting inputs.
Disconnect never grants approval or stops the Session.

Daemon restart recovery depends on the provider and terminal backend. Reconcile
stored history with available processes and report interrupted sessions. On
supported Unix systems, tmux can keep terminals alive across daemon restarts;
other PTY backends expose their own recovery capabilities.

## Remote access and coordination

Machines make outbound connections to the central server. Peer connections are
created on demand.

| Traffic | Transport |
| --- | --- |
| Authentication, enrollment, catalog, and history | HTTPS |
| Workspace, Provider, and machine-settings management | HTTPS API; server authorizes and forwards to the owning daemon |
| Presence, history synchronization, and WebRTC signaling | Authenticated WebSocket or HTTPS streams |
| Terminal dial, hangup, catalog and lifecycle events | Authenticated backend management and notifications |
| Interactive operations, Git queries, terminal I/O and resize | WebRTC DataChannel remotely; direct authenticated channel locally |
| Agent prompts, steering, permissions, and live Session events | ACP and DeskFleet extensions over the remote DataChannel or local channel |
| File browsing, transfer, and Agent file references | Authorized files stream on the shared Mux peer, or a legacy files WebRTC DataChannel |
| Client and machine-hosted Agent loopback TCP forwarding | Independently authorized ports WebRTC DataChannel; byte transport stays in Rust |
| Desktop video/audio | WebRTC media tracks |
| Desktop thumbnails | Read-only JPEG streams on the shared Machine Mux bulk channel |
| Desktop input | WebRTC DataChannel |
| Local discovery, host setup, and enrollment | Authenticated IPC; discovery credentials do not authorize Team resources |

### Local message channel

Electron selects a direct message channel for each opened Machine that matches
one of the local daemon's registrations on the signed-in server and selected Team.
Locality follows that specific registration, never a hostname, loopback API URL,
or LAN address. Enrollment changes update a retained Machine's transport choice without
discarding its stores or drafts. Web clients and other machines use WebRTC.

The renderer composes host services with the client for that registration.
Discovery IPC owns enrollment, permissions, daemon control, capabilities and
the authenticated local channel. Catalog, provider and terminal operations use
the selected registration even when the daemon shares the Electron process.

The shared [DataChannel interface](../../packages/client/src/data-channel.ts)
covers `readyState`, `binaryType`, `bufferedAmount`,
`bufferedAmountLowThreshold`, `send`, `close`, and open/message/error/close and
`bufferedamountlow` events. Browser RTCDataChannels and
[`LocalDataChannel`](../../packages/client/src/local-channels.ts) implement this
message surface. Agent and terminal clients share their framing and operation
handlers across both transports; the interface does not emulate unrelated
PeerConnection or RTC statistics APIs.

The local channel carries Agent requests and live events, Git reads and
invalidations, and terminal attachment, input, output, resize, and replay without
creating a PeerConnection, negotiating SDP/ICE, or allocating TURN. The Session
store also uses its connected local Agent channel for Session configuration,
provider usage and command receipts. These reads use management RPC when the
store has no connected local Agent channel. Session creation always requires
the authorized management API. Payloads on the local channel cross
the narrow Electron preload bridge to a main-process adapter, then an
authenticated Unix-domain socket or Windows named pipe to the daemon. The
Electron-hosted daemon remains in the main process; no extra daemon process is
started for this path. Interactive payloads never pass through the central server.

Main requests a `transport: "local"` Agent or terminal grant from
`POST /api/peers/local`. The central server independently delivers the grant and a
one-use claim secret to the daemon over its trusted control link. Main keeps the
secret private and claims it on its dedicated discovery-authenticated socket.
The daemon binds that socket to the verified user/device, server, Team, Machine,
purpose, actions, and expiry. Discovery credentials and renderer-supplied
identities cannot authorize Team access. The same `AuthorizedPeers` service owns
local and remote action checks, actor attribution, revocation, reconciliation,
and maximum 24-hour grant expiry, including outgoing events. See
[local authorization](webrtc-security.md#local-channel-authorization).

Messages preserve string/binary form and ordering, with a 64 KiB frame limit.
The daemon pipelines up to 1 MiB of encoded output and 1,024 frames per control
socket. Each one-way preload delivery acknowledgement releases the matching
frame's credit. When the window fills, the writer waits for credit or socket
drain. Closing the socket or revoking the grant releases pending writes.
Agent and terminal service queues remain bounded. Terminal consumption credit
advances separately when xterm consumes the bytes.

Closing a channel, losing a renderer, or changing accounts releases
its viewers while Agents and shells continue. Reconnection uses existing
operation receipts and journal/transcript cursors without resubmitting accepted
commands. A local failure is reported through the local adapter and never falls
back silently to WebRTC. Management APIs, central history synchronization,
separately authorized file transfer and TCP forwarding, and desktop media keep
their existing transports. The
[backend acceptance criteria](backend.md#local-message-channel-acceptance)
cover both transports.

### Remote WebRTC transport

For clients, API servers, and daemons supporting `fixed4-v1`, Agent/Git,
terminals, files, and supported desktop previews share one PeerConnection per authenticated backend login,
Team, and Machine. Four reliable, ordered DataChannels are negotiated once:

| Lane | Responsibility |
| --- | --- |
| Control | Logical stream open/close and consumption credits |
| Terminal | Terminal requests, readiness, and live output |
| Agent | ACP requests, replies, and Session notifications |
| Bulk | File frames, terminal history replay, and JPEG thumbnails |

The [Mux engine](../../packages/client/src/mux/connection.ts) supplies independent
logical streams with bounded queues, receive credits (128 KiB for Agent and
terminal streams; 8 MiB with coalesced credit updates for `files` streams), and fair scheduling within
each lane. Frames are at most 16 KiB, including their header. Per-stream message
sequences preserve order across lanes. For [conversation recovery](agent-sessions.md#remote-history-display),
the viewer can open a second logical Agent stream for history backfill. It shares
the physical Agent lane, has its own credits, and never subscribes to live events.
A terminal attachment retains its existing
`replayEnd` acknowledgement barrier before switching from bulk replay to live
output; ready and subsequent output use the terminal lane. Multiple embedded
views retain separate replay and consumption state without extra physical peers.
The lanes share SCTP congestion control and network bandwidth.
When a Mux stream exhausts its receive credit, streams with credit can still
use the same lane. Native writers await SCTP capacity and browser writers resume
on the DataChannel's low-water event (16 KiB / 32 KiB on interactive lanes;
4 MiB / 8 MiB on the bulk lane). Closing the peer releases waiting writers.
Transient peer disconnection has a separate 30-second recovery grace.

The [client registry](../../packages/client/src/mux-client.ts) shares pending
negotiations and retains working peers independently of their individual views.
The browser owns its registry with the authenticated central client. Electron
owns its registry and native peers in the main process; renderer Agent/Terminal
streams use a bounded, document-owned IPC bridge, and files use that same registry.
Renderer delivery ACKs release IPC capacity. When that window fills, the bridge
withholds further Mux credit for the affected stream until the renderer catches up.
Closing a logical stream releases its handler without stopping a shell or Agent
process, or closing sibling streams. Peer failure, grant expiry, revocation, and
account changes release all streams. Business requests are never automatically
replayed after a transport failure.

When the host stops a desktop preview, the registry retires that Mux grant
from reuse. The next request negotiates a fresh grant. Existing streams on
the old peer stay connected until they close. While grants for the same
Machine overlap, each counts toward the preview limit.

Daemon capability `mux` and the API-derived `muxServer` marker must both name
`fixed4-v1`. Missing or incompatible capabilities select the existing separate
peer paths without attempting Mux. A grant explicitly rejected as unsupported
also permits fallback before any business request; authorization and network
errors do not. Older clients keep using existing purposes and channel labels.
This capability profile does not change `PROTOCOL_VERSION`. The grant/action
checks and rollout constraints are described in [peer authorization](webrtc-security.md).
Local Electron IPC, native TCP port forwarding, and desktop media retain their
existing transport ownership.

Files, ports and Mux use one [signaling lifecycle](../../packages/client/src/peer-signaling.ts)
for grants, ICE buffering, negotiation deadlines, expiry and revocation. A late
grant or peer is closed by the attempt that requested it. Each transport owns
its channel readiness, stream flow control and local resources. Port shutdown
releases its listener independently of the server close response.

Deploy STUN and TURN alongside signaling. TURN provides relay access when peers
cannot connect directly. Desktop streaming, terminal traffic, and bulk results
need flow control appropriate to their latency and throughput; validate this
with the selected WebRTC implementation.

The client retains a grant's structured relay denial reason through connection
failures. Shared error notices show localized recovery guidance and collapsible
technical details. Free-plan and exhausted TURN allowances link to the selected
Team's plans and usage page; a metering outage suggests retrying later without
a billing action. Relay guidance appears only after direct transport fails,
never in place of an authorization or capture error. Generic desktop failures
also suggest checking that the machine is awake and unlocked.

Desktop's [TCP forwarding](ports.md) API owns local loopback
listeners in its main process, independently of windows and the local Agent;
Capacitor mobile clients reuse the same `deskfleet-ports` native engine through
`crates/desktop-viewer` and `@deskfleet/capacitor-bridge` for Session Web
Preview (`localhost`, `127.0.0.1`, or `::1`, where `localhost` probes `[::1]`
then `127.0.0.1` without DNS).
The target daemon enables native forwarding only for a `ports:forward` grant.
Remote control's Port forwarding tab (Desktop-only) manages manual connections
within the selected Team and Machine. They are not catalog resources; closing
them does not stop the target service.

The central backend optionally collects coturn Redis Pub/Sub counters by Team
and stores them in PostgreSQL. See
[Team TURN usage collection](self-hosted.md#team-turn-usage-collection) for setup
and collection limits.

The native transport uses `webrtc-rs` with configurable STUN/TURN servers,
trickle ICE, reliable ordered DataChannels, RTP media tracks, and RTCP feedback.
`PeerSessions` gives the daemon ownership of peer creation and shutdown. These
are exposed to the local Electron client over authenticated Unix-domain sockets
or Windows named pipes. Central server signaling, remote enrollment, and remote
operation routing use the authenticated control plane. Chromium receives media
into a standard HTML video element. Linux, Windows, and macOS Electron clients
also offer a separate native H.264/HEVC/AV1 window. Electron owns its Team grant and
signaling over private control pipes; the Rust viewer owns receive, decode,
input, and GPU presentation. Display changes, control settings, and reconnects
replace the peer inside the same native window; disconnect releases the peer
and leaves the window ready to reconnect. Its lifetime is independent of the
hosted daemon.
Desktop discovery carries optional human-readable names and display numbers
separately from opaque capture IDs. The native platform adapter owns metadata
lookup; Wayland's authorization owner also retains its local monitor-number
mapping. Clients use those labels for presentation and keep the capture ID for
stream selection and input. Metadata never expands the set of authorized
screens. See [display names and numbers](media.md#display-names-and-numbers).
Within each Machine registration, a native desktop stream pool shares capture
and encoding for matching display, codec, audio, and quality parameters across
viewing peers. Peer authorization and transport remain independent; releasing
the last subscriber stops that media source. Pools never span backend or Team
registrations.
See [native media](media.md) for codec support, capture lifecycle, and validation.

The [WebRTC key exchange design](webrtc-security.md) uses trusted HTTPS/WSS
signaling to bind authenticated user/device and target Machine identities to
each peer's SDP fingerprints. The endpoints perform standard DTLS certificate
verification and key exchange; DataChannels use DTLS and media uses DTLS-SRTP.
The server does not receive private transport keys. Each new peer uses a new
authorization and endpoint-generated certificates, distinct from login and
machine enrollment credentials. No additional application encryption protocol
or independently verified device-pairing mechanism is part of the first release.

Remote terminals use a data-only peer on the same signaling infrastructure;
local Electron terminals use the direct message channel described above.
The daemon owns native PTYs independently of their viewers; disconnect detaches,
and an existing terminal can be listed and reattached without restarting its
shell. The UI supports local machine-scoped terminals. See
[terminal integration](terminals.md) for dial/hangup, durable history, and flow
control.

Git inspection uses system Git's machine-readable output (`status --porcelain=v2 --branch -z`,
`diff`, `for-each-ref`) on the owning daemon while offloading repository discovery,
untrusted-repository config policy preflight, index reads, and `.gitignore`
matching to pure-Rust `gix-*` sub-crates inside `@deskfleet/native`. Keeping
status, diffs, refs, network access, and worktree mutations on system Git avoids
maintaining a second diff engine and preserves full `reftable`, SHA-256, and
combined conflict diff support under the [Git automation policy](agent-sessions.md#git-automation-policy).
Session-scoped queries resolve the captured directories to their checkouts and
retrieve branch, HEAD, staged/unstaged/untracked status, and file diffs. Several
bindings in one checkout share its result; non-Git directories remain usable and
are identified separately. Queries use the ACP message transport and do not
write history or change the index. The Changes panel and Session composer
subscribe to transient Git invalidations over that channel. The daemon shares filesystem
observation and status reads by canonical checkout root, including the working
files and the checkout's resolved Git metadata directories. Platforms with native
recursive watching observe the checkout root and any out-of-tree metadata
directories directly, whereas Linux walks non-ignored directories so Git-ignored,
untracked trees do not consume kernel watches; ignored untracked changes do not
invalidate the cached snapshot. Changes from terminals
and external editors invalidate the cached snapshot; the client uses VueUse's
300 ms debounce with a 2 second maximum wait to refresh status and its open diff.
Invalidations arriving during a read cause a subsequent read, even when the file
status and line counts are unchanged. There is no periodic Git polling.

The daemon acknowledges Git subscriptions after validating the active Session
and its captured directories. The initial status read can proceed while the
daemon discovers checkouts and attaches watches. Each request processes at
most four bindings or checkouts concurrently and preserves directory order.
Concurrent provisional reads can share work. Their results never enter the
cache. When a checkout becomes observable, the daemon invalidates provisional
reads and sends a change notification so viewers reconcile edits made during
setup. A viewer joining an already observed checkout receives its own catch-up
notification without invalidating the shared cache.

Each viewer releases its subscription on disposal, window hiding, disconnect,
or Session archive. The last subscriber releases the checkout's watchers and
cache immediately. An outstanding filesystem call may finish, but the closed
watcher skips subsequent directories and discards late results. Reopening or
reconnecting establishes fresh observation and rereads Git; manual refresh can
bypass cached status. Watch failures are reported to the viewer, which retains
manual refresh and retries observation on request. An unavailable directory
binding keeps its error visible without disabling observation of healthy
checkouts in the same Session. Non-Git directories are
observed within their captured roots; creating a repository above such a root
requires reopening the panel to discover the enclosing checkout. These
observers track changes to explicit `core.excludesFile` paths; changes to Git's
implicit global ignore file also require reopening. Notifications require
`git:read` and are not Agent journal events. File status and diff results remain
transient; Session provisioning still owns creation and deletion of managed
worktrees.

The Changes panel waits until its tab is visible before starting a new Session's
review. Large reviews render a window of cards and tree rows, keeping the active
inline comment mounted. Automatic expansion opens one visible file at a time
and rechecks visibility after layout. Large patches and files with extensive
context require explicit expansion. Each review starts a Web Worker on demand
to prepare diff rows and syntax highlighting, and terminates it on disposal.
After an invalidation, identical diff responses keep their rendered cards.

Inline comment drafts use the owning server, user, Team and Machine as their
storage scope. Session numbers are local to that scope. Local-only desktop
keeps the default catalog and explicitly selected local Machines under
separate keys. A partial account stays in memory. Unscoped legacy data
remains untouched because it has no verifiable owner. Peer events must match
both the scope and the current stored value. Git anchors include repository
ID, change kind and path. ACP resource URIs carry the repository ID, and
locating a comment requires that repository to be present.

The daemon separately projects active Sessions' GitHub repository and branch
identities into its synchronized catalog for sidebar PR indicators. This compact
projection contains canonical repository names and branch names, never remote
credentials or GitHub tokens. Shared metadata observers watch checkout HEAD and
Git configuration changes without scanning working files or polling Git. Fork
remotes retain both the target repository and the branch's head repository;
detached checkouts have no branch locator. The central catalog retains this last
observed projection so another machine's sidebar can resolve PR status without
opening its Changes panel.

Catalog reads return available GitHub metadata for current bindings immediately.
Each registration reconciles up to four paths concurrently in the background,
including on later reads to recover missed filesystem events. A cold snapshot
may omit the projection. Changes trigger a coalesced catalog update. Removed
bindings discard late probes, and older snapshots cannot reinstall a released
observer. Failed metadata watches retry with exponential backoff from 500 ms
to 30 seconds. Catalog uploads and history synchronization can continue during
discovery and retries. Merged-PR cleanup always checks live checkout identity
before acting.

The machine's Remote control page groups Terminal, Desktop, File transfer, and
System status. The current Electron client's own daemon is identified by its
registration with the signed-in server and selected Team, and marked as the local
machine.
Its Local control page omits Desktop and defaults to Terminal, retaining File
transfer and System status. Locality is client-relative; the machine's advertised
desktop capability remains available to other clients. Web clients have no local
daemon, so their machine controls remain remote.
Each Session's right-hand window group includes a Desktops tab beside Changes.
Its default scope comes from that Session's owning machine, independently of
account navigation or the new-session workspace selection. Users can switch to
all remote machines in the current Team. It discovers their displays and opens
read-only [JPEG preview streams](media.md#desktop-thumbnails) for visible displays
at up to 320 x 180 and 1 fps. Panel-owned
adapters retain explicit Team and Machine scope without opening workspace
catalogs. Inactive or hidden tabs and paused previews stop their streams; closing
the Session releases its adapters. Changing Sessions resets the scope. The compact
Session view exposes the same panel and only streams while it is selected.
Opening a preview selects that machine and display in Remote control, where
the full desktop connects with mouse/keyboard control and supported system audio
enabled by default. Viewers can change these settings while connected.
Tools mount when first visited and retain their connections while switching tabs.
On Desktop and Capacitor mobile, Sessions can also open and persist multiple Web
Preview tabs from the `+` window menu or compact overview; they remain lazily
disconnected until first activated, connecting directly on local Desktop
machines or over ephemeral loopback forwards on remote Machines, while pure Web
browsers omit Web Preview creation.
Machine-owned shells live here; Session-owned shells stay in the Session panel.
System status reads CPU usage, physical memory, swap, battery charge and power
direction when the machine reports a battery, and machine details from the owning
daemon's native collector through the authenticated machine management RPC. Battery
sampling is best-effort and never fails the rest of the status sample. The sidebar
reuses the same authenticated management RPC at a slower cadence for online
machines with a mounted battery indicator, pauses while the document is hidden,
and remembers machines that reported no battery to avoid repeated reads. The
client refreshes every two seconds while the panel is visible and the
machine is online, pauses when its tab or window is hidden, and retains recent
samples only in the mounted panel for CPU and memory trends. Failed reads leave
the last sample visibly stale; these measurements are not persisted in the central
catalog or Agent history. Native sampling runs off Node's event loop and is shared
by concurrent reads without a background polling service.

The sidebar's Remote desktop capsule opens an independent, Team-wide overview.
It defaults to a single responsive grid of every remote machine's displays, with
the machine name on each thumbnail. Like the Session previews, it excludes the
viewing Electron client's own machine and uses silent, read-only JPEG previews.
The overview owns its adapters without opening the other machines' catalogs;
pausing or hiding the page stops streams, and leaving it releases the adapters.
Opening a display on another machine keeps the overview in navigation history.

Machine file access shares one service between the two-pane transfer panel and
Agent Markdown resources. File endpoints and the transfer queue have independent
lifetimes from Sessions and desktop media. Electron's main process owns its
queue and local filesystem endpoint; Web owns its queue at page/account scope
and uses explicitly selected browser directory handles. A folder is one queue
item, with its contents staged before native publication. Relative Agent file
references resolve against the Session's captured first directory. See
[files and transfers](files.md) for authorization, conflicts, browser limits,
and live-reference semantics.

MCP tools let an agent discover authorized machines and resources, inspect state,
and request operations on an explicit target. Remotely created sessions belong
to worktrees on that target machine. The agent coordinates related work across
machines; DeskFleet does not create a global Project or synchronize repository
contents automatically.

[Schedule tool definitions](../../packages/mcp/src/remote-tools.json) supply both
remote and local MCP tools. Both expose the full trigger and target fields.
Local tools inherit their Workspace. Remote mutations carry a caller-supplied
operation UUID through to the scheduler for receipt replay. Both daemons
validate the relay request. The destination checks the caller's permissions
before operating on its schedules.

The independent `@deskfleet/mcp` stdio server is injected into managed ACP
Sessions. Its built-in tools share the same operations as human clients, with a
local delegation restricted to the issuing Session's Workspace and current Team
membership checked on every call. Separate remote tools discover other online
machines in that same Team, read their catalogs and Agent history, and invoke
their configured MCP tools. Host-wide Preferences separately enable Agent
reads, operations, Session and Workspace management, and loopback TCP
forwarding. Each defaults to off. The target daemon reads this
consent on every request. These tools use the authenticated backend management
RPC route with the source Machine, Team, user, and Session bound by the issuing
daemon. Agent file copies stream over this authenticated route through the
calling daemon. [Agent port forwards](ports.md#built-in-agent-mcp) use it
for signaling, with WebRTC carrying TCP bytes and the originating provider
lease owning each listener. Settings configures additional MCP servers separately. The built-in
server is always injected. Addressed Session questions and delegated results return
through the Team control plane. The control store binds each exchange to its
originating conversation and recipient. Target registrations own their execution
journals. The [Super Agent delegation contract](super-agent-delegation.md)
describes continuations, review dependencies and recovery. The [Scheduled Tasks and MCP guide](scheduled-tasks.md)
owns timing, persistence, authorization, and provider injection details.

## History and authorization

The central server stores synchronized conversation and tool history, not just
session names. The daemon retains unsynchronized events during server outages.
Synchronization must tolerate retries and distinguish incomplete history from a
complete recording. The [Agent Session persistence design](agent-sessions.md)
extends the SQLite/SeaORM catalog with command audit and a per-Session sequence.
The daemon commits journal events before publishing them; the server synchronizes a
qualified Session identity and completeness watermark. Streaming Agent text and
thoughts also have a separate, transient preview feed for immediate display.
Their original events accumulate in a time window of at most five seconds,
then commit together; subsequent domain operations and non-text ACP updates
flush the window first. Preview offsets never advance durable history cursors.
An abnormal daemon exit can lose the uncommitted tail. Reconnecting viewers
discard their old preview and obtain the current tail after their authorized
snapshot, while central synchronization reads only committed history.

Each registration publishes its inventory, live Session activity, schedules
and durable history independently. The daemon waits for inventory confirmation
before sending a newly discovered ID. A newer activity record can appear in
the sidebar while its journal is still uploading. It cannot advance the event
or receipt cursors, trigger completion notifications or override a tombstone.
On connection, the server returns the contiguous event sequence and the last
complete receipt revision for the authenticated registration and origin.
The daemon compares these with a content-free SQLite index before opening
any history. An absent or rolled-back cursor replays the missing work.

The daemon captures the first history page, command receipts, and snapshot for
up to 16 Sessions in one SQLite read transaction. If the server already
acknowledged every change to the Session's inputs, permissions and questions,
SQLite skips those records. The server validates the acknowledged base and
merges the metadata into its stored snapshot. The daemon groups uploads by size.
The central server commits and acknowledges each Session independently, so a
failed Session can retry while others advance. The daemon advances the receipt
cursor only after the server acknowledges the last page for that capture.
The server records receipt progress in the transaction with the final
command page, even when more event pages remain.

The PostgreSQL sidebar projection holds one active turn and at most one
marker per pending request kind, together with pending counts, shared read
markers and the latest message timestamp. A completed turn or resolved
request cannot grow a sidebar response. The notification monitor reads its
separate durable projection to retain recipient and deduplication semantics.
When a stored snapshot is ahead of the contiguous event sequence, the
daemon can reuse the snapshot while still replaying every missing event.
A missing base resets only that Session and allows one full retry.

The owning daemon remains
the single writer even when multiple clients operate concurrently.
Central event pages and their completeness watermark are read in one SQL
statement so concurrent synchronization cannot mix different snapshots.

ACP event strings can contain NUL, which PostgreSQL JSONB cannot represent.
For those events, `cp_events.record_original` retains the exact serialized JSON
in TEXT; `record` remains a query/search projection with NUL replaced by U+FFFD.
History reads and duplicate-event comparisons use the original when present.
Ordinary events retain only their existing JSONB record. The daemon journal and
wire event format are unchanged, and failed uploads can replay their original
events after the server is upgraded.

Commands that return Session state persist only a `session_snapshot`
reference in their receipt and command events. Retrying the same operation reads
the current Session record for metadata changes or the current snapshot for
conversation operations, without repeating the mutation. Central ingestion
and duplicate-event comparison apply the same projection to older receipts, so
they cannot restore full conversation copies into new command rows. Already
stored copies are not bulk-rewritten during deployment.

Only explicitly inline media content (image/audio data or embedded resource
blobs) belongs in synchronized history. File and HTTP resource links retain
their URI and metadata; the central service never downloads or materializes
their media bytes. File previews, file transfer, and remote desktop media stay
on their existing daemon/peer paths.

Search spans the selected Team's Machines using central synchronized data. It
matches non-deleted Chat titles, sent user messages, and Agent replies, including
archived Chats, plus Scheduled Task titles and prompts. Results retain their
owning Machine and Workspace; conversation matches link to the message that
contains the text. Team membership,
machine revocation, current catalog inventory, and deletion state are checked
before results are returned. Previously synchronized content remains searchable
while its Machine is offline. Scheduled Task snapshots are read-only replicas;
their execution and mutation remain owned by the daemon.

Search is always available in the shared frontend, including builds without
Statsig. Search requests require a selected Team and retain server-side Team
authorization. Central indexing and schedule replication retain their existing
data lifecycle.

Agent replies enter search after their turn completes, is cancelled, fails, or
is interrupted. The search projection advances a per-Session event cursor over
new stable history, once the terminal event and all preceding events have arrived.
A completed turn in a snapshot is insufficient while the contiguous event
watermark trails it. Inherited fork history uses a fully received stable snapshot
boundary because it has no live turn records. Streaming chunks retain their
existing event persistence without repeatedly rebuilding a growing search body.

The projection indexes raw Markdown in bounded text blocks, preserving message
anchors across blocks. Literal queries are limited to 256 Unicode characters;
adjacent blocks overlap by 255 characters so a query crossing a block boundary
can still match. Query results are grouped by resource and return bounded snippets.
PostgreSQL's `pg_trgm` indexes accelerate substring matching; short queries remain
supported even when they cannot use a selective trigram lookup.

Live commands require an available target machine. Terminal output is persisted
on the owning daemon until explicit hangup so a different client can reconstruct
the session. Reconnecting does not restart the shell. Daemon restart retains the
transcript and marks lost processes interrupted. Desktop media remains transient.

Authorize history access, prompts, approvals, terminal input, and desktop control
as separate actions. Both the server and target daemon enforce the caller's
scope. Authenticate remote peers and local IPC callers; a WebRTC connection or
signaling access alone does not authorize machine operations.

Agent MCP calls carry delegated authority. Generated arguments cannot broaden
that authority, and discovery exposes only permitted resources. Remote actions
remain attributable to their initiating user/session and target resource.

The first backend release assumes the central service is available for login,
enrollment, authorization, and management. It does not add offline resource
creation or a separate offline-authorization system. An established, authorized
WebRTC connection, or the local message channel, can continue working
within its existing grant when its central control connection is lost.
A grant ends on connection closure, explicit revocation,
or 24 hours after issuance, whichever comes first. The daemon enforces expiry
even without signaling, and reconnecting signaling does not extend it. Renewal
uses current authentication and a new connection. Logout, membership removal, and
machine removal revoke the affected connections; notices take effect when delivered,
with expiry bounding access if the control connection is unavailable. Revoking
access or expiring a connection detaches viewers without cancelling Agent execution,
terminating shells, or archiving a Session. Details are owned by the
[peer authorization lifecycle](webrtc-security.md#authorization-lifetime-and-revocation).

The initial design trusts the server with synchronized Agent conversations,
tool history, and audit. Terminal output remains on the daemon. Archive and
restore preserve all this data, including content-bearing audit records.
The archived Sessions page exposes daemon-side deletion of local records and
owned resources. Catalog snapshots carry the daemon journal's complete Session ID
inventory, including archived and unprovisioned Sessions. Central lists and summaries
only expose IDs in that inventory, so retained history cannot make deleted Sessions
reappear. Before capturing each catalog, the daemon allocates a durable monotonic
revision; central accepts only newer inventory and provider snapshots for that
registration. Accepted complete inventories set `cp_sessions.deleted_at` for
removed Sessions. Catalog
replacement and history ingestion share a registration lock. Tombstoned Sessions
reject history uploads and disappear from direct history, receipt, and search
reads even if a later catalog includes their ID. Archive/restore keep their IDs
in the inventory and do not soft-delete them. Migration 28 waits for a versioned
inventory rather than guessing deletions from an old unordered catalog.

Remote Workspace mutations reserve a lower bound on the next inventory
revision. Clients keep each acknowledged change until a sufficiently recent
catalog confirms it. Session hints fetch just the named sidebar entry.
Full inventory and archive reconciliation can finish independently. A failed
catalog read keeps the previous view stale and schedules a retry. Presence
and authorization continue to govern access independently of that retry.

Immutable local command receipts remain. Central soft deletion retains content
until an operator runs `deskfleet-server storage cleanup --apply --deleted-before
<RFC3339>`. The command removes eligible conversation, command, and search content
in bounded transactions, then clears the large snapshot while retaining its
Session tombstone and sequence watermarks. Catalog/history ingestion still rejects
the tombstone, including after a stale catalog reintroduces its ID. The AI usage
projection skips deleted snapshots so removing content cannot erase usage facts;
admissions and billing history remain durable. The same command normalizes legacy
full-snapshot command receipts using the ingestion projection. Preview mode opens
an existing schema without migrations. Optional vacuum is a separate final phase;
ordinary vacuum enables reuse, while explicit full vacuum rewrites tables under
exclusive locks. See [storage cleanup operations](self-hosted.md#storage-cleanup).
Keep machine
private keys and application credentials out of history and logs. Electron renderers stay
sandboxed, with narrow preload interfaces; agent output and repository content
are untrusted display data.

## Native code and distribution

Keep reusable Rust logic separate from napi-rs wrappers, following Heron's
core-crate, binding, and TypeScript-service structure. Native operations must
avoid blocking Node's event loop. Keep capture and encoding data in native code
where passing frames through JavaScript would add unnecessary copies.

Use Tokio for asynchronous Rust work and bounded channels for backpressure.
Use `spawn_blocking` for synchronous calls that could stall async tasks.
For CPU-intensive work that benefits from parallelism, use Rayon and return
results to Tokio without blocking its async workers. Prefer wgpu for color
space and pixel format conversions, reusing GPU-resident surfaces and the
rendering device where possible. Keep a CPU fallback for unsupported paths.
Keep thread-affine OS state on its owning thread and scope worker lifetimes
to the resource they serve. `mise run check:architecture-ratchet` checks
common thread creation and unbounded async channel calls in application Rust
code. Its exception list records adapters that require dedicated threads.

Bun packages the daemon and native addon with the pinned runtime.
Bun loads the embedded addon through Node-API. See the
[daemon guide](../../apps/daemon/README.md) for packaging and platform support.
Desktop builds bundle the same daemon library with Electron and an unpacked
native addon. Both distributions include their JavaScript runtime.
Agent adapters and external tools may have their own runtime requirements.

Desktop capability is optional and initialized on demand. Missing displays or
capture permissions must not prevent agents, Git, or terminals from working.
Determine whether capture needs a process in the logged-in graphical session
when implementing the platform backend.

## Repository and protocol

The Rust workspace contains:

| Crate | Responsibility |
| --- | --- |
| `deskfleet-model` | Resource IDs, directory bindings, and session associations |
| `deskfleet-store` | SeaORM entities and transactional catalog persistence |
| `deskfleet-migration` | Catalog schema migrations and optional migration CLI |
| `deskfleet-protocol` | Central wire contracts, protocol version, and generated TypeScript control types |
| `deskfleet-control-store` | PostgreSQL central identity, authorization, catalog, and history persistence |
| `deskfleet-native` | Native capabilities independent of Node.js |
| `deskfleet-capture` | Native display capture and retained GPU surfaces |
| `deskfleet-input` | Display-relative desktop input, held-state cleanup, and platform dispatch |
| `deskfleet-windows-desktop` | Optional Windows desktop service installation, console-user authorization, named pipes, and desktop binding |
| `deskfleet-linux-desktop` | Shared Linux session backend selection for permissions, capture, and input |
| `deskfleet-wayland` | Daemon-owned Portal authorization, PipeWire source IDs, and EIS input |
| `deskfleet-x11` | X server access, shared RandR source geometry, MIT-SHM and GetImage capture, and XTEST/XKB input |
| `deskfleet-gstreamer-media` | Optional GStreamer video pipelines, shared x264 encoding, and Linux PipeWire capture |
| `deskfleet-encoder` | Native video backend selection, hardware-first H.264 fallback to x264, and Opus audio encoding |
| `deskfleet-nvenc` | Windows NVENC session and D3D11 resource ownership |
| `deskfleet-nvenc-sys` | Windows NVENC FFI and runtime driver loading |
| `deskfleet-node` | napi-rs wrapper over native capabilities |
| `deskfleet-server` | Actix Web application in `apps/server` |
| `deskfleet-desktop-service` | Thin Windows service executable in `apps/desktop-service`, hosting native desktop workers |
| `deskfleet-viewer-controls` | Rust nshm defining viewer actions, input gates, and ordered host effects |
| `deskfleet-desktop-viewer` | Reusable native H.264/HEVC/AV1 receive/decode, Opus audio playback, bounded decoded-frame queue, NSH/GPUI desktop presentation, and remote input library |
| `deskfleet-native-ui` | Unified desktop GPUI/NSH window host (`viewer` and `exit-prompt` subcommands) |

Dependencies flow `server -> protocol -> model`, `server -> control-store -> protocol`,
`node -> store -> model/migration` for local catalog persistence,
`node -> native -> capture/encoder/input`,
`@deskfleet/daemon -> @deskfleet/native`, and every TypeScript package that
speaks a wire contract `-> @deskfleet/protocol`. Linux capture/input delegate to
`linux-desktop`, `wayland`, and `x11`. Linux capture and video pipelines use
`gstreamer-media`; Windows and macOS encoding also use its optional x264 pipeline
after native H.264 hardware startup fails. Capture ownership stays with the
native worker, which reads back surfaces only for software encoding.

The workspace dependency on `deskfleet-native` leaves its default features off.
Standalone viewers use the peer transport without pulling in host capture, PTY
or system services. The Node binding and desktop service opt into `host`.
Direct native builds enable it by default. Cargo can unify these features when
building multiple targets together. Only local catalog crates enable SeaORM's
SQLite backend. The central control store uses PostgreSQL.

The pnpm workspace contains the daemon,
Electron and Web applications, the native package, `packages/protocol` for wire
contracts, `packages/client` for client stores and transports,
`packages/components` for Vue UI, stores, and routes, `packages/agents/*` for
provider adapters, and `packages/mcp` for the independent Agent tool server.

`@deskfleet/protocol` is the only home for TypeScript wire contracts: daemon IPC
and WebRTC channel messages, Agent adapter contracts, and the pure validators
both ends share. It is a platform-neutral leaf. It depends only on the ACP SDK,
the Protobuf runtime, pathe and zod, imports no `node:` module or workspace package, and is type-checked
without Node globals. Validation that needs the local host, such as absolute
executable paths or local IPC framing, stays with the daemon. TypeScript central
control types are generated from the Rust protocol crate into
`packages/protocol/src/generated/`. The same generator exports the server's
management allowlist. [The TypeScript mapping](../../packages/protocol/src/management.ts)
selects request and response types from the domain contracts. The daemon still
validates untrusted parameters and derives the actor from authenticated state.
Catalog and system records restate the napi
declarations, and the daemon's `native-contracts.ts` fails type checking when
the two drift apart.

Workspace packages import each other by package name through declared
`exports`; relative paths stay inside one package. `mise run
check:package-boundaries` enforces this for shipped source and keeps the
protocol package a leaf. Tests, fixtures, and tool configuration may reach
into other packages but must still declare the dependency.

Daemon, client, and desktop TypeScript runtimes assemble dependencies and teardown
lifecycles through explicit `injeca` containers (`core/`, `sdk/`, and `plugins/`
across `apps/desktop/src/main/`, `packages/client/src/`, and
`packages/components/src/`, with Vue `app.use` plugins in
`packages/components/src/vue-plugins/`, and `apps/daemon/src/daemon.ts` plus
`apps/daemon/src/core/machine-container.ts` for the daemon). `injeca/global` is
forbidden, and domain `*-controller.ts` modules stay free of `injeca` imports.
The daemon runs two-stage containers at both levels: `startDaemon()` splits the
host shell (holding discovery and IPC socket lifetime) from active host services
so Wayland Portal and control connections stop before discovery is removed, and
mounts each Team registration as a child `MachineContainer` (`storageContainer`
keeping durable SQLite catalogs and stores open across `stop()` and hot-reload
restarts, and child `runtimeContainer` owning active services, `CentralClient`,
ACP providers, and terminals). Desktop main runs a two-stage container hierarchy (`apps/desktop/src/main/core/`):
`DesktopCoreContainer` binds explicit container-owned IPC contexts, shell/appearance
and renderer security units, `KeepAwake`, and the hosted `LocalAgent` before
`DesktopAccountContainer` accesses Electron `safeStorage` and starts individually
keyed account services (`CentralAccount`, channels, files, native desktop,
notifications, exit prompt, updates, and settings), ensuring a locked
Linux keyring cannot block the hosted daemon or hang shutdown. Plugin child
containers enforce a two-tier privilege boundary with `injeca`'s `isolate` list:
built-in system plugins (`builtin: true`) may consume `sdk/system` host
extension points (such as `systemWindowsKey` for permanent/companion or dynamic
`<WindowManager>` tabs) while core-private keys remain isolated, whereas
user-level plugins have both core-private and `sdk/system` keys isolated and
consume only the public `sdk` (`instances: "per-container"` Eventa channels
prefixed with `deskfleet:plugin:<pluginId>:*`, scoped storage, `windowsSdkKey`
for removable custom windows across Session and Machine surfaces, `commentsSdkKey`
for custom comment origins and ACP normalization, and `previewSdkKey` for
preview plugins declaring their viewer, format metadata, inline Markdown
syntax, comment selection, and ACP `AgentInput` modality normalization).
`mise run check:architecture-ratchet` enforces these boundaries and freezes
shrink-only allowlists on legacy flat files in `apps/desktop/src/main/`,
top-level fields on `DeskfleetDesktopApi`, procedural `install*` and
`openMachine()` wiring, and direct `getMainIpc()` or `will-quit` call sites.

`PROTOCOL_VERSION` stays at `1` until the first freeze is explicitly declared.
Contracts evolve in place, including incompatible changes. Do not add version
bump tasks or compatibility layers for earlier provisional shapes.

[Desktop input](media.md#desktop-input-compatibility) is a scoped exception.
Viewers and daemons upgrade independently. Both released JSON profiles remain
supported alongside the negotiated Protobuf profile until a maintainer
explicitly designates a removal release. There is no automatic sunset.

Executable control-plane models live in the repository-root `specs/` directory.
[Control-plane verification](control-plane-verification.md) owns their toolchain,
invariants, and CI class. The models cover server, daemon, and client
interleavings for peer authorization and signaling.

mise manages tools and tasks with lockfile mode enabled. APM owns the checked-in
skills. See the [development environment](environment.md), [CI workflow](ci.md),
and [agent guide](../../AGENTS.md) for repository conventions.

## Backend acceptance

The [backend implementation scope](backend.md) covers identity and Teams,
PostgreSQL, enrollment, authorized management APIs, signaling, synchronized
catalog/history, Session archive/restore, and the shared Vue component
package with an independent Web client. The acceptance workflow in both Electron
and Web is: log in, select a Team,
enroll a headless machine, configure a Workspace, create a Session with its
execution context, run an Agent, inspect its Git state from another machine,
and open a terminal. Work continues after closing the client, reconnecting
restores the Session view, and synchronized history remains available while the
machine is offline. Validate direct and TURN-relayed connections.

Cross-machine MCP coordination follows that workflow. Bundling provider binaries and additional terminal backends remain separate follow-up
work. Linux Wayland and X11 share GStreamer video encoding and optional
PulseAudio-compatible output monitor capture. On Wayland, capture and encoding
can share a VA display. Capture owns the latest converted surface and each
encoder submission references its GPU memory. The native capture worker
coordinates a return to packed frames if surface negotiation or encoding fails.

## References

- [Actix Web](https://actix.rs/docs/getting-started/)
- [ACP transports](https://agentclientprotocol.com/protocol/v1/transports)
- [ACP capabilities](https://agentclientprotocol.com/protocol/v1/initialization)
- [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup)
- [WebRTC connectivity](https://webrtc.org/getting-started/peer-connections)
- [Bun embedded Node-API addons](https://bun.com/docs/compiler/executables#embed-n-api-addons)
- [Node-API ABI boundaries](https://nodejs.org/api/n-api.html#implications-of-abi-stability)
- [Electron sandboxing](https://www.electronjs.org/docs/latest/tutorial/sandbox)
- [Heron napi crate](https://github.com/minori-live/heron/blob/main/crates/dsp-node/Cargo.toml)
- [Heron native packaging](https://github.com/minori-live/heron/blob/main/apps/desktop/electron-builder.yml)
