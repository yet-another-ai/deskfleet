# DeskFleet's webrtc patch

The library sources and licenses come from the published `webrtc` 0.21.2
crate, SHA-256 `bfaa0dbffad326ea458bf767f4e9c33381c669b2e8ebeda5b03fd1e9e7eb22b1`,
upstream commit `3f6e47dc0f3f821fe63e6fbd2c16d5da2ed308b6`. The manifest
retains the library's dependencies, features, and its socket option test
dependency. The workspace lockfile supplies the matching published `rtc` core.
[Upstream release](https://github.com/webrtc-rs/webrtc/releases/tag/v0.21.2)

The async transport in this release skips `turn:…?transport=tcp` URLs. The
local copy backports the six library source files changed in upstream PR #907
at `483eb7e7feb12f016ba782e8f74122858ea205c9`, applying the changes from its
common ancestor `1c07e9f00c0e47c09ca9533faa3ffaa9f00045b7` onto the release.
The credential-rotation unit fixture signs its TURN Allocate success response
for the 0.21.2 core's message-integrity checks.
The ICE client can reach the TURN server over a TCP stream and request a UDP
relay allocation. Stream framing uses the decoder in `rtc-shared` 0.21.2.
TURN gathering retains the brackets around IPv6 literals when resolving a server.
Encrypted `turns:` endpoints need additional transport support.
[Upstream TURN/TCP change](https://github.com/webrtc-rs/webrtc/pull/907)

DeskFleet bounds TURN stream writes to five seconds and retires the stream on
a timed-out write because part of a frame may already be on the wire. Retiring
an allocation also cancels its pending read so the socket can close. Peer
shutdown signals the driver without waiting for space in a full event queue.
If an Allocate request fails or times out, the driver closes that TCP stream
while other candidates continue gathering.
Unit tests in `peer_connection/transport/turn_relayer.rs` cover IPv6 endpoints
and failed allocations. `peer_connection/transport/tcp_transport.rs` and
`peer_connection/mod.rs` cover stream retirement and peer shutdown.

The desktop regression in
[turn_relay.rs](../../crates/native/src/rtc/tests/turn_relay.rs) verifies
native input and video with relay candidates on both peers. Retain it when a
released upstream transport can replace this patch.
