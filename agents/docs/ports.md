# TCP port forwarding

Clients can forward a local loopback TCP listener to a loopback TCP port on an
enrolled Machine over WebRTC. Remote control's **Port forwarding** tab manages
manual listeners for the selected Team and Machine whenever the client provides
`portsApiKey` (Electron Desktop and Capacitor iOS/Android). Pure Web browsers
expose neither this tab nor a local forwarding API.

```text
Local browser / WebView / debugger / other TCP client
  -> 127.0.0.1:<local port> or [::1]:<local port> (localhost:<local port>)
  -> Local WebRTC peer (Desktop main or Capacitor native bridge)
  -> WebRTC DataChannel -> target daemon
  -> 127.0.0.1:<target port> or [::1]:<target port>
```

The central backend authorizes and signals the connection. ICE uses the
configured STUN/TURN servers; TURN relays encrypted peer traffic when needed.
No TCP payload passes through the backend API or conversation history.

## Ownership and lifetime

`PortForwards` (in Desktop main or `@deskfleet/capacitor-bridge`) owns each
listener and its independently authorized peer. Navigation, switching Machines,
closing a window, and disabling the local Agent do not own these resources.
Stopping a forward, quitting the app, changing accounts, losing the peer, or
reaching authorization expiry closes the listener and all its TCP connections.
Signaling loss alone preserves a working peer within its grant. Failed forwards
are removed from `list()`; reconnecting requires a new `start()` and new TCP
connections.

The target daemon owns the remote sockets. Closing those sockets does not stop
the target service. Forwards are ephemeral and are not catalog resources. They
target a Machine's network environment, without a Workspace or Session ownership
association. A Worktree does not provide a separate network namespace.

## Built-in Agent MCP

An Agent running on another enrolled Machine can start a forward when the
target host explicitly enables **Allow Agents on other machines to forward
ports on this computer**. Headless hosts use
`deskfleet-daemon settings set remoteAgents.allowPortForwarding true --global`.
The switch defaults to off across all registrations and is independent of
read, operate and Super Agent access. Enabling it permits access to any
loopback TCP service, including those that rely on local-only access.

The [MCP tools](scheduled-tasks.md#handing-results-to-another-agent) use the
same loopback hosts, port ranges, WebRTC transport and relay policy as Desktop.
The calling daemon owns a separate `PortForwards` collection per provider lease.
Only that lease can list and stop its listeners. Other processes on the same
machine can connect to a bound local TCP port. The listener ends when the
lease closes, the peer fails or is revoked, the originating login expires,
or one hour elapses, whichever happens first. The target rechecks its
permission at negotiation and every five seconds while forwarding.

The backend checks a live login matching the delegated user and device,
both registrations in the same Team, and target consent before issuing a
`ports:forward` grant. The grant also binds the source Machine, origin and
Session. Signaling uses the authenticated daemon MCP route and sends peer
events to the source registration. The ordinary client peer API cannot
signal a delegated peer. Revocation targets both registrations. The MCP
tool receives only the forward ID, listener and destination details.

Grant snapshots cover both ends of a delegated forward. If a revocation
notification is lost during reconnect or queue saturation, the next snapshot
retires the listener. A new HTTP grant can arrive before an older control
snapshot. Until the source sees its grant in a snapshot, it checks a missing
ID with the backend under the same Session delegation. A transient check
failure is retried on the next snapshot.

## Remote control UI

The tab is available on remote Machines and can be opened directly with
`?tab=ports`. Add forwarding chooses a loopback destination (`localhost` by
default, or explicit `127.0.0.1` / `::1`), a remote TCP port, and an optional
local port. Leaving the local port blank asks the OS to select an available
port. The active list shows the actual local address, supports copying it, and
stops individual forwards.

The renderer filters the host-wide list by both Team and Machine. It refreshes
while the tab is active and when returning to it; navigating away does not stop
listeners. Offline Machines cannot start new forwards, but existing listeners
can still be stopped. Configuration is not saved or automatically reconnected.

## Plugin SDK capability (`portsApiKey`)

Port forwarding is assembled as an end-to-end `injeca` plugin (`plugins/ports`)
and exposed to client and UI plugins through the exclusive `portsApiKey`
(`@deskfleet/client/sdk/ports`), rather than a global `window.deskfleet` field:

```ts
import { portsApiKey } from "@deskfleet/client/sdk/ports"
import { invoke } from "injeca"

invoke(pluginContainer, {
  dependsOn: { ports: portsApiKey },
  async callback({ ports }) {
    const forward = await ports.start({
      target: { teamId, machineId },
      targetHost: "127.0.0.1",
      targetPort: 3000,
      localPort: 0,
    })
    // Connect to 127.0.0.1:<forward.localPort> using an ordinary TCP client.
    const active = await ports.list()
    await ports.stop(forward.id)
  },
})
```

`targetHost` defaults to `127.0.0.1`; only the exact literals `localhost`,
`127.0.0.1`, and `::1` are accepted (`localhost` instructs `deskfleet-ports`
to try `[::1]` and then `127.0.0.1` without DNS resolution). `targetPort` is
1–65535. `localPort` defaults to zero, asking the OS
to choose an available port; an explicit port must be available. Local listeners
bind `127.0.0.1` and `[::1]` (`IPV6_V6ONLY`) on the same port when IPv6 loopback
is available, falling back to `127.0.0.1` only when the host has no IPv6
loopback. On Electron Desktop, `apps/desktop/src/main/plugins/ports`
serves `deskfleet:plugin:ports:{start,list,stop}` over a `per-container` Eventa
channel inside `DesktopAccountContainer` and `portsEventaClientPlugin` provides
`portsApiKey` in the renderer `ClientContainer`; on Capacitor iOS and Android,
`createStaticPortsClientPlugin(createCapacitorPortsApi(central))` provides
`portsApiKey`; on pure Web browsers, no plugin provides `portsApiKey`, so
hard-dependent plugins (such as Remote Control's **Port forwarding** tool) stay
`pending` automatically while `web-preview` degrades gracefully via
`optional(portsApiKey)`. There is no
automatic discovery, persistent daemon-side forwarding, UDP, reverse forwarding,
or remote LAN destination support.

## Authorization and native transport

The server issues a `ports` peer with the `ports:forward` action after checking
the authenticated user, Team, and target Machine. The daemon validates that
purpose and action before enabling the native responder, then applies the SDP.
Other peer purposes never enable the responder, regardless of channel labels.
The grant authorizes loopback TCP destinations on that Machine; it is not a
filesystem restriction or a grant to a particular Workspace.

The daemon passes the immutable grant's absolute expiry to Rust. Native socket
and channel work checks wall-clock expiry, including after resume from suspend,
and idle expiry also stops the bridge. Explicit revocation closes the owning
peer through `AuthorizedPeers`. The general identity and signaling rules remain
in [WebRTC security](webrtc-security.md).

The native `deskfleet-ports` reliable, ordered DataChannel carries binary frames
for connection opening, data, batched credit (`Window(id, credits)`), half-close,
and reset. One peer serves one local listener and up to 64 simultaneous TCP
connections. Initiators open connections optimistically (0-RTT), sending `Data`
and `Fin` immediately after `Open` without waiting for an open acknowledgment;
the responder buffers pre-connect frames within the connection's credit window
(enforcing half-close ordering) and replays them once the target loopback socket
connects, or resets the connection if connecting fails. Each connection has a
bounded credit window of 32 chunks of up to 60 KiB per direction. Credits return
as the receiving socket consumes data—coalesced in batches of 8 chunks or
flushed immediately when the socket receive queue drains—allowing a slow
receiver to stop upstream reads without per-chunk control overhead. Outbound
sends split control frames (`Open`, `Window`, `Reset`) into a high-priority
queue ahead of bulk `Data`/`Fin` frames (preserving per-connection `Data` before
`Fin` ordering) and use event-driven `DataChannel` backpressure. Bulk frames use
non-blocking `try_send` and wait on `writable` only while still draining the
control queue, so a soft capacity wake that is spent on `Window` credits cannot
leave a blocking `Data`/`Fin` send holding the sender without returning credits.
When outstanding sits below the soft send cap but still cannot fit the next
chunk, the sender yields (and only sleeps if outstanding stops decreasing)
instead of re-awaiting `writable`, which would return immediately and throttle
Windows transfers to the timer quantum.
For `localhost` targets, the responder probes `[::1]` and `127.0.0.1` concurrently
with a 15 ms Happy Eyeballs stagger on first connect and caches the winning
loopback family per bridge, automatically falling back to the other family if a
cached connect fails. Connection errors reset only that TCP connection; closing
the DataChannel closes the whole forward.

Port payloads stay in Rust and bypass the general peer-event broadcast queue.
The napi binding exposes only configuration and the chosen local port, while
ordinary peer events carry signaling and lifecycle changes to TypeScript.
Both TCP directions close independently so a service can respond after its
client sends FIN. Connections share an ordered channel and can therefore share
transport head-of-line delays.

## Validation

Native tests exercise real WebRTC peers and loopback sockets (including
`localhost` auto-family probing and the mobile JSON command registry). Desktop
tests cover parameter validation, trusted-renderer access, native adaptation,
renderer CSP loopback `frame-src` allowlist, and cleanup of active and pending
forwards. Signaling tests
cover early ICE, revocation, expiry, account changes, setup cancellation, and
signaling outages.

The existing backend smoke workflow also exercises port forwarding through the
real owned-account/PostgreSQL backend and daemons, with concurrent binary streams, a
response after TCP half-close, explicit stop, and server revocation. It also checks
MCP transfers across three registrations, Session isolation, and withdrawing
the target switch during a live forward. Run it
directly and with a configured TURN service:

```sh
mise -E development run backend:smoke
DESKFLEET_SMOKE_RELAY_ONLY=1 mise -E development run backend:smoke
```

## Web Preview Window

`packages/components/src/plugins/web-preview` (`builtin: false`) is assembled
purely as a user-level UI window plugin (`UI_CORE_PRIVATE_KEYS` and
`UI_SYSTEM_SDK_KEYS` isolated) depending on `{ windows: windowsSdkKey,
ports: optional(portsApiKey) }`:

- When `portsApiKey` is available (Electron Desktop and Capacitor Mobile),
  `web-preview` enables its `CustomWindowContribution` (`id: "web-preview"`,
  active whenever `ctx.surface` is `"session"` or `"machine"` with an active
  `ctx.machine`) so both Session workspaces and Machine Remote Control views
  can open multiple interactive Web Preview windows right beside terminals or
  conversations from the Dockview `+` menu or the compact/mobile overview,
  along with its conversation loopback link interceptor and confirmation dialog.
- On pure Web browsers where no plugin provides `portsApiKey` (because browsers
  cannot bind or tunnel loopback ports safely), `web-preview` keeps Web Preview
  window creation and programmatic `openWindow` disabled (`when` returns
  `false`, eliminating ad-hoc `isWebPreviewSupported` platform checks from host
  views) while still registering `conversationLink` so clicking a remote agent's
  `http://` or `https://` loopback link opens `SessionLoopbackLinkDialog` with
  an explanation, **Copy URL**, and **Open on this device** fallback instead of
  silently hitting `ERR_CONNECTION_REFUSED` on the user's own browser.

Preview inputs accept loopback port shorthands (`5173`, `:5173/docs`) or
`http://` / `https://` loopback URLs (`localhost`, `127.0.0.1`, `[::1]`) and
reject credentials or other schemes. Clicking or opening an `http://` or
`https://` loopback link inside a Session or Workspace Agent conversation pane
prompts for confirmation before opening: when Web Preview is available for that
surface, the primary action opens (or reuses an existing matching
`protocol://host:port` or blank) Web Preview tab/view, while a secondary action
opens the target in the system browser—connecting directly on local Desktop
machines or tracking the `ports.start()` forward in the per-machine Pinia store
(`useExternalWebPreviewForwardsStore`) on remote machines and Capacitor mobile
clients. Clicking **Open in browser** from an active Web Preview panel hands
off its already-open forward into the store instead of dialing a second WebRTC
tunnel; tracked external forwards survive dialog/tab closes and chat switches,
and stop automatically when an active Session archives, any tracked Session is
deleted, or the machine Pinia runtime is disposed. Non-session views and
terminal surfaces keep ordinary external link handling. The toolbar always
shows the logical loopback URL while the underlying transport connects directly
on local Desktop machines for `localhost` and `127.0.0.1`, or tunnels via
`localhost:<localPort>` (preserving `localhost` for TLS SNI, X.509 SANs, and
dev-server host checks) or `127.0.0.1:<localPort>` (for remote `127.0.0.1` and
both local and remote `[::1]` targets) with the target's `http:` / `https:`
scheme preserved.

Pages render inside a unified sandboxed `<iframe>` (`allow-scripts`,
`allow-same-origin`, `allow-forms`, `allow-modals`, `allow-downloads`; omitting
top-navigation and popups), with a compact inline **Open in browser** bar
beneath the toolbar because cross-origin `X-Frame-Options` / `CSP
frame-ancestors` blocks cannot be introspected from parent JavaScript without
false positives. Same-origin path updates navigate the live iframe in
place, a top progress bar reflects tunnel and page loading, and the toolbar
adjusts viewport size without reloading the iframe. Web Preview does not expose
a DevTools toggle: `application.devtools` opens Chromium DevTools for the host
DeskFleet renderer `webContents`, not the preview iframe, so a toolbar control
would inspect DeskFleet itself. Guest-app inspection belongs in an isolated
Electron `WebContentsView` (or the system browser via Open External) once that
hosting path exists.

- **Desktop (Electron)** keeps `webviewTag` disabled, restricts framed HTTP and
  HTTPS origins in CSP `frame-src` to `localhost` and `127.0.0.1` (Blink's CSP
  parser rejects `[::1]` host literals, so both local and remote `[::1]`
  previews tunnel through `127.0.0.1:<localPort>` while external browser opens
  still launch `[::1]` directly on local Desktop), and denies subframe
  permission requests via `configureRendererPermissions`.
- **Mobile (Capacitor iOS, Android & HarmonyOS)** binds local forwards through
  `crates/desktop-viewer` JNI / C-FFI (`mobile_ports`), permits loopback-only
  HTTP cleartext (`NSAllowsLocalNetworking` on iOS, loopback
  `network_security_config.xml` and compatibility mixed-content mode on
  Android, with `MainActivity` keeping loopback `http://` and `https://`
  subframe navigations inside the WebView), routes loopback `http://` and
  `https://` external opens through in-app `SFSafariViewController` on iOS,
  background-keepalive handoff on HarmonyOS, and `PortForwardingService`
  (`dataSync` foreground service) on Android with notification quick-open links
  preserving scheme and host.

Open targets persist per WindowManager scope (`deskfleet.window-layout-v4:<scope>`
and `deskfleet.mobile-web-previews:<sessionId>` or
`deskfleet.mobile-web-previews:machine:<scope>`). Restored background tabs and mobile
overview cards remain disconnected until first activated, and keep their live
preview alive once opened until the user changes target port/host or closes the
tab.

## Relation to external editors

[Issue #74](https://github.com/yet-another-ai/deskfleet/issues/74) requests opening
a Workspace or Session in an external editor. TCP forwarding supplies a
transport that a later editor adapter can use to reach an existing remote SSH
service. It does not implement an SSH server, SSH credentials, editor launching,
or selection of Workspace/Session directories. Local editor launching can be
implemented independently. This capability supports that issue without closing it.
