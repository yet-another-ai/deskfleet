# WebRTC key exchange and peer authorization

This document owns remote WebRTC identity, key exchange, and access
lifecycle. [Architecture](architecture.md) owns the component boundaries;
[backend scope](backend.md) places this work in the first backend release.
The local message channel shares the authorization lifecycle below;
SDP, DTLS, and ICE requirements apply specifically to WebRTC.
The native transport performs DTLS. Central identity binding is implemented in
the server's peer routes, with independent grant enforcement in the daemon's
`AuthorizedPeers` service and both client adapters.
[Control-plane verification](control-plane-verification.md) checks
interleavings of the authorization and signaling rules below. This document
remains the decision.

## Signaling resource admission

Peer offers accept at most 2 MiB of JSON and candidates at most 32 KiB. SDP
strings retain their 1 MiB limit. Options accept only `codec` (`h264`, `h265`,
`av1`) and `audio`. Data-only offers omit options; desktop adapters send only
these media preferences. SDP stays at the top level of the offer body, and
client-local session IDs are never options. ICE objects accept only their standard
candidate, media ID, media index, and username-fragment fields. Candidate text is
at most 16 KiB; media IDs and username fragments are at most 256 bytes. Pending candidates have
both a 256-item limit and a 256 KiB serialized JSONB limit, checked atomically.
Database constraints also bound options, SDP, and pending bytes. Migration 24
revokes and discards oversized existing negotiations; those clients reconnect.

Daemon peer events accept only ICE candidates, known connection states, and
bounded errors. Each socket buffers up to 256 validated events and processes
up to 16 at once, with 256 active handlers per API process. Each registration
has a delivery budget of 128 events per second across replicas and reconnects.
When a window is full, workers retain their events and retry in the next
window. The socket reader remains available for RPC responses and heartbeats.
If the socket queue fills, bounded cleanup targets the overflowing event's
peer after verifying its registration and the current socket.

The daemon truncates outgoing peer errors at a UTF-8 boundary. The server
limits error text to 2 KiB, events to 24 KiB and complete event messages to
32 KiB. It discards malformed or oversized events before queueing them.

## Peer allocation budgets

Grant admission is serialized across API replicas by user and Team, within the
same transaction as insertion. Active limits are 16 per login, 64 per user,
64 per Machine registration, 256 per Team, and 32 per purpose per registration
(8 for desktop). Issuance attempts also consume shared fixed windows of 60 per
user per minute and 240 per registration per minute. HTTP returns 429 on
saturation. WebRTC grants reserve capacity before requesting TURN credentials;
provisioning failure attempts to revoke the reservation. Local grants use the same quotas.
During provisioning, the persisted expiry is a two-minute reservation lease,
started after admission locks are acquired. This covers the daemon RPC's full
60-second timeout plus time for routing and final authorization/activation.
Only successful provisioning plus final authorization activates the immutable
grant's full expiry, immediately before returning it. A cancelled request or
crashed process therefore cannot hold unissued capacity for the full grant
lifetime; an expired reservation cannot be activated or returned later.

Failed provisioning, local attachment, and offer negotiation attempt revocation
and its notification. Failure of that cleanup is logged separately with bounded
error codes; it cannot replace the original HTTP status or error code. A failed
notification does not undo a committed revocation. If storage itself is unavailable, the
existing reservation/authorization expiry remains the bound on the grant.

The daemon admits at most 64 active/creating/closing peers per registration and
128 across registrations, including unclaimed local peers. A registration may
have at most 16 unclaimed local peers. Native creation has its own 128-peer cap.
Replay records remain until grant expiry, capped at 4,096 per registration and
16,384 per daemon; saturation rejects new grants rather than evicting valid
records. Closing keeps its allocation charged until cleanup settles.

Expired grants remain available for acknowledged close for 24 hours after
expiry, then maintenance deletes at most 1,000 per pass, cascading negotiation
and ICE snapshots. This bounds retention without changing live grant lifetime.

## Trust model

The central service is trusted to authenticate users and enrolled machines,
authorize their connection, and deliver the correct SDP fingerprints to each
side over authenticated HTTPS/WSS. It binds the originating identity to the
submitted SDP. Each endpoint's WebRTC stack then verifies that the DTLS peer
possesses the private key for the certificate identified by that SDP.
This uses the trusted-signaling model described in
[RFC 8827, sections 4.1 and 4.3](https://www.rfc-editor.org/rfc/rfc8827.html#section-4.1).

DeskFleet-owned account sessions establish the application's user login; it does not automatically bind
that user to a DTLS certificate. DeskFleet's authenticated signaling supplies
that binding. The first release does not use the browser WebRTC identity-provider
API, manual fingerprint pairing, or an additional device-signature protocol.
It does not attempt to protect against a malicious central identity service.

Use the standard WebRTC handshake and encryption implemented by Chromium and
the native WebRTC stack. Do not add a separate application key exchange, shared
Team encryption key, or payload-encryption layer. The API service does not
terminate DTLS or generate, receive, or distribute its private traffic keys.
Central Agent history remains a separate, authorized plaintext storage path.

## Credentials and keys

| Material | Owner and purpose | Handling |
| --- | --- | --- |
| User login credentials/session | Client and API service authenticate a user and device | Used on the API/signaling connection; never sent to the target as an agent-supplied identity claim |
| Machine enrollment credential | Daemon authenticates its registered installation to the API service | Separate from user login and WebRTC certificates; kept on the machine |
| DTLS certificate and private key | Each endpoint's WebRTC stack authenticates that endpoint in the handshake | Generate for each new PeerConnection; keep private material inside the local stack, without export to signaling, history, or logs |
| SDP certificate fingerprint | Identifies the DTLS certificate expected from an endpoint | Bind to the authenticated offer/answer and target; it is not a secret or a bearer credential |
| ICE username fragment/password | ICE connectivity checks for a negotiation | Forward only in the protected signaling exchange; never use as application authorization |
| TURN credential | Authorizes relay allocation and use | Issue temporary relay credentials to authorized peers; keep them separate from machine credentials and application grants |
| Peer authorization record | Server-issued identity, target, transport, purpose, actions, and expiry | Metadata delivered over authenticated signaling, not a new cryptographic key or a reusable bearer token |
| Local claim secret | Binds one centrally authorized local grant to a discovery-authenticated socket | Generated by the server, private to main and the daemon, consumed once, with a maximum 30-second claim window |

Browser PeerConnections generate default certificates when none are supplied;
the browser API does not expose their private key material. DeskFleet keeps this
per-connection behavior and does not persist certificates for reuse.
[W3C RTCConfiguration](https://www.w3.org/TR/webrtc/#dom-rtcconfiguration-certificates)
and [RTCCertificate](https://www.w3.org/TR/webrtc/#rtccertificate-interface)
define these boundaries.

## Establishing a connection

The client is the offerer and the daemon is the answerer, matching the existing
Agent, terminal, and desktop transports.

1. The client requests a peer for a selected Team, target Machine, and transport
   purpose (`agent`, `terminal`, `desktop`, `files`, `ports`, or `mux`) through its authenticated API
   session. The server resolves the user/device, checks Team access, and selects
   the target's authenticated daemon connection. A request cannot supply its own
   trusted actor or expand its permissions.
2. The server allocates a unique `peerId` and an authorization record. It binds
   the server identity, Team, user login/device, optional source Machine, target
   Machine/catalog origin, purpose, permitted actions, issue time, and expiry.
   The initial expiry is at most 24 hours after authorization. `peerId` is
   distinct from Agent Session IDs and is never sufficient to claim ownership.
3. The client creates its PeerConnection, generates an offer, and submits that
   exact SDP under `peerId`. The server accepts it only from the record's
   authenticated client, binds its effective DTLS fingerprints to the record,
   and forwards it with the verified authorization context to the target daemon.
4. The daemon verifies that the server context names its enrolled Machine/Team,
   that the grant is current, and that the purpose/actions are supported. It
   creates a native peer with that immutable context, applies the offer, and
   returns its answer through its authenticated machine connection. The server
   binds the answer and its fingerprints to the same record and delivers it only
   to the originating client.
5. Both sides apply only descriptions delivered for that peer and relay trickled
   ICE candidates through the same authenticated routing. Check direction and
   peer ownership, and resolve the candidate's transport using the bound SDP
   and media section/index. Validate an ICE username fragment when provided;
   when absent, associate it with this peer's single accepted negotiation.
   The native adapter normalizes empty `mid` placeholders using that mapping.
   Buffer candidates arriving before their description within that peer; never
   reuse a queue for a replacement peer. This accommodates the optional fields
   in [addIceCandidate](https://www.w3.org/TR/webrtc/#dom-peerconnection-addicecandidate).
6. ICE selects a path. The endpoints perform DTLS and their stacks verify the
   certificates against the fingerprints in the authenticated remote SDP. A
   mismatch fails the connection; no application traffic is admitted through an
   unverified peer. Certificate proof occurs here, not at the signaling server.
7. The daemon admits the negotiated channel/media operations under the bound
   authorization. Agent commands receive the verified actor from this context;
   request bodies, ACP `_meta`, and DataChannel labels cannot replace it.

The signaling record covers the complete offer and answer, including every
effective fingerprint for negotiated DTLS transports. Require SHA-256
fingerprints for the initial supported stacks. Parse SDP with its session/media
inheritance and transport mapping; do not authenticate a separately supplied
fingerprint while accepting unrelated SDP. SDP fingerprint semantics are defined
in [RFC 8122](https://www.rfc-editor.org/rfc/rfc8122.html#section-5).
The browser reports certificate mismatch as
[fingerprint-failure](https://www.w3.org/TR/webrtc/#dom-rtcerror-fingerprint-failure).

Use a single offer/answer exchange per `peerId` in the first release. An exact
retry by its owner can retrieve the same negotiation result; changing the offer,
answer, actor, target, or purpose cannot mutate an established binding. A failed
or replacement connection uses a new `peerId`, new authorization, and new
PeerConnections. In-place renegotiation/ICE restart is not required for this
release. Pending setup has a 120-second deadline, independently of the 24-hour
authorization ceiling; mobile NAT traversal can consume several seconds before
media starts. A `disconnected` connection is transient during network switches
and page suspension, so clients wait 30 seconds for recovery before treating it
as failed. `failed` and `closed` remain immediate failures. A resumed page
creates a new authorized peer rather than renegotiating the old transport.

### Shared Mux authorization and compatibility

The `fixed4-v1` Mux profile shares one authorized WebRTC peer across Agent, Git,
terminal, file and supported desktop preview streams. Its four reliable ordered DataChannels carry control,
terminal, Agent, and bulk frames. A logical stream is a viewer/service instance,
not a new grant: its stream ID never changes the verified actor, Team, Machine,
actions, or expiry. Separate views of the same terminal retain separate replay
and consumption state. Closing one stream detaches only that viewer or aborts
that file stream's unfinished staging; it does not close sibling streams or
terminate the terminal process.

The daemon advertises `capabilities.mux = "fixed4-v1"` in its catalog. The new
backend derives `capabilities.muxServer = "fixed4-v1"` in machine-list responses
only for that supported profile, replacing any daemon-supplied server marker.
Clients require both markers. This distinction matters during upgrades: an old
backend can relay a new daemon's capability JSON without supporting Mux grants.
Missing or unsupported capability selects the existing purpose-specific peer
paths, and new daemons continue accepting their original channel labels. The
shared control `PROTOCOL_VERSION` remains `1`.

Creating a `mux` grant rechecks the registered daemon's profile. Alongside
Agent/Git, terminal and file actions, the server includes `desktop:preview`
only for a registration advertising both desktop support and
`desktopPreview: "jpeg-v1"`. The client checks the issued grant before sending a
`preview` open message. Older daemons can reject an unknown stream type by
closing the entire peer. The daemon checks the action on each preview open.
The only subscription parameter is a display ID. The daemon fixes the frame
rate, dimensions and JPEG settings. Emergency desktop disconnect closes
active previews and blocks further preview opens on every Mux peer the daemon
has admitted, including peers still negotiating. Other streams continue on
those peers. Resuming previews requires a new Mux grant.

Interactive desktop media and TCP ports
retain their dedicated grants and transports; local Electron Agent/terminal
traffic retains the authenticated IPC path. The daemon checks the requested
logical stream against the immutable grant and preserves each service's
per-operation and outgoing-data checks. A terminal or files stream cannot gain
desktop control or native port-forwarding authority through its label or body.

An explicit unsupported-profile response can select the legacy transport before
business traffic begins. Authentication failures, revocation, network timeouts,
and malformed traffic are failures, not evidence of an older peer. Transport
replacement must not automatically replay submitted commands. Mux revocation,
expiry, and physical connection closure release all logical streams under that
grant, using the same lifecycle below.

## Transport encryption and TURN

Agent and terminal DataChannels carry SCTP over DTLS. Desktop media uses SRTP/
SRTCP keys established by DTLS-SRTP. The stacks derive traffic keys during the
handshake; SDP carries certificate fingerprints and ICE parameters, not those
keys. See [RFC 8831](https://www.rfc-editor.org/rfc/rfc8831.html#section-5) and
[RFC 5764](https://www.rfc-editor.org/rfc/rfc5764.html#section-4.2).

Native peers prefer DTLS 1.3 with X25519MLKEM768, a hybrid of X25519 and
ML-KEM-768. Listing it first makes the DTLS client send a hybrid key share
in its initial handshake. Browser clients use their own WebRTC stack.
Peers without a common hybrid group can negotiate X25519, P-256 or P-384.
Peers limited to DTLS 1.2 use classical key exchange. These choices happen
within DTLS, with no application retry after a failed handshake.

Only the negotiated hybrid exchange provides post-quantum key establishment.
DTLS 1.3 alone does not establish which group was used. Certificate signatures
remain classical, and every connection still verifies the fingerprint from
authenticated signaling. The [native negotiation tests](../../crates/native/src/rtc/tests/dtls.rs)
exercise both roles against peers restricted to hybrid or classical groups.

TURN forwards the already protected peer packets and is not a DTLS endpoint.
Relay credentials authorize relay use, not Session access or decryption.
Use the same identity checks for direct and relayed paths; a relay-only test
must exercise the actual peer protocol. Relay allocation and refresh follow
[RFC 8656](https://www.rfc-editor.org/rfc/rfc8656.html), independently of the
application grant's expiry. Refreshing a relay allocation does not extend
DeskFleet authorization.

## Authorization lifetime and revocation

A connection grant ends when it closes, the server explicitly revokes it, or its
24-hour maximum lifetime expires, whichever happens first. Store `issuedAt` and
`expiresAt` in the immutable context. Normal login-token refresh, signaling
reconnection, and traffic activity do not extend that deadline. Login credentials
are revalidated when creating a replacement connection; first-release renewal
uses a new authorized connection, including a new PeerConnection for WebRTC,
rather than changing an existing grant.

The daemon enforces expiry and revocation, closes the connection and its subscriptions,
and rejects further operations. A client timer improves the UI but is not the
authority. Enforcement includes idle peers and outgoing terminal/media/history
streams, not only the next inbound command. Recheck expiry when handling work
after a suspended machine wakes.

Server logout invalidates peers issued under that application login session.
Removing a Team member invalidates their peers in that Team; removing a machine
invalidates peers targeting that machine. Revocation notices travel over the
authenticated daemon control connection and are applied when received. If that
connection is unavailable, delivery is delayed until reconnection; the local
24-hour deadline still bounds the old grant. A notice can also reach the daemon
before an offer or local claim that was already in flight, and close nothing.
So whenever an offer or local claim fails after its grant was withdrawn, the
setup revokes the grant again and sends a fresh notice, even if the grant was
already revoked. This covers an offer whose answer can no longer be committed
and an offer or claim that fails its final login, access, or grant check.
A setup that times out or fails for another reason also revokes its grant and
notifies once. The heartbeat snapshot remains a backstop, not the revocation
path. On reconnect, reconcile surviving peers with current authorization before
restoring their signaling routes, closing any that are revoked or expired. A
surviving peer cannot be rebound to another user or machine.

Loss of signaling alone does not close an established, functioning peer with an
unexpired grant. It can continue operations already covered by that grant;
new grants and HTTPS management requests still require the server. This does
not create a separate offline account or enrollment mode. Peer ownership and
expiry enforcement must outlive a particular WebSocket connection.

Expiration or revocation disconnects access; it does not cancel an already
accepted Agent task, terminate a shell, or archive/delete a Session. Terminal
controllers detach, provider execution and daemon history continue, and pending
approvals are not implicitly granted. Archive still has its own explicit
resource-closing semantics.

Ports peers separately require `ports:forward` before the daemon enables the
native TCP responder. Forwarding accepts only literal `127.0.0.1` or `::1`
destinations with a nonzero port. A connected peer or a `deskfleet-ports` channel
label alone never enables that responder. The native byte path checks the
grant's absolute expiry independently of the JavaScript event loop; revocation
closes the peer and all its sockets. Desktop and Agent listeners bind only
`127.0.0.1`. Other processes on the initiating Machine can use that port.

For MCP, the backend binds the initiating registration and Session to the
delegated user's login in the grant. The target daemon checks its separate
`remoteAgents.allowPortForwarding` permission before enabling forwarding
and every five seconds while the peer is live. The initiating MCP lease
owns the listener. Its peer shares daemon admission and replay limits.
See [TCP forwarding](ports.md) for ownership and flow control.

Files peers and Mux file streams require `files:read` or `files:write` on each operation and
outgoing response. Closing a files peer or logical stream aborts its unfinished destination staging;
committed files remain. The application owns the transfer queue independently of
Agent and desktop viewers. See [files and transfers](files.md).

## Local channel authorization

The [direct local channel](architecture.md#local-message-channel) carries Agent,
Git, and terminal messages under the same verified server, user/device, Team,
target Machine, purpose, actions, and expiry as remote access. The immutable
`transport` distinguishes `local` from `webrtc`; local grants cannot be used with
SDP/ICE endpoints, and WebRTC grants cannot be claimed on local IPC.

Electron main first verifies the selected target against the daemon's active
registration on the signed-in server and selected Team. It requests
`POST /api/peers/local` for the Agent or terminal purpose. The backend checks
current membership and machine access, records the grant, and delivers it with a
random one-use claim secret through the machine's authenticated `peer.local`
control request before returning it to main. No ICE configuration or TURN
allocation is involved. The daemon independently checks target identity, actor,
purpose, transport, and grant lifetime.

Cross-instance delivery can temporarily persist the secret in the existing
routing inbox, with its 120-second retention and database-backup trust boundary.
It is absent from grant records, reconciliation snapshots, and the Agent journal;
the daemon's 30-second claim window still bounds its use.

Main retains the secret and opens a dedicated discovery-authenticated Unix-domain
socket or Windows named pipe. `localOpen` consumes the secret and binds the grant
to that socket. Claims expire after at most 30 seconds or at grant expiry,
whichever comes first; closing a claimed connection cannot make its secret
reusable. Local discovery tokens authenticate only the socket, and a renderer's
connection ID or purported actor/grant cannot authorize Team resources. The
preload exposes scoped open/send/close operations and events, never claim tokens
or arbitrary daemon methods.

`localSend`, `localAck`, and `localClose` affect only the claiming socket's
channel. The daemon enforces existing Agent/terminal actions and verified audit
actors. Outgoing frames occupy a bounded delivery window until the owning
socket acknowledges each frame for its peer. Terminal consumption has its
own byte-offset credit. Expiry, revocation, and periodic grant reconciliation close
both inbound and outbound access through the shared `AuthorizedPeers` lifecycle.

Window closure, navigation, renderer failure, or account changes release its
access without stopping Agent execution, pending approvals, shells, or replay
history. Losing signaling alone does not end a valid local grant; fresh access
still needs central authorization. Renewal creates a new grant and one-use
claim; signaling reconnect never extends the original maximum 24-hour expiry.

## Storage and implementation boundaries

Keep negotiation SDP and ICE data only in bounded connection/setup state as
needed. Do not put SDP, ICE passwords, TURN secrets, machine credentials, or
private key material in the Agent journal or application request logs. Connection
audit can retain actor, target, purpose, timestamps, expiry, and outcome.
Because authenticated server channels already carry the binding, no independent
SDP signature/JWT verification subsystem is needed for this trust model.

| Boundary | Implementation responsibility |
| --- | --- |
| [Native peer](../../crates/native/src/rtc/mod.rs) uses default certificate generation and standard remote SDP processing | Preserve stack-owned key generation and fingerprint verification; do not disable verification or expose private keys through napi |
| [Generated control protocol](../../packages/protocol/src/generated/central-control.ts) carries authenticated peer context | Keep central peer identity, immutable description binding, and expiry separate from resource IDs |
| [Authorized peers](../../apps/daemon/src/peers/authorized-peers.ts) owns local and remote access | Bind terminal access and Agent actors to daemon-owned authorization/lifetime state |
| [Remote client adapter](../../packages/client/src/remote.ts) tracks signaling and grants | Distinguish signaling availability from RTC failure and explicit revocation; preserve working peers within their grant |
| [Agent journal actor](../../apps/daemon/src/agent/store.ts) records the authorized caller | Supply verified user/device identity from the bound peer, with source Machine absent for browsers that have none |
| [Native ICE configuration](../../crates/native/src/rtc/types.rs) already supports servers and relay-only policy | Pass authorized server-provided ICE configuration to both endpoints |

The locked native dependency generates a certificate for each default
PeerConnection and checks the remote handshake certificate against its SDP
fingerprint. The server and daemon implement authenticated identity binding,
operation authorization, and connection lifecycle around that transport.
Local discovery tokens remain local transport credentials and cannot authorize
Team resource access on either transport.

## Acceptance

- Remote Electron and Web establish Agent and terminal peers through authenticated
  signaling, both directly and through forced TURN. Verify the existing media
  transport uses the same binding without expanding desktop-control scope.
- A changed fingerprint fails the assembled connection. Missing or unsupported
  fingerprints and mismatched SDP/context are rejected before domain traffic.
- Another user's `peerId`, a different target/Team, a wrong-purpose channel, and
  stale answer/candidate messages cannot acquire or broaden access.
- Agent audit attributes the verified user/device even if `_meta` claims a
  different identity. Terminal permissions survive a signaling reconnect only
  under the same valid peer context.
- Signaling loss leaves a valid working peer usable. Explicit revocation or
  24-hour expiry closes access, including outbound streams, without stopping
  Agent tasks or shells. Use a controlled clock to exercise the expiry boundary.
- Signaling reconnect does not reset expiry; a replacement peer requires current
  authorization and fresh key establishment, and restores history without
  replaying accepted commands.
- Operational logs and synchronized history contain no handshake/relay secrets
  or private keys. No test needs to reimplement or retest the cryptographic
  primitives supplied by the WebRTC stacks.
