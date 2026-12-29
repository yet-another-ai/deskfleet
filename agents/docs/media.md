# Native WebRTC and media

The transport and media implementation is adapted from
[`dsh0416/desk-fleet`](https://github.com/dsh0416/desk-fleet) at
`e4b963274b4afae8a7b8065d9efe5c6770bf9339`: its `rust/capture`, `rust/encoder`,
`rust/nvenc`, `rust/nvenc-sys`, and `rust/streamer` code. The original streamer's
process and JSON-RPC service are replaced by reusable Rust APIs and a thin
napi-rs boundary. The TypeScript daemon owns peer sessions.

## Transport

`deskfleet_native::rtc::Peer` uses the [patched WebRTC driver](../../vendor/webrtc/README.deskfleet.md)
and the `rtc` Sans-I/O core. [DTLS negotiation](webrtc-security.md#transport-encryption-and-turn)
applies to media and data-only connections.
Each peer owns its connection, optional video/Opus tracks, DataChannel event
readers, and RTCP reader tasks. The API accepts
ICE servers and credentials from the signaling caller, including TURN and a
relay-only policy. No public STUN server or credentials are hardcoded.

For a `turn:` URL with `transport=tcp`, a native viewer or daemon opens a TCP
connection to the TURN server and requests a UDP relay allocation. A mobile
viewer can use this path when the carrier blocks outbound UDP. Advertise a TCP
TURN URL in the grant and allow connections to its listening port. The TURN
server still needs its UDP relay port range. The native driver does not support
`turns:` (TLS). Browser viewers use the browser's own ICE implementation.

Offer/answer operations begin trickle ICE. Consume `nextEvent()` and forward
`iceCandidate` events through the signaling service. Apply remote candidates
after installing the remote description. `iceGatheringComplete` marks local
completion. Events also report state changes, channel open/close, binary/text
messages, keyframe requests, and errors. The queue holds 4,096 events (with
inbound DataChannel frames gated to 2,048 queued events) and reports
an overrun when full. One consumer owns each peer's event loop.

DataChannels are ordered and reliable by default. Disposable desktop pointer
movement uses an unordered channel without retransmission. Messages are limited to 64 KiB, each
channel has an 8 MiB buffered-send budget, and SCTP advertises an 8 MiB receive window. A full buffer is an explicit error;
callers must pace/chunk larger terminal or operation results. Default RTCP
interceptors handle reports and retransmission. PLI/FIR requests and connection
establishment request encoder keyframes.

Native peers can exchange host candidates while STUN and TURN hostnames
resolve. Each lookup has a five-second deadline. During the 30-second initial
ICE connection window, native peers check candidate pairs at the default 200 ms
interval. The 300-request budget per pair covers the scheduled checks and leaves
room for extra checks triggered by trickled candidates. ICE can nominate a
working peer-reflexive endpoint after 100 ms. The driver also wakes for
signaled UDP and mDNS candidates and keeps the UDP socket available after an
unreachable-path or oversized-datagram error.

The H.265 RTP payloader is carried over from the old project to support mixed
three- and four-byte Annex B start codes. The sample track uses the negotiated
payload type and validates the encoded codec profile with the new sender API.
Video uses H.264 constrained baseline, H.265 Main, or AV1 Main, selected before
negotiation. Native viewers additionally support PyroWave (`video/PYROWAVE`),
bound statically from a minimal vendored subset of `Themaister/pyrowave` via
`pyrowave-sys` and `pyrowave` (Vulkan compute on Windows, Linux, and Android;
Apple7+ Metal on macOS and iOS). BGRA capture uses full-resolution YUV 4:4:4.
The sender uploads packed BGRA once. A shared wgpu render pass converts it to
three full-resolution R8 textures using the same full-range BT.709 coefficients
and rounding as the CPU converter. Vulkan shares these textures with PyroWave
on the same physical adapter. Metal submits the conversion and encode on the
same command queue. An unavailable GPU conversion path falls back to planar
CPU conversion for that encoder.
ScreenCaptureKit supplies full-range BT.709 NV12 on macOS. The Metal encoder
reads that IOSurface directly as 4:2:0. The RTP header identifies the chroma
format and dimensions of each frame, including after a capture format change.
**Auto** mode starts on the best standard codec (AV1 → HEVC → H.264) and never
selects or upgrades to PyroWave. Choose PyroWave manually from the Config codec
menu when both endpoints advertise it. An encoder failure excludes that codec
until reconnect. Browser viewers and preview thumbnails never select PyroWave.
Native peers still expose the reserved `deskfleet-bw-probe` DataChannel and LAN
path helpers for diagnostics and tests; they are not used to change codecs.
H.264/H.265 input is Annex B; AV1 is an OBU stream; PyroWave carries its own
intra-only packetized wavelet blocks inside a 6-byte self-describing RTP header.
The viewer groups these packets by RTP timestamp and restores sequence order
within each frame. After observing the preceding frame's marker, the viewer
releases a frame as soon as it has every packet through its marker. At startup,
after a missing marker, or while there is a gap, earlier packets can still
arrive. A newer timestamp or an idle poll at least 10 ms after the marker
releases the available packets for decoding. The viewer keeps the newest waiting
frame while the GPU is busy, so it can drain RTP continuously and record packet
loss before applying decode backpressure. A high-detail 1080p frame can span
hundreds of RTP packets. The WebRTC sender handles up to 32 consecutive ready
RTP events per driver turn. After a full batch it yields to other ready tasks,
including the track consumer on a single-threaded runtime. Control events
keep their channel order and the pacer still governs network writes. Encoders select
levels automatically. Resolution and frame-rate adaptation to the remote
decoder's level are not implemented; callers must choose settings the receiving
device can decode. Sending video peers enable webrtc-rs send-side congestion
control (GCC with TWCC feedback and a pacer). The estimator's target bitrate
drives live hardware-encoder retargeting, clamped to the stream's configured
ceiling (default 8 Mbps). Windows NVENC uses live session reconfiguration when the device supports it.
An unsupported device recreates once at the requested target, with capture
backpressure preventing a growing send queue. The browser WebRTC stack owns receive-side decoding and
playback for the embedded viewer. The
[native desktop window](#native-desktop-window) uses the Rust receive path.

`Peer::new_video_receiver()` creates a receive-only video transceiver without
adding a sending video track. Its single `VideoReceiver` consumer reads complete
RTP datagrams and can request PLI refreshes. Closing the owning peer cancels
reads, including while waiting for the first remote track. Packet reordering,
depacketization, and decoding belong to the receiving media pipeline; the
transport does not discard compressed reference pictures to follow presentation
backpressure.

## Display names and numbers

Capture IDs are opaque routing identifiers, not user-facing monitor numbers.
Windows uses an `HMONITOR` handle and Wayland allocates a new ID for every
authorized source generation. Preview cards and both viewers use separate
optional `name` and `displayNumber` metadata, falling back to the current list's
one-based ordinal. Selecting a label still sends the original capture ID.

Windows joins active DisplayConfig targets to the GDI source name and exposes
the friendly monitor name with its GDI device label. Its display number comes
from `DISPLAYn`, with an enumeration fallback. These numbers identify Windows
outputs and are not a promise of permanent physical identity. X11 forwards its
existing RandR output name.

Wayland keeps monitor presentation metadata in its native authorization owner.
KDE output names and unambiguously matched GNOME DisplayConfig monitors can
retain their user-facing numbers across authorization resets. The local number
mapping (`wayland-monitor-numbers.json` in the daemon directory) is independent
of the restore token and never authorizes capture or input. GNOME matching uses
the logical layout, scale, and transform; ambiguous
or mirrored matches keep a generic label. Metadata lookup or storage failures
must not discard an otherwise valid Portal grant. A missing identity falls back
to a current-list number. The generic Portal stream ID is scoped to restoration
and is not treated as a permanent physical monitor identifier.
GNOME identities include the connector and hardware tuple; KDE identities use
the output name. Changing ports or docks may therefore assign a new number.

## Capture and encoding

| Platform | Capture | Video encoder | System audio |
| --- | --- | --- | --- |
| macOS | ScreenCaptureKit / IOSurface | VideoToolbox hardware H.264/H.265/AV1, subject to runtime support; optional x264 H.264 fallback | ScreenCaptureKit → Opus |
| Windows | DXGI Desktop Duplication / D3D11 | NVENC, then Media Foundation hardware H.264/H.265/AV1, subject to GPU/driver support; optional x264 H.264 fallback | WASAPI default playback endpoint → Opus |
| Linux Wayland | RemoteDesktop + ScreenCast portal / PipeWire, or `zwlr_screencopy_v1` fallback when RemoteDesktop is unavailable | GStreamer VA-API or NVENC H.264/H.265/AV1, subject to GPU/driver support; optional x264 H.264 software fallback | Default output monitor → Opus |
| Linux X11 | RandR / MIT-SHM or GetImage with XFixes cursor | Same encoders as Wayland | Default output monitor → Opus |

Windows captures the shared mix from the default multimedia playback endpoint through
WASAPI in the active console session. Both the user daemon and the optional desktop
service use the system API without installing a virtual audio device. Windows mixes
all streams routed to that endpoint, which can include streams from other logon
sessions. A live capture releases its playback endpoint when its session loses the
console and can reopen it when the same session returns. The service continues to
check ownership of the active console. An audio failure leaves video capture running.

Linux X11 and Wayland load `libpulse.so.0` on demand and capture the default sink’s
monitor through the logged-in user’s PulseAudio or pipewire-pulse service. Capture
follows changes to the default output and pins each recording to the selected
monitor so unplugging a device cannot redirect capture to a microphone. Both
platforms convert the output mix to 48 kHz stereo float PCM for the existing
20 ms Opus encoder. Display previews stay silent.

WebRTC DataChannels and Opus encoding work without a display. Loading the addon,
creating a peer does not enumerate displays or probe video encoders. On Linux,
daemon capability discovery checks the selected desktop backend and optional
video encoding runtime without requesting consent. `captureDisplays()`,
`supportedVideoCodecs(displayId)`, and `startDesktop()` are explicit operations. Capture requires an interactive
graphical session and any platform recording permission.

On Windows, capture creates its D3D11 device on the adapter that owns the
selected display. Codec discovery probes NVENC and Media Foundation on that
same display's adapter, without a global cache or a union of other GPUs' codecs.
The capability response attaches codecs to each display. Desktop Settings
shows the codec the viewer will use and updates it when the selected display
changes. The viewer picks the first codec in AV1, HEVC, H.264 order that both
that display and the browser can use. It does not offer a codec menu.
Encoding first tries NVENC on that device. If NVENC startup
fails, it tries hardware Media Foundation transforms for the same codec on the
same adapter. For H.264, exhausting those hardware backends tries the optional
GStreamer `x264enc` pipeline. macOS requires hardware acceleration for its
VideoToolbox session and tries the same x264 pipeline if H.264 hardware startup
fails. Neither platform converts a negotiated H.265 or AV1 session to H.264.

Media Foundation, VideoToolbox, and x264 candidates must produce a packet from
the first real captured frame before selection. Startup polling allows one
second for asynchronous output; a failed candidate is released before the next
attempt. Once a backend has produced output, it remains selected for that
session. Mid-session failures follow the existing viewer reconnect behavior.
Codec discovery adds software H.264 only when the GStreamer runtime and its
required pipeline elements are present.

The shared x264 pipeline uses `ultrafast`, `zerolatency`, two slice threads, and
no B-frames. It preserves the negotiated H.264 profile, keyframe requests, and
live bitrate changes. Software encoding reads the native surface back to CPU
memory; macOS row padding is removed before encoding. An odd trailing column
or row is cropped to satisfy x264's 4:2:0 input requirements. Working native
hardware paths keep their GPU surfaces and do not require GStreamer.

Changing the negotiated codec requires a new peer. In Auto, if the video encoder fails
while starting, while waiting for its first packet, or mid-session, the viewer
closes that peer and negotiates the next common standard codec. The sender reports
`reason: "encoder"` for a failed encoder. A pinned manual codec, including
PyroWave, surfaces the failure in the window instead of negotiating another
codec. Permission, missing display, ICE, and other transport failures stop
without another codec. Older callers omit `reason`; those failures are not
retried.

The shared source has an overall 30-second deadline for its first nonempty
video packet after capture opens, including waiting for a captured frame and
trying encoder candidates. Viewers await this source-wide startup result before starting their own
30-second first-keyframe delivery deadline. Joining an already producing source
starts that viewer deadline immediately. A viewer deadline is a transport failure
and does not trigger codec fallback; actual source startup and encoder failures
retain their classification for every attached viewer.
Audio produced before the first video packet is discarded so it cannot fill the
broadcast while viewers wait for video readiness.
Local desktop-start and close IPC allow 45 seconds for startup and cleanup;
the browser and native viewers give connection setup 120 seconds, then start a
separate 120-second media-start deadline when requesting capture on the connected
peer. Time spent negotiating SDP/ICE does not consume the encoder's startup
window or mask its failure classification and codec fallback. After the first
packet, a gap in encoder output alone does not fail the stream. Explicit capture,
encoder, and transport errors still end it and retain their error classification.

Windows NVENC uses P3 with ultra-low-latency tuning and CBR for H.264, HEVC,
and AV1. B-frames, lookahead, and temporal AQ are explicitly disabled; the
infinite GOP and on-demand keyframes remain unchanged. The preset's VBV and
multipass settings are retained. Spatial AQ remains disabled: a synthetic
scrolling-text comparison on an RTX 4090 showed that spatial AQ and a one-frame
VBV budget reduced text fidelity, especially on the first frame. P3 modestly
improved quality over P1 in that comparison, while P4 added
encoding time for little further benefit. This is a workload-specific choice
within the [NVENC tuning controls](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-video-encoder-api-prog-guide/index.html#encoder-tuning-info-and-preset-configurations);
other GPUs and content still need measurement. Linux's GStreamer encoder
configuration is separate.

The Media Foundation backend converts BGRA to limited-range BT.709 NV12 on the
GPU and supplies retained D3D11 textures to the asynchronous hardware encoder.
It requires a D3D11-aware H.264, H.265, or AV1 hardware MFT and a compatible
video processor.
It uses bounded input buffering, low-latency configuration, and requested keyframes.
For AV1, the encoder retains the current sequence header from the output media
type or bitstream and includes it on clean points. This lets the RTP packetizer
mark a new coded sequence for viewers joining or recovering after loss.
An unsupported optional force-keyframe property is logged without aborting frame
submission. The capture worker retains the latest owned frame so PLI/FIR can
request a new keyframe even when the desktop stops changing. Repeated submissions
receive increasing timestamps. At most four MF inputs are in flight and one
latest sample waits for input capacity.
After startup, polling keeps these bounded samples through gaps in hardware
output, without an output inactivity deadline. Explicit flush/drain operations
remain time-bounded.
Codec discovery opens a probe session on the display adapter. Starting the
stream for the selected display makes sure that its dimensions and bitstream
headers match the configuration.

For diagnostics, set `DESKFLEET_WINDOWS_ENCODER` in the daemon's environment to
`auto` (default), `nvenc`, `media-foundation`, or `x264` before starting the process.
An explicit backend never falls back to another encoder. `media-foundation`
advertises the codecs that have a working hardware MFT on the display adapter.
`x264` advertises only H.264 when its optional runtime is available. These
overrides allow testing MF or x264 on a machine with NVENC.
With the Windows desktop service installed, this diagnostic setting belongs to
the service's environment; changing only the user daemon's environment does not
change the service workers' encoder selection.

macOS has the corresponding `DESKFLEET_MACOS_ENCODER` values `auto` (default),
`videotoolbox`, and `x264`. Explicit selections remain strict; `videotoolbox`
requires hardware acceleration and `x264` requires the optional runtime.

### Windows locked-desktop access

The Windows welcome page and Settings → Permissions → **Remote control while
locked** install the optional `DeskFleetDesktop` Windows service and its
on-demand `DeskFleetMaintenance` companion service after explicit administrator
approval. Welcome checks service status silently and uses the same installation
controller as Permissions. Users can skip the step or retry after canceling
approval; completed setup is not repeated. The NSIS app remains a per-user
installation. Both services run from `Program Files/DeskFleet Desktop Service/`
(`deskfleet-desktop-service.exe` and `deskfleet-maintenance-service.exe`), with
write access restricted to administrators and SYSTEM. No additional display or
input driver is installed.

NSIS application updates never prompt for UAC or block on service maintenance so
remote desktop users do not lose access during an unattended upgrade. Instead,
`DeskFleetMaintenance` stays stopped (`SERVICE_DEMAND_START`) with its SCM DACL
permitting interactive users only `SERVICE_QUERY_STATUS | SERVICE_START`. On
startup (or from Settings), the updated app streams a newer bundled
`deskfleet-desktop-service.exe` and its signed manifest over an authenticated
local named pipe (`\\.\pipe\deskfleet-maintenance-service`) directly into the
protected staging directory without passing any caller filesystem paths to
`LocalSystem`. `DeskFleetMaintenance` verifies the SHA-256 digest, checks the
format 2 manifest's ML-DSA-65 signature against its compile-time trusted public keys
(`DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS`), enforces a monotonic SemVer floor
against `desktop-service.installed.json` and its own version to prevent
downgrades, atomically swaps and restarts `DeskFleetDesktop` with recovery
rollback, and exits. For unsigned builds and installations where `DeskFleetMaintenance` is missing,
outdated, or rejects the silent update, DeskFleet surfaces a bottom-left sidebar
update notice alongside Settings → Permissions → **Update**. The user approves
UAC to install both current services while DeskFleet remains connected. This
also provisions the trusted ML-DSA-65 keys on hosts upgrading from the original
maintenance service.

When installed, display discovery, codec probing, capture/encoding, and input use
the service. A missing service preserves the user-process backend. A stopped or
failed installed service is reported as an error rather than silently selecting
a backend that cannot access the lock screen. The native media pipeline is shared
between both modes. Frames remain in Rust; only encoded packets cross a bounded
named-pipe protocol before the user daemon sends them over its existing WebRTC peer.
Video encoder errors retain the normal codec-fallback classification.

The service accepts local pipe clients only. It checks the caller's token SID and
OS session against the logged-in physical console user, then starts a SYSTEM
worker in that session. Client connections verify the broker PID against Windows
SCM and the worker PID against the broker's reply. Worker pipes restrict access
to SYSTEM and the console owner, require a per-worker secret, and continuously
recheck console ownership. Logout or switching to another OS user closes that
access. The service is a desktop capability for the local OS user; Team grants
remain enforced by the user daemon before accepting remote desktop operations.
It offers no file, process-launch, or network-forwarding RPC.

Capture and input threads bind to the current input desktop. Input requests
`DESKTOP_JOURNALPLAYBACK` on its desktop handle so Windows accepts `SendInput`;
capture does not require that right. A desktop change
invalidates old captured surfaces and encoder output, recreates duplication, and
requests a fresh keyframe. Input refresh releases held controls across desktop
changes, including while no new input arrives. Closing a peer closes its worker
connection; service shutdown signals workers to clean up before terminating any
that fail to exit. The existing exclusive-controller rule remains per daemon.

The supported scope is the same already-logged-in console session: connecting
while locked and continuing through lock/unlock. A logged-out machine, another
user's desktop, RDP-only sessions, and displays absent from Windows are outside
this path. The Electron app or standalone user daemon must remain running.

Windows controllers have a **Send Ctrl+Alt+Del** toolbar action when capability
discovery reports a running service and policy that permits software SAS. It sends the
explicit `secureAttention` input event after releasing remote held keys. The
service calls Windows `SendSAS` for the authenticated console session. Existing
`SoftwareSASGeneration` policy must allow services (value 1 or 3); a disallowed
policy is reported as an error. DeskFleet does not modify this machine policy.

Validate this path on Windows hardware with a working DXGI display and hardware
encoder; a Linux cross-build does not exercise Winlogon, UAC, SCM, or GPU desktop
switches. Install the packaged app, enable the setting, and use a second client:

1. Connect with control, move the pointer and hold and release a modifier. Lock
   the host, enter its password remotely, and verify capture and input continue
   after unlock.
2. Disconnect, lock the host locally, and create a fresh viewer/control peer.
   Confirm display/codec discovery and the first frame work while locked.
3. Exercise Ctrl+Alt+Del with service-allowed SAS policy. With disallowed policy,
   confirm fresh capability discovery hides the action. If policy changes after
   discovery, the action must report the failure without changing Windows policy.
4. Switch to another OS user or log out. Verify existing workers stop and the
   original user's daemon cannot attach to the new user's console desktop.
5. Stop/remove the service during active control, then reinstall it. Check that
   held controls release, stopped-service errors are visible, and a fresh
   connection succeeds after restart. Test an app update and an uninstall with
   both accepted and cancelled administrator approval.

On macOS, the daemon owns Screen Recording and Accessibility consent through the
shared `DesktopPermissions` lifecycle. The desktop app starts its enabled hosted
daemon during startup, then the welcome page guides Full Disk Access,
Screen Recording, and Accessibility in order. In this guided mode, startup and
focus refreshes only check permissions; each explicit welcome action requests
one permission through authenticated local IPC. Standalone daemons request all
permissions independently once startup owns discovery and local IPC is ready.
The native checks and requests run on Rust workers, without starting capture or
initializing input. Screen Recording also covers the current ScreenCaptureKit
system-audio stream. Pending or denied permission does not block agents,
terminals, catalog operations, or daemon cleanup. Windows returns `not-required`
without prompting. Linux uses the backend-specific access checks described below
and does not require Full Disk Access.

### Linux desktop selection

`deskfleet-linux-desktop` selects one backend for native access, capture, and
input for the lifetime of the daemon process. `XDG_SESSION_TYPE=wayland` or a
nonempty `WAYLAND_DISPLAY` selects Wayland, including when `DISPLAY` also points
to Xwayland. Otherwise a nonempty `DISPLAY` selects X11. No graphical environment
means desktop access is unavailable. Restart the daemon after changing its
session environment. Failed Wayland authorization never falls back to Xwayland;
the X11 connection also rejects servers advertising the XWAYLAND extension.

The authenticated local `hello` and permission snapshots carry
`linuxDesktopBackend` (`wayland`, `x11`, or `null`). Wayland retains its two welcome
permission steps. X11 skips those Portal steps and silently checks the user's
X server access; successful checks report `not-required`. Connection errors
remain visible in Desktop Settings. Neither backend starts capture or input
while checking permissions.

### Wayland authorization and media

Linux supports the current user's logged-in, unlocked Wayland desktop through
RemoteDesktop portal v2, ScreenCast, PipeWire, and EIS as the primary path on
compositors such as GNOME and KDE where `org.freedesktop.portal.RemoteDesktop`
advertises both keyboard and pointer devices (`AvailableDeviceTypes & 3 == 3`).
When `RemoteDesktop` is unavailable or advertises no keyboard/pointer devices
(for example, niri with `xdg-desktop-portal-gnome`), `deskfleet-wayland` falls
back to:

- `WlrNative` unprompted multi-monitor capture via
  `zwlr_screencopy_manager_v1` + `wl_shm` when advertised by the compositor
  (bypassing ScreenCast consent and not requiring GStreamer `pipewiresrc` for
  capture), or a standalone `ScreenCast` session (using v4+
  `persist_mode`/`restore_token` when supported) otherwise.
- Wayland virtual input via `zwlr_virtual_pointer_manager_v1` +
  `zwp_virtual_keyboard_manager_v1` (with `±1px` fractional-scale output
  matching tolerance).

When the portal implements `org.freedesktop.portal.Clipboard`, the primary
RemoteDesktop session requests clipboard access before `RemoteDesktop.Start` so
plain-text clipboard updates can flow in both directions while remote control is
active. The portal requires an unlocked desktop. System audio comes from the
user’s audio server independently of the portal.

After discovery and local IPC are ready, both standalone and Electron-hosted
daemons request screen and input access together. This runs asynchronously so a
pending dialog does not block other daemon work. The user grants access locally
and selects monitors when the desktop provides a picker. `deskfleet-wayland` owns one shared portal session on
a dedicated runtime thread. Viewer disconnect and controller release keep that
session alive; daemon shutdown cancels pending consent and closes it.

The request uses `persist_mode=2` on `RemoteDesktop.SelectDevices`. A returned
opaque restore token is atomically saved as `<daemon directory>/wayland-restore-token`
with mode `0600`, and replaced by every successful Start response. The token
never enters central storage or peer messages. Subsequent daemon starts restore
it; explicit display discovery can also restore after the compositor closes a
session. Discovery issued while that consent dialog is still open waits for the
grant already in progress and then lists the resulting monitors. An active
session reconnect needs no prompt. Across session recreation,
unattended restoration depends on the portal retaining the grant: a revoked or
expired token may require local consent again. A saved token alone never reports
granted permission. Permission refresh only reads current state.

Welcome and Settings → Permissions explain that each wanted monitor must be
selected when the system dialog provides a picker. GNOME can offer monitor
selection, while KDE's combined remote-desktop flow can authorize all outputs
without a separate picker. Their Wayland screen-sharing action remains available
after access is granted so the user can authorize screen sharing again. This
explicit local action closes the current screen/input session, discards its
saved restore token, and opens fresh combined consent with multiple monitor
selection enabled. Existing viewers and controllers lose the old source IDs;
the permission watch stays active and publishes the replacement grant. Cancelling
does not restore the old selection. Startup restoration, permission refresh,
and input-only retries do not reselect screens.

The D-Bus connection registers `io.github.yet_another_ai.deskfleet` before portal
calls. Linux desktop packaging uses the matching `.desktop` basename; standalone
launches create a hidden user desktop entry only when no installed entry exists.
Run the daemon as the logged-in user with the session bus and Wayland environment,
not as a root system service.

ScreenCast v6's `pipewire-serial` selects the PipeWire object when available;
older backends use the returned node ID. Public display IDs identify this live
portal generation and become invalid when it closes. Each viewer gets a new
`OpenPipeWireRemote` connection. ScreenCast dimensions are logical; encoding uses
the negotiated frame's pixel dimensions. EIS `mapping_id` associates a monitor
with its absolute-pointer region, including scaling and monitor offsets.
Without mapping IDs, pointer input is accepted only for one unambiguous absolute
region. Monitors that cannot be mapped stay capturable; a missing or failed
input connection does not cancel the portal grant. An explicit access request
retries that input connection while screen capture remains granted and remote
input is disconnected. Display listing reuses the session without retrying it.

`deskfleet-gstreamer-media` loads GStreamer inside the native process on demand.
Wayland capture prefers variable-rate PipeWire updates with no source-side cap
and also accepts fixed-rate sources. Mutter 50 can skip a monitor refresh that
arrives slightly before a negotiated deadline. Each viewer profile applies its
own frame rate at the appsink and leaves the newest sample queued until due, so
the final update is delivered even when the desktop becomes idle.
[Mutter frame scheduling fix](https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/5358)

For H.264, HEVC and AV1, a compatible VA encoder lets the capture worker request
DMA-BUF from PipeWire. GStreamer negotiates the DRM format and modifier with
`vapostproc`, which imports the buffer and writes NV12 into its own VA surface
pool. The same path accepts system-memory input when the compositor and driver
cannot agree on a DMA-BUF layout. If initial import fails, the worker retries
with system-memory input to the GPU converter. The worker retains the latest output
surface for keyframe requests, allowing PipeWire to reclaim its input buffer.
The encoder shares the capture VA display and receives a new timestamped
`GstBuffer` header referencing the same NV12 memory. Bounded video streams use a VA
scaling pass when the captured pixel dimensions exceed the requested size.

If VA capture or encoding fails for that source, the worker reopens the same
authorized PipeWire source for packed BGRA. This path copies each sample into
owned pixels before returning the PipeWire buffer. GStreamer's appsrc then
retains those pixels. VA tries GPU conversion to NV12 and NVENC tries packed
BGRA input. Factories that reject these inputs can use CPU conversion, with up
to four threads. H.264 can also fall back to the optional `x264enc` plugin. Linux
probes H.264, H.265, and AV1 independently, requiring a registered encoder and
parser for each advertised codec.
The viewer uses the existing AV1 → HEVC → H.264 preference among the codecs both
ends support. An encoder failure retains the existing fallback to a new peer
with the next common codec.

Encoder candidates are checked with the first real frame. H.264 constrained baseline and H.265 Main produce
Annex B access units with parameter sets on keyframes; AV1 Main produces OBU
temporal units. Codec-specific settings disable frame reordering/lookahead so
an idle desktop can emit a frame immediately. The VA H.264 encoder uses one
reference frame to sustain real-time 4K encoding on Intel Arc. x264 uses its
`ultrafast` preset with `zerolatency` tuning on two slice threads. It cannot
encode odd 4:2:0 sizes, so its input drops a trailing odd pixel column and row. Requested
keyframes use the latest retained frame. Portal closure invalidates capture and
input; every bounded capture poll checks the source generation so retained
frames cannot outlive authorization.

One EIS connection belongs to the portal session and is retained between
controllers. The existing exclusive-controller rule, Team grants, input
DataChannel, normalized coordinates, physical key codes, and held-key cleanup
apply unchanged. Device removal releases that device's held state. An EIS
disconnect or stream error releases remote input and leaves the ScreenCast
session running for current viewers. The daemon publishes that change to
connected clients, so accessibility follows the live input connection while
screen capture stays granted. Changes received during consent or an older check
queue a fresh permission check after it settles, without requesting consent again.
Daemon shutdown ends that watch; a later daemon
in the same process watches again. An input controller never closes another
viewer's portal session. Portal closure still ends capture and input together.

### X11 capture and input

`deskfleet-x11` uses x11rb's Rust transport with the logged-in user's `DISPLAY`
and Xauthority credentials over a local Unix socket (`:N.S` or `unix:N.S`).
TCP and SSH-forwarded displays are unsupported. Connection, authentication,
and discovery have a shared two-second deadline: expiration interrupts the
socket and joins the watchdog, so an unresponsive X server cannot hold daemon
capability queries indefinitely. It requires an accessible X server with a
TrueColor root visual and XFixes for the default visible cursor.
RandR 1.3 enumerates active CRTCs, their refresh rates, and
root-relative monitor bounds; a server without active RandR outputs exposes its
root screen instead. Capture and input share those source IDs and bounds,
including multiple X screens. A monitor moving, resizing, disappearing, or a
root-size change invalidates that source; reconnect after refreshing displays.

Capture reads the selected root rectangle into a reusable MIT-SHM 1.2 segment
on local servers that support file descriptor passing. Other servers use core
GetImage. The producer converts each completed image to owned, packed BGRA.
When requested, XFixes supplies the cursor image for
compositing. Each stream owns a paced producer and one replaceable queued frame;
consumer polling honors its timeout, and stopping discards pending frames and
interrupts any outstanding capture reply before joining its producer.
The BGRA frames feed the same encoder and WebRTC pipeline as Wayland. X11 capture
does not require PipeWire, a Portal grant, libei, or Xlib initialization.

XTEST injects keys and mouse buttons. Physical DOM keys map through evdev to the
server's XKB key names, so the remote keyboard layout determines characters.
Pointer positions use the captured monitor's root-relative bounds. Pixel wheel
deltas accumulate into X11 wheel button steps. The existing exclusive-controller
and held-input cleanup rules apply; stale sources reject new input while held
keys and buttons can still be released. A server without the required input
extensions remains viewable. Input and capture connections belong to their
workers, not to a daemon-wide authorization session. Input events and held-state
cleanup each have a two-second transport deadline, so a stalled server cannot
hold the input worker's shutdown indefinitely. Release is best-effort if the
server stops responding or the connection is lost.

Run the daemon inside the user's X11 session with its display credentials.
Desktop streaming requires an existing X server and one of the GStreamer encoders above.

### Android Termux (`scrcpy-server`)

On Linux (such as `linux-arm64` inside Termux `proot-distro`), setting
`DESKFLEET_ANDROID_SCRCPY_SERVER` to an upstream `scrcpy-server` v2.4+/v3.x JAR
routes display/codec discovery, hardware video streaming, touch/key input, and
bidirectional plain-text clipboard synchronization
through `com.genymobile.scrcpy.Server` in UID 2000 instead of Wayland or X11
(`linuxDesktopBackend` stays `null`). Transport defaults to `adb`
(`DESKFLEET_ANDROID_SERIAL` or `ANDROID_SERIAL`), or uses
`DESKFLEET_ANDROID_SHELL` (e.g. `rish -c` or `su -c`) over an abstract Unix
socket; `DESKFLEET_ANDROID_SCRCPY_VERSION` overrides the server version string.

### External TCP screen bridge

On Linux, macOS, and Windows, a TCP screen and input bridge can be enabled via
environment variables (`DESKFLEET_SCREEN_BRIDGE_ADDR`, optional
`DESKFLEET_SCREEN_BRIDGE_TOKEN`, and optional `DESKFLEET_SCREEN_BRIDGE_SCOPE`).
Each bridge self-describes its `scope` over `INFO`:

- `scope: "self"` (default) represents the machine running the daemon (for
  example, a mobile host VM). When active, it serves display/codec discovery,
  Annex-B video streaming, input injection, and plain-text clipboard sync
  instead of local OS capture, bypasses local OS capture/accessibility prompts,
  and reports `audio: false` (`linuxDesktopBackend` stays `null`;
  `DESKFLEET_ANDROID_SCRCPY_SERVER` takes precedence on Linux when both are
  set).
- `scope: "external"` declares that the signal belongs to an external target
  device rather than the daemon host itself (for example, an HDMI + USB HID KVM
  input). It never replaces the host's local `self` desktop.

Each TCP connection authenticates with `AUTH <token>\n` → `OK\n`, then sends
one mode command:

- `INFO\n` → one JSON line `{available, scope?, control, name?, width?,
  height?, fps?, codecs, displays?}` where `codecs` accepts `"h264"`, `"h265"`,
  and `"av1"`. Multi-display hosts supply `displays: [{id, name?, width,
  height, fps}]`; single-display hosts may omit `displays` and supply top-level
  `width`, `height`, `fps`, and optional `name` for `id = 0`.
- `VIDEO <codec> <fps> <bitrate_bps> <max_width> <max_height> [display_id]\n`
  (`display_id` omitted when `0`) → `OK ...\n`, followed by 14-byte big-endian
  frames (`kind: u8`, `flags: u8`, `pts_ns: u64`, `len: u32` ≤ 16 MiB,
  `payload`) where `kind = 0` is keepalive and `kind = 1` is Annex-B video
  (`flags & 1` marks keyframes). The daemon sends `[1]` for keyframe requests
  and `[2, bitrate_bps: u32 BE]` for adaptive bitrate updates.
- `INPUT [display_id]\n` (`display_id` omitted when `0`) → `OK\n`, followed by
  newline-delimited JSON in both directions: daemon-to-host `move` (`x`, `y`
  normalized `[0, 1]`), `btn` (`b`, `p`), `wheel` (`dx`, `dy`), `key` (`c` DOM
  `KeyboardEvent.code`, `p`, `r`), and `clip` (`s`); host-to-daemon `clip`
  (`s`).

### Permission status and stream lifecycle

The authenticated `hello` response includes `fullDiskAccessPermission`,
`screenCapturePermission`, and `accessibilityPermission`.
`desktopPermissionsChanged` events publish the combined snapshot to connected
clients. While the Agent runs, Desktop Settings groups pending, denied, or failed
requests. Granted or unnecessary permissions have no notice; the Agent's running
status stays separate.
Previously denied access must be enabled in macOS System Settings under Privacy
& Security → Screen & System Audio Recording or Accessibility as appropriate;
requests open the relevant settings pane when consent remains denied. Restart
the app or standalone daemon if macOS requires a restart after granting access.
Reconnecting a client reads the existing daemon's status without requesting
again. Tests inject permission checks and requests so ordinary test runs do not
open OS dialogs.

The native desktop stream pool owns capture and encoding on one blocking
worker per matching stream profile, preserving D3D11 thread ownership and retained
GPU surface lifetimes. A profile includes the display, negotiated codec, audio,
frame rate, bitrate limits, and resolution bounds. Each authenticated Machine
registration owns a pool; different backends or Teams never share it. Sessions
in the same registration can reuse a display stream because desktop capture
belongs to the Machine, not to an AgentSession.

Raw frames stay in Rust. Encoded packet buffers are shared across subscribers
over separate bounded video and audio broadcasts, with independent async senders
for each peer. A slow or failed sender cannot block the other viewers. Viewers
whose video falls behind discard stale dependent deltas, request a keyframe, and
resume once it arrives without interrupting audio. Independent Opus audio frames
carry absolute timestamps, so lagging audio skips to the live edge while
preserving RTP timing without triggering video keyframes. Each peer retains its
own WebRTC transport, grant, input authorization, and shutdown. `stopDesktop()`
and `close()` detach that subscriber; the last subscriber releases capture and
encoding. Capture failures reach every attached peer with their original encoder
fallback classification. `startDesktop()` waits for that subscriber's first
nonempty keyframe. The worker polls asynchronous encoder output even when the
desktop has not changed. Dropping a stream also releases its subscription.

Desktop options select a display, frame rate, bitrate ceiling, and optional
hard peak bitrate. The bitrate fields are an upper bound for congestion-driven
adaptation (default ceiling 8 Mbps when omitted), not a fixed open-loop CBR
target for the whole session. Frame rate is capped at the display's refresh rate
when known. Optional `maxWidth` and `maxHeight` bounds must be supplied together.
The native pipeline preserves the display's aspect ratio, rounds down to even
encoder dimensions, and never upscales. Windows resizes BGRA surfaces on the GPU
before encoding and macOS requests smaller ScreenCaptureKit surfaces. Linux
scales VA surfaces on the GPU and downsamples packed BGRA frames on the CPU.
On Windows, the capture worker waits on a
periodic GPU fence for vertical blank on the display it duplicates. For a cloned
desktop, the highest-priority active target supplies both the fence and its
refresh rate. For lower requested rates the worker selects a fraction of that
target's refreshes. For example, a 30 fps request
on a 59.94 Hz output uses every second refresh, yielding 29.97 fps. The worker
collects DXGI updates during the last two refresh intervals before a scheduled
sample. It checks once more at vertical blank, then submits the latest image
with the timestamp of that edge. An idle desktop reuses its last image. The
worker limits each wait to 40 ms so audio, startup deadlines, and shutdown can
progress when scanout stops. A timeout or unavailable fence allows delivery
of fresh DXGI images and requested keyframes at the configured cap. After a
fallback sample, the first vertical blank allowed by that cap starts the next
sampling sequence.
A desktop switch discards the retained image before capture resumes.
The other backends pace acquisition at the selected frame rate.
Keyframe requests coalesce until the next admitted video tick. The
UI does not expose encoding parameter knobs; codec choice remains automatic by
mutual support.

### Congestion-driven bitrate

Each desktop video sender runs one [Rust port of GoogCC](https://docs.rs/goog_cc/0.1.4/goog_cc/)
in packet-feedback mode. Its delay, throughput, loss and probe estimators own
the transport target. The capture worker subscribes to that target and the
pacer consumes the controller's separate pacing rate and probe requests.
Receive-only and DataChannel-only peers do not start a controller. The Rust
port owns a non-Send estimator, so the transport hands off ordered batches
through a bounded channel to a dedicated thread. A full channel skips the
measurement batch so ICE, input and RTP keep flowing. Closing that peer drops
the only producer and ends its worker. On Windows the worker requests a 1 ms
timer period from the first media batch until it exits. A coarse timer tick
can otherwise exceed the 10 ms lateness limit between probe bursts.

The pacer releases RTP before TWCC numbering. The transport then records the
final RTP size and actual departure time. Feedback uses the receiver's own
unwrapped clock for interarrival deltas. The local feedback round trip also
informs NACK deadlines. A later report releases earlier bytes in flight.
Send history retains two seconds of timestamps across 16-bit sequence wraps.
Receiver timing associates each feedback range with a send cycle, including
missing statuses. Ambiguous untimed reports cannot mark a reused number lost.
A gap between feedback datagrams provides no evidence of forward loss.
Same-SSRC repairs count against send budgets. A duplicate may be rejected
before TWCC sees it, so only an acknowledged repair supplies a second delivery
observation.

Standard codecs start at 550 kb/s with a 100 kb/s to 100 Mb/s transport range
and 1.1 times pacing. Using the same start rate for capture and GoogCC leaves
room for the first probe on narrow links. PyroWave starts at 200 Mb/s with a 50–500 Mb/s range
and 2.5 times pacing. The pacer charges actual sends to a time-based budget
with a 40 ms burst window capped at 63,000 bytes. It carries up to 500 ms of
debt. The queue admission rules below handle backpressure. Congestion-window
pushback is disabled because the port's periodic update substitutes the
window size for actual outstanding data and can cut the target while idle.

GoogCC requests one initial probe at three times the starting rate and can
request further clusters after feedback. This avoids consecutive startup
bursts that block subsequent frames while their pacing debt drains. A sender
using less than its transport allocation can qualify for application-limited
region (ALR) probing at two-second intervals and three times the estimate.
The controller decides whether the network state permits probing. Pending
requests retain the five newest clusters in order. Each cluster starts its
own burst schedule on its first departure. The pacer requires enough media
in one sample for a cluster. For clusters up to 20
packets the codec can produce up to 16 extra fragments and the pacer can add
RFC 8285 extension padding to real RTP packets. Larger clusters require
original media bytes. No synthetic media or independent padding stream runs
while the screen is idle.

Each standard-codec subscriber reserves 10% plus 4 kb/s for transport and
control. Active audio also reserves 24 kb/s for packet overhead and 16–128 kb/s
for Opus. Muting removes that subscriber's audio reservation. Shared video
uses the smallest active video allocation, and shared audio uses the smallest
allocation among listeners. Disconnecting removes both allocations. The
encoder clamps video to its configured ceiling, with a 32 kb/s floor where
the ceiling permits it. The
transport floor remains 100 kb/s. The Android scrcpy source still sets its
configured bitrate only at launch. The shared worker coalesces requests for
keyframes at least 300 ms apart and retains a pending request across a pause.
Live video retargeting requires both a 10% change and a 5 kb/s change to limit Linux
VA encoder reconfiguration, which drains references and restarts its GOP.
VideoToolbox, GStreamer and Media Foundation retarget live. Windows NVENC checks
dynamic-bitrate capability and uses `NvEncReconfigureEncoder` without resetting
the session or forcing an IDR. A device that does not support or rejects a live
bitrate update (including a failed capability query) recreates once at the requested rate, rather than
jumping to the ceiling. Driver status is logged before this fallback; encode
and initialization failures remain fatal. Linux NVIDIA properties use
1024-bit kilobits; VA properties use 1000-bit kilobits.

Each video-track write completes when its final RTP packet leaves the pacer,
so the pacer holds at most one original video sample at a time. A large IDR
cannot be truncated by the upstream default 4096-packet limit. Audio RTP
bypasses the video pacing queue and backlog accounting (still flowing through
TWCC and SRTP) so large keyframes never head-of-line block audio. The shared
capture-to-delivery video broadcast stays shallow (eight frames), while audio
uses its own bounded broadcast (16 packets) so audio cannot evict video or stall
behind video pacing. When every subscriber's pacer backlog exceeds
150 ms by age or expected send time, the worker pauses raw video submission while
draining encoder/audio output. One slow subscriber cannot pause capture for a
healthy viewer. Keyframe requests remain pending through that pause, and the next
capture uses current desktop pixels. ScreenCaptureKit callbacks replace a single
raw-frame slot, matching the latest-frame behavior of the Linux capture paths.
A subscriber that overruns the video broadcast discards its pending dependent
frames and resumes at a new keyframe while audio keeps flowing; a subscriber
that overruns the audio broadcast jumps to the live edge using absolute capture
timestamps. Native standard-codec receivers check for loss every 15 ms and
request each missing packet once. The sender also enforces one repair per
released sequence, a keyframe cutoff and a deadline based on feedback age
plus 60 ms (at most 500 ms). Every eight original video bytes earn one byte
of repair credit, initially one MTU and capped at four MTUs. A timely repair
can precede the remaining IDR fragments and borrow at most one packet from
the video pacer. It cannot complete a sample receipt.
RTCP bypasses pacing, and TWCC/send history still record actual release times.
Capture timestamp gaps are preserved in RTP across skipped raw frames.
Sends taking at least 150 ms emit a debug diagnostic with media kind, encoded
byte count and elapsed send time. Structured debug logs record transport
targets, feedback RTT, loss, queue delay, original and retransmitted bytes, rejected
repairs and receiver timing. Viewer progress events distinguish freezes with
incoming video from a silent desktop and record recovery duration. These
diagnostics exclude screen contents, input payloads and clipboard text.

The 150 ms threshold controls admission, not a hard end-to-end latency guarantee:
an already encoded IDR still needs to cross the available network. Framerate
and resolution ladders remain outside this control loop.

## Desktop thumbnails

The Team overview and the Session's Desktops tab enumerate displays with
`capabilities({ preview: true })`, skipping video encoder probes. Each visible
card opens a read-only `preview` stream on the [Machine Mux](architecture.md#remote-webrtc-transport).
All displays on a Machine share the same peer. The client sends a display ID
and acknowledges each binary JPEG with `next`. The daemon sends only the latest
changed frame on the bulk lane, with one frame outstanding per stream.

Within one Machine registration, subscribers to a display share one capture
worker and one in-memory JPEG. Native capture fits the screen within 320 × 180
at up to 1 fps. Windows samples the monitor with Win32 `StretchBlt` so
the interactive viewer can still claim DXGI Desktop Duplication for that
output. An installed Windows desktop service must advertise preview support
before its worker receives a JPEG request. macOS sizes the ScreenCaptureKit
output, and Linux captures BGRA. The Rust `jpeg-encoder`
library encodes at quality 75, retrying at 50 if needed to fit the 64 KiB
message limit. The last subscriber releases capture. There is no audio, input
channel or video encoder session. Encoded-only scrcpy and self screen bridges
and hosts without JPEG support still allow the full viewer to open.

Pausing, hiding the page, scrolling a card out of view or narrowing the
Session's scope ends the relevant subscriptions. Changing Sessions restores
the owning Machine scope. The client releases the idle peer after two seconds
if a preview was the last stream to close. To leave room under the 16-grant
login limit, the registry stops opening new peers for thumbnails when it has
12 Mux peers. Existing peers can still carry additional displays.

A host emergency stop ends the preview without automatic retry. Refresh
requests a new grant. The old peer closes as soon as its remaining streams finish.

### Opening a display

Selecting a display opens the normal viewer with
mouse/keyboard control and supported system audio enabled by default.
Display, system audio, and control settings remain editable while connecting or
streaming. Embedded browser viewers negotiate supported audio and a settings/input channel
when connecting. Audio and control changes use that existing channel without
replacing the peer or interrupting video. Capture startup snapshots the latest
audio and control settings after negotiation; initial audio delivery is set
before capture starts, including when the negotiated audio track starts muted.
Audio off mutes local playback and
stops audio delivery to that peer; the negotiated track and shared capture remain
available for immediate resumption. Disabling control stops the input worker and
releases held input; enabling it creates a worker for the current display after
checking the peer's control grant.
Changing displays automatically closes the previous peer and negotiates a
replacement, waiting for cleanup to release input ownership. An incompatible
display reports a settings error while keeping the current stream; selecting a
compatible display can still switch automatically. That selection error remains
visible until a valid selection or disconnect; replies and codec fallback for
the current stream cannot dismiss it. Disconnecting or
leaving the viewer cancels pending changes. Fullscreen and an intentional control
pause survive display changes; explicitly changing control clears that pause.

## Daemon integration

`startDaemon()` returns `peers: PeerSessions`. The CLI also starts an authenticated
local control socket (Unix-domain socket or Windows named pipe). Its private
`<daemon directory>/daemon.json` discovery record contains the endpoint and a
random per-run token. Standalone daemons default to `~/.deskfleet`, with
`DESKFLEET_DAEMON_DIRECTORY` as an override. Electron uses `<userData>/daemon`
and ignores that override. It can reuse a standalone daemon only when that daemon
is explicitly configured to use the same directory. A live daemon prevents a
second process from replacing its record.
The health endpoint remains read-only and does not expose signaling or capture.

The [local control contract](../../packages/protocol/src/control.ts) handles
authentication, host capability discovery, enrollment and local channels.
[Registration signaling](../../packages/client/src/remote.ts) uses the authenticated
central connection for peer grants, SDP exchange, ICE, capture start and close.
A discovery token alone grants no access to a registration's peers. Daemon
shutdown closes all peers, including pending creation.

## Browser playback

After login and machine enrollment, select the target machine in the Web or
Electron client and open **Remote control → Desktop**. Refresh capabilities if needed,
choose a display, then connect. The viewer selects AV1, then HEVC, then H.264
from the codecs that display and the browser share, and shows the choice as
status text. On macOS, the daemon process
needs Screen Recording permission; supported system audio is enabled by default
and can be switched off or on while connected.
Windows uses NVENC, Media Foundation, or the optional x264 fallback described above.
Linux Wayland and X11 support the negotiated AV1, HEVC, or H.264 video and optional
mouse/keyboard control. Wayland uses the local Portal grant; X11 uses access to
the existing X server.

The Electron main process reads discovery/authentication data and proxies a narrow
preload API. Calls are accepted only from the registered main renderer frame.
The renderer subscribes before negotiation, creates receive-only transceivers,
selects the first codec supported by Chromium and the native encoder, exchanges SDP/ICE,
and starts capture after the peer connects. Candidates received before the answer
are queued. A media track feeds a standard `<video>` via `srcObject`; Chromium
owns decoding, audio playback, scaling, and fullscreen. Raw frames never cross the
preload bridge. This embedded playback path remains available alongside the
native window.

Disconnect, switching away from the Desktop tab, navigation away from the desktop
view, renderer reload/crash, and client exit release the corresponding media
session. Tab switches retain display and stream settings; returning to Desktop
does not reconnect automatically. A browser page, installed PWA, or native app
that resumes from suspension retries a connection or setup timeout
automatically. The native app uses its foreground event when the WebView stays
visible across a process switch. Capture and permission failures keep their
manual Connect action. Hiding the
desktop view or ending its stream also exits its fullscreen stage; an
unsuccessful exit keeps the manual exit
control available when the view is shown. Closing the window to the
tray keeps the renderer and its current stream alive. Failed or timed-out
connections expose an error and can be retried. The renderer retains its sandbox
and denied capture permissions: capture belongs to the daemon.

Selected-machine desktop connections use central authorization and signaling,
including server-provided STUN/TURN configuration. The daemon checks the
`desktop:stream` grant before starting capture. Enabling input also requires
`desktop:control`, checked by both the server and daemon. Desktop grants issued
to authorized Team members currently carry both actions; a stream-only grant
cannot inject input.

## Host privacy screen

The desktop client can cover its local displays while a non-preview remote
desktop viewer is connected. The cover identifies DeskFleet and offers a local
emergency shortcut (`⌘⌥⇧Esc` on macOS, `Ctrl+Alt+Shift+Esc` elsewhere). Pressing
it calls the local daemon's `desktopDisconnect` control method to close every
remote desktop peer, then locks the local OS session through the native
`lockScreen` binding (`SACLockScreenImmediate` on macOS, `LockWorkStation` on
Windows, and `loginctl lock-session` with an `xdg-screensaver lock` fallback on
Linux). The shortcut is registered only while covers are visible, and covers
hide while Electron reports the OS screen locked; normal cover behavior resumes
after unlock if a remote desktop session is still active. See the
[desktop privacy screen guide](../../apps/desktop/README.md#privacy-screen) for
the preference and window behavior.

The cover windows are excluded from capture so the remote viewer still receives
the desktop: Windows applies Chromium's `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` through
`setContentProtection`, while macOS capture filters out on-screen
`SCWindow`s titled `DeskFleet Privacy Screen` when building the
`SCContentFilter`. The daemon counts only started desktop peers whose start
options omit `preview`, so thumbnail previews never activate the cover. The
count is delivered with the local control handshake and through
`desktopViewersChanged` events; closing a peer, stopping capture on a terminal
stream error, or revoking it decrements the count.

## Native desktop window

The Linux, Windows, and macOS Electron clients and native Android/iOS clients
use the native viewer by default when connecting to a desktop, including from
a display preview. The host's native viewer capability selects this path without
a rollout gate or a separate launch button. Clicking a preview opens its scoped
native viewer directly, leaving the current machine and Session view in place;
it does not navigate through the embedded desktop page. Preview cards display
native startup progress and retryable launch errors independently of preview
stream errors. Browser and PWA clients keep the embedded viewer. Team
authorization applies to both paths.
Electron opens `deskfleet-native-ui viewer`, a Rust executable whose thin entry
point calls the reusable `deskfleet-desktop-viewer` library. The desktop UI uses
a GPUI Fast window with shared NSH floating controls authored declaratively in
`crates/desktop-viewer/ui/*.tsx` and compiled at build time by `nsh-bundler`.
The viewer owns its window, receive-only WebRTC peer, decoder, and GPU
presentation. The native receive path supports AV1 Main, HEVC Main,
H.264 constrained baseline, PyroWave, optional mouse/keyboard control, and a receive-only Opus track
when the host advertises system audio.
Electron's embedded launch page omits its floating controls. Display, codec, audio
and control settings belong to the native window.
Android/iOS expose display and control selection in their native floating
controls as well as their explicit launch page. The native viewer decodes Opus and plays it through the default
local output using cpal. An unavailable audio output leaves video and control usable.

The toolbar follows the embedded desktop viewer's layout, color tokens, and
English, Chinese, and Japanese translations. Electron supplies the selected
locale and theme when opening the window. The title combines the machine name,
localized remote desktop label, and DeskFleet name. The compiled viewer embeds
the DeskFleet icon for X11 windows, Windows title bars/task switching, and the
macOS Dock; Wayland uses the installed DeskFleet desktop entry through its app ID.
The toolbar holds only a drag grip, three dropdown triggers, and (on desktop)
full screen; everything else lives in the dropdowns, and at most one is open:

- **Control** owns input. Its trigger shows the input mode (active, paused, or
  view only). The panel pauses or resumes sending input, offers **Allow control**
  in a view-only session, and groups pointer options, keyboards, one-press
  shortcut chips for the remote platform, Ctrl+Alt+Del, and clipboard sharing.
  On phones and tablets it also selects Direct or Trackpad touch, drag lock, and
  pinch zoom.
- **Config** offers display and video codec selection, remote-control
  permission, full screen, reconnect and disconnect. Every new window starts
  in **Auto**. The menu also offers the codecs that the display can encode and
  the viewer can decode, including PyroWave when both endpoints support it.
  Picking one renegotiates the stream in the same window and retains that
  choice across reconnects. Auto never switches to PyroWave; only an explicit
  menu selection does. If the codec fails, the window shows the error and lets
  the user select another codec or return to Auto.
- **Monitor** owns stream health. Its trigger shows a quality dot and frame rate;
  the panel shows received bitrate with a 30-second history, frame rate, packet
  loss, jitter, resolution, codec, lost packets, skipped frames, and keyframe
  requests. Frame rate counts new images submitted by the viewer each second,
  excluding redraws. Skipped frames include both coalesced decoder output and
  evicted candidates for the current peer. The debug sample separates these
  counts and reports decoded and submitted FPS, the longest completed submission
  interval in the sample, and time since the last submission. A long interval
  can also mean the source was idle. Quality is *Poor* at ≥5% loss or ≥60 ms jitter, *Fair* at
  ≥1% or ≥25 ms, and *Good* otherwise. Live statistics and zoom re-render only
  the values that show them, so an open display menu survives each sample.

A shortcut chip sends its whole chord at once: it releases held input, presses
each code in order, and releases them in reverse. Display changes replace the receiving peer
while keeping the window open; an incompatible display leaves the current
stream running and shows a settings error. Control-setting changes configure
the current peer, while pause only gates local input.
The Ctrl+Alt+Del action appears when the target Windows machine advertises
secure-attention support. A view-only session keeps input disabled until control
is enabled through an acknowledged, authorized settings change. The Config panel
can mute audio in a view-only or control session: matching the embedded browser
viewer, muting both silences local playback immediately and sends a live
`configure` update (and initial `start` audio state on reconnect or display
change) so the host suppresses audio RTP delivery on that peer without
renegotiating SDP or interrupting input. Mute belongs to the window
and persists across reconnects and display changes. Toolbar interactions are
handled locally before remote input; entering the controls, pausing control,
losing window focus, or closing the
window releases remote keys and mouse buttons. Video coordinates exclude
letterboxing and use the window's logical coordinate space. NSH exchanges only
control state and actions with the host through the `deskfleet/viewer` native
module (`ViewerBridge` and `ViewerIcon`): decoded frames stay in Rust and never
cross the NSH engine as UI props or JavaScript data. The viewer enables only
NSH's `js-core` TSX runtime, without WebView or built-in video runtimes.
On Linux compositors requiring client-side decorations, the host provides a
local title bar and resize borders; these regions are excluded from remote
video input. On every platform, points outside the GPUI client content remain
local: native title bars and resize borders are never forwarded as remote input
or consumed by the viewer, so the platform keeps handling dragging, resizing,
and window controls.

Per-window Wayland, X11, macOS, and Windows hooks capture native physical key
codes before layout or IME translation. These map to the existing physical
`KeyboardEvent.code` contract, preserving supported key locations, modifier
sides, and keypad distinctions. Disabling remote input clears pending presses;
resuming restores held modifiers without replaying keys typed into local UI.
The hooks require runtime acceptance on each platform, including non-US layouts
and focus transitions. GPUI's layout-derived key events are used for local UI
navigation, not remote key mapping.

The floating toolbar uses its content's intrinsic width, capped to the viewport,
independently of its docked or dragged position. Positioning an auto-width
toolbar with the previous measurement's left inset limited its next layout to
that width, making newly available controls unfold across many frames. The
toolbar now reaches its full width immediately while retaining layout coordinates
for tooltip anchors.

The workspace Rust nshm `deskfleet-viewer-controls` owns toolbar actions and
the policy for executing them. The GPUI window calls its typed Rust API. Android
and iOS run the same policy through JNI and C on the UI thread, using the current
window snapshot when the queued action is delivered. Hosts execute the resulting
effects in order. For example, selecting a display releases held input before
requesting the switch. A keyboard shortcut consumes the selected modifiers and
sends one ordered chord. The optional NSH module entry exposes
`ViewerControls.effects(stateJson, actionJson)` to NSH consumers. DeskFleet links
the crate through Cargo in each of its existing host builds.

The declarative TSX control tree under `crates/desktop-viewer/ui/` is bundled at
build time by `nsh-bundler` and shared across desktop (GPUI), Android, iOS, and
HarmonyOS. `nsh_tsx` provides the thin `deskfleet/viewer` native UI set
(`ViewerBridge` and `ViewerIcon`); `nsh_toolbar`, `nsh_android`, `ios_controls`,
and `nsh_ohos` mount the bundle on each platform's NSH backend. Pure UI state and
layout—including `<Popover>` panel anchoring and dismissal, toolbar collapse and
dragging, Hacker Keyboard visibility, and safe-area/IME inset avoidance—live
entirely in TSX, while hosts retain ownership of video surfaces, system IME
editors, and `deskfleet-viewer-controls` session/input effects. NSH does not own
the video pipeline or the receiving peer.

Electron's main process owns Team authorization, capability discovery, peer
grants, signaling, and remote capture startup. It exchanges only control,
SDP/ICE, and status messages with the child through private stdin/stdout pipes.
One Tokio task writes these messages in order. Its queue holds 128 messages.
A blocked write or flush times out after two seconds and ends the viewer.
The UI and peer tasks never wait for space in the output queue.
The viewer never receives the account credential and pixels never pass through
JavaScript. It uses the grant's STUN/TURN configuration and the existing
`desktop:stream`/`desktop:control` authorization and input DataChannel contracts.
Grant expiry or revocation, account changes, viewer closure, and application
exit close the corresponding peer and capture stream. Disconnect and recoverable
session errors leave the native window open with connection controls. A `stop`
command and `stopped` acknowledgement separate peer teardown from process
closure; replacement waits for both the old native peer and its remote grant
to be released. Navigating away from the
Desktop tab leaves the separate native window running. Closing a native viewer
does not stop the hosted daemon or another session.

Remote release waits for input, capture, and transport cleanup. A previously
reported media failure does not make a completed capture teardown fail again;
startup still returns its original media failure and codec classification.
Actual teardown failures for an established stream still reject `peer.close`.
Revocation and reconciliation cleanup errors are logged without disconnecting
the daemon's authenticated control channel, so other requests and cleanup
receipts can still complete.

Early ICE events enter a bounded server worker queue instead of consuming the
daemon control socket's reader. A thumbnail burst can wait for its SDP answer
without interrupting heartbeats or unrelated RPC. If signaling work exceeds the
queue budget, rejection is scoped to the affected peer; it does not take the
Machine offline and trigger every overview thumbnail to negotiate again. See
[control-plane congestion](architecture.md#multiple-api-instances) for queue,
revocation reconciliation, and node-lease behavior.

Once ICE is connected, a failed outgoing trickle-candidate request is logged
without closing the established viewer; remaining candidates still get sent.
Before connection, the same failure ends startup and releases the grant.
Revocation, expiry, account changes, and transport failures retain their normal
cleanup behavior.

Before making an offer, the viewer reports its installed platform decoders.
Electron intersects these with the selected display's encoder capabilities,
preferring AV1, HEVC, then H.264. The selected codec and display dimensions cross
the control pipe explicitly and the same codec is used in the daemon offer.
Startup also waits for the first successfully decoded frame. Only an encoder
or decoder startup failure tries the next common codec, using a new peer and
grant inside the same native process after the previous peers have closed.
When the host reports a terminal WebRTC state, the native viewer shows the
reported state (`failed` or `closed`) and the stage the viewer had reached.
Authorization, signaling, input, and transport failures do not trigger codec
fallback. Unavailable codec extensions or hardware never imply support.
Encoder startup may close the peer before the capture-start RPC returns its
classified failure. While the RPC is pending, the viewer defers a peer closure,
an expired disconnect grace period, or a resulting native transport error. The
server's `peer_closed` cleanup for a reported terminal state follows the same
rule. A successful RPC surfaces the deferred failure. Access revocation, expiry,
and explicit window closure remain immediate, and the startup deadline bounds
the wait.
The native window emits `closeRequested` before shutting down its transport.
Electron treats this user action as immediate cancellation even after a deferred
transport failure; the final process `closed` notification remains separate.

Capture startup waits for both the native peer's connection and its explicit
acknowledgement that the SDP answer was applied. After the signaling answer,
native and browser viewers upload up to six local candidates concurrently.
Queued IPv4 UDP host candidates go first, followed by other host candidates,
reflexive candidates, and relays. An end-of-candidates marker waits for preceding
uploads. Remote candidates remain ordered behind the answer on the native
viewer pipe. The viewer sends control input after the remote `deskfleet-input`
channel returns `ready`. An error or channel closure ends the session. Opening a
control window waits for capture startup, the first decoded frame, and input
readiness. Input has a 10-second deadline after capture starts. An input
acknowledgement clears that deadline even if the first decoded frame is still
pending. The media startup deadline continues until the viewer is ready.
View-only windows do not create or wait for an input channel. Either peer can
recover from a transient `disconnected` state within the shared 30-second grace
period and keep the same capture. Sustained loss releases the peer and grant and
leaves the native window available to reconnect.

The window-to-session input queue holds at most 256 events and coalesces only
adjacent pointer moves or clipboard updates, preserving key/button/wheel ordering. On overflow, it
discards pending input and the overflowing action, then queues `ReleaseAll`
without closing the video. Focus-loss release also clears pending presses.
Reliable actions already being sent precede the reset; fresh actions follow it.
The transport keeps the latest unsent pointer position and coalesces clipboard
updates until a paste references them. Release discards unreferenced updates
while preserving transfers needed by earlier pastes. Actual transport send
failures still close the peer.

The receive task and blocking decode worker run independently of the window.
`deskfleet-gstreamer-media::RtpVideoDecoder` loads GStreamer on demand and feeds full
RTP packets through `rtpjitterbuffer`, the matching H.264/HEVC/AV1 depayloader
and parser, and a hardware decoder. AV1 requires the `rsrtp` plugin's
`rtpav1depay`; parsed output is constrained to complete temporal units.
H.264 and HEVC constrain depayloader output to complete access units before the
parser so loss recovery retains in-band SPS/PPS or VPS/SPS/PPS with the keyframe.
AV1 retains OBU-aligned depayloader output until `av1parse` assembles temporal
units; its depayloader preserves the sequence header at the RTP new-sequence bit.
The jitter buffer starts at 150 ms and updates while playing. The appsrc
accepts at most 256 queued
packets and 1 MiB, returning backpressure to its caller instead of silently
discarding compressed input. The depayloader waits for a keyframe after loss and
its upstream refresh events become WebRTC PLI requests. The decoded appsink has
one FIFO position and `sync=false`; it does not wait for a PTS playback clock.
VA-API and NVDEC factories are tried when installed. Hardware setup or stream
errors remain visible rather than silently selecting a software decoder.

On Windows, the viewer uses synchronous system Media Foundation decoders with a
D3D11 device manager and low-latency mode. HEVC and AV1 are discovered through
`MFTEnumEx` and require their installed Windows codec extensions.
HEVC samples carry explicit NAL length metadata so an idle final picture does
not wait for a following sample. `rtp_video.rs` owns a reorder window bounded
to 2,048 packets and 4 MiB and Annex B access-unit assembly for single NAL,
STAP-A, and FU-A packets. Duplicate/late packets are ignored; loss or malformed
fragmentation discards the incomplete picture, requests PLI, and waits for an
IDR with cached SPS/PPS. Complete pictures are bounded to 8 MiB. A full reorder
window or pending compressed access unit backpressures the receive worker.
HEVC supports single NAL, aggregation, and fragmentation units without DONL;
recovery waits for an IRAP with cached VPS/SPS/PPS. AV1 reassembles sized OBUs
using the transport's AV1 depacketizer, rejects orphaned fragments, and waits
for a new coded sequence after loss. Fragmented OBUs share the picture bound.
The assembler combines consecutive single-element middle fragments from the
sender before depacketization. Native standard-codec viewers use the ICE
round trip plus four times measured jitter and 20 ms, clamped to 20–500 ms.
The wait grows immediately and falls by at most 10 ms per second. Each hole
is timed from its earliest queued evidence, so a burst of independent losses
does not accumulate a separate full wait per gap.

On Windows, Apple platforms, Android and HarmonyOS, an independent picture
can end that wait early. The RTP assembler requires a preceding marker with a
different timestamp, contiguous packets through the new marker and successful
depacketization in isolation. H.264 IDRs and HEVC IRAPs must include their own
parameter sets. AV1 requires a sequence header and a shown key frame in a
complete frame OBU. Ambiguous starts, missing fragments and dependent pictures
retain the repair window. On a verified restart, only packets before that
boundary are retired. Linux desktop uses GStreamer's jitter buffer instead.

The viewer gives the initial keyframe at least 700 ms from the
first packet. It suppresses requests superseded by decoding progress and
backs off repeated PLIs from a minimum 250 ms to at most two seconds.
Media Foundation output is polled while idle, without EOS flushing or a PTS
playback scheduler. Output type changes renegotiate NV12. The viewer uploads
system-memory NV12, NV21 and I420 planes to the active wgpu device on Windows,
Android and HarmonyOS as supported by the decoder. The final video draw uses
the negotiated BT.601 or BT.709 matrix, nominal range and chroma order. Odd
crops, incompatible layouts and missing GPU targets use the same coefficients
in the packed CPU fallback. Hardware mode on Windows requires DXGI
output surfaces and fails visibly if acceleration cannot start. The explicit
`DESKFLEET_VIEWER_DECODER=software` diagnostic uses the same system decoder
without a D3D11 manager. Windows requires the Media Foundation components
(including the Media Feature Pack on Windows N editions), not GStreamer.

On macOS and iOS, VideoToolbox decodes the same bounded RTP assembly into BGRA
pixel buffers, copied row by row without swapping channels. Linux GStreamer
negotiates BGRA directly for GPUI. The default Apple decoder requires
hardware acceleration; `DESKFLEET_VIEWER_DECODER=software` explicitly disables
hardware decoding for diagnostics. No additional media runtime is installed.
Capability discovery uses `VTIsHardwareDecodeSupported`. HEVC format descriptions
use VPS/SPS/PPS; AV1's dimensions and `av1C` record are parsed from the sequence
header, accepting the negotiated 8-bit Main-profile 4:2:0 stream.
The decode worker submits each access unit synchronously, with asynchronous and
temporal processing disabled, so output does not wait for a later picture or
EOS. Parameter-set changes recreate the decompression session. Session
invalidation precedes releasing callback state.
The synchronous callback lifetime follows Apple's
[VideoToolbox decoding contract](https://developer.apple.com/documentation/videotoolbox/vtdecompressionsessiondecodeframe%28_%3Asamplebuffer%3Aflags%3Aframerefcon%3Ainfoflagsout%3A%29).

PyroWave decodes into three GPU-resident R8 textures. The renderer samples
the native luma and chroma planes and performs full-range BT.709 conversion
in the final video draw. The viewer's bounded frame queue owns the imported
textures through submission. Linux GPUI renders into a dynamic texture on its
own device. macOS presents through a Metal layer and Windows through a
DirectComposition visual backed by shared DX12 resources. GPUI draws the
controls above the video. The mobile renderer samples the planes directly
into the surface.
Texture sharing requires compatible devices and drivers. If import fails,
the decode worker switches to packed BGRA on desktop and iOS or RGBA on Android and HarmonyOS for
that presentation device. Replacing the device allows a fresh import attempt.
If desktop GPU presentation fails during setup, update, or paint, the viewer
continues with packed frames and retries setup on the first render at least
one second later. A successful retry lets the decoder resume shared textures
at the next frame boundary.

### Decoded-frame queue and presentation

The application retains at most two decoded, uncommitted candidates. A newly
decoded picture evicts the oldest candidate only when both positions are full.
The window takes the oldest retained candidate when it can submit a new image.
Later arrivals cannot replace an image already selected for that submission.
An empty queue leaves the existing image on screen; startup never waits to fill
the queue. There is no PTS playback scheduler, predictive vsync timer, or
three-frame prefill.

After a repair, the same native assembler can release several dependent
pictures between refreshes. The platform decoders still decode each reference.
When a candidate is waiting for the renderer and another contiguous picture is
already buffered through its marker, they can omit the intermediate pixel copy
and conversion. An empty queue or a missing successor keeps the output,
including the last picture before an idle period. This follows renderer
consumption without sleeping in the receive path or delaying fresh arrivals.

The NSH/GPUI viewer selects at most one candidate for a GPUI render, and requests
another frame while candidates remain. GPUI schedules video and control
updates. Its `presentationMode` is `gpui`. `submittedFrames` counts frames
submitted for presentation and `gpuSubmittedFrames` counts the subset sampled
from shared YUV textures. `presentedCommits` is absent/null. This mode does
not expose compositor presentation feedback or an explicit
one-outstanding-Wayland-commit gate. The retained two-candidate bound
does not establish the depth of GPUI's or the compositor's presentation queues.
Latency, frame pacing, and resource use still require measurements
on each supported desktop platform.

On iOS, `Info.plist` enables `CADisableMinimumFrameDurationOnPhone`, the Metal
surface keeps `CAMetalLayer`'s 3-drawable pool, and `RemoteDesktopViewController`
runs a main-run-loop `CADisplayLink` with a 60–120 Hz `CAFrameRateRange` while
a visible foreground session is connecting, starting, or connected, pausing it
when idle or backgrounded and invalidating it when closed.

Status includes coalesced outputs in `decodedFrames`, reports them separately
as `coalescedFrames`, and counts only queue evictions in `droppedFrames`.
The ready-to-submit measurement starts after decoding and excludes transport,
decoder delay, and scanout. These measurements do not establish end-to-end
latency by themselves.

### Build and validation

`mise run desktop:dev` builds the native UI host alongside the native addon.
Linux, Windows, and macOS packaging stage the release `deskfleet-native-ui` executable outside ASAR
(`native/deskfleet-native-ui.exe` on Windows). On macOS it lives at
`Contents/Resources/native/deskfleet-native-ui` and is included in application
signing. The Linux client also
needs the GStreamer app, RTP, matching codec parser, video conversion, and hardware decoder
plugins on the receiving machine.
Linux builds of the NSH/GPUI backend additionally need the development libraries
for Fontconfig, FreeType, XKB/XKB-X11, XCB, and Wayland. Runtime GPU rendering
requires a working graphics driver and the corresponding platform libraries.
NSH's core and platform backends are pinned to 0.6.1, with GPUI Fast 0.1.17 on
desktop. The Android build stages the pinned crate's Java runtime sources and
packages NSH and DeskFleet's JNI entry points together in `libnsh.so`. The iOS
build links NSH into the viewer static library. Swift calls its C interface to
mount the viewer and forward UIKit lifecycle events.

On Windows, the viewer executable uses the GUI subsystem and its launcher does
not set `windowsHide`: that flag also hides GPUI's window, even while the peer
connects and decodes video. The launcher sets `GPUI_VIEW_RETENTION=0` only in the
Windows viewer child's environment. GPUI Fast 0.1.9's retained accessibility
replay loses NSH's synthetic subtree hierarchy and can panic with duplicate
children after a UI Automation client activates accessibility. This workaround
keeps accessibility enabled while rebuilding views instead of replaying that
cache; remove it after validating a dependency fix with nested NSH controls and
an attached UI Automation client. The smoke test uses the same launch function
as Electron so these process options are covered by runtime checks.

```sh
mise run native-ui:build
mise run desktop:smoke-native-viewer
DESKFLEET_SMOKE_CODEC=h265 mise run desktop:smoke-native-viewer
DESKFLEET_SMOKE_CODEC=av1 mise run desktop:smoke-native-viewer
DESKFLEET_SMOKE_CODEC=pyrowave mise run desktop:smoke-native-viewer
DESKFLEET_SMOKE_CODEC=pyrowave DESKFLEET_SMOKE_FPS=60 DESKFLEET_SMOKE_REQUIRE_GPU_FRAMES=1 mise run desktop:smoke-native-viewer
DESKFLEET_SMOKE_HARDWARE=1 DESKFLEET_SMOKE_FPS=60 mise run desktop:smoke-native-viewer
mise exec -- cargo test -p pyrowave --release --locked --lib -- --ignored --test-threads=1
mise exec -- cargo test -p deskfleet-desktop-viewer --locked samples_decoded_gpu_planes_in_the_window_shader -- --ignored
mise exec -- cargo test -p deskfleet-gstreamer-media --locked decoder::tests -- --ignored --nocapture
```

The smoke command opens a real native window and negotiates fixture video
with another Rust peer. It checks answer application, the real ordered input
channel's readiness handshake, decode, and image submission, without desktop
capture or OS input injection. The PyroWave fixture uses the GPU to encode a
1080p BGRA test image once in 4:4:4 and sends it over WebRTC at 30 fps for a
12-second observation by default. `DESKFLEET_SMOKE_FPS` sets the source rate.
The smoke reports decoded and submitted fps during that window and
fails if the viewer requests a downgrade. Set `DESKFLEET_SMOKE_MIN_SUBMITTED_FPS`
to check a known test machine's playback rate across builds. Set
`DESKFLEET_SMOKE_REQUIRE_GPU_FRAMES=1` to require shared textures on every
window submission during the observation.
Set `DESKFLEET_SMOKE_SOURCE` and `DESKFLEET_SMOKE_VIEWER` to compare the
fixture sender and viewer built under a particular Cargo profile.
On a machine with multiple interfaces, set `DESKFLEET_SMOKE_ICE_ADDRESS` to a
physical LAN interface's IP to exchange ICE candidates for that address.
Set `DESKFLEET_SMOKE_FORCE_CODEC=1` alongside `DESKFLEET_SMOKE_CODEC=pyrowave`
to exercise a manual selection on a link that Auto would reject.
On Linux, `DESKFLEET_VIEWER_DECODER=software` explicitly selects
GStreamer's `avdec_h264` for diagnostics; this requires the libav plugin and is
never an automatic fallback. Runtime decoder tests separately exercise hardware
encoding/decoding, delivery of an initial IDR and a final dependent P picture
without another picture or EOS, and packet-loss recovery through PLI.

On a Linux Intel Arc A770, the 1080p 4:4:4 fixture at 60 fps submitted
59.94 fps in a development build and 59.97 fps in a release build over
30-second windows. Both sampled shared YUV planes throughout. The development
build evicted two presentation candidates and the release build evicted one.
In a transport-only development run,
batching ready RTP events reduced the median time to send one 416 KB frame
from about 21 ms to 8.5–10.4 ms. The fixture repeats an encoded frame and
measures window submission. Live capture and physical display scanout take
place outside that measurement.

Historical Linux Wayland validation of the initial NSH/GPUI toolbar passed all
28 viewer Rust tests and Clippy. A 120-second H.264 fixture run with the explicit software
decoder passed input readiness, image submission, and clean shutdown while
retaining at most two candidates. This validates the GPUI submission path, not
compositor display completion or comparative end-to-end latency.

Interactive fixture checks covered toolbar dragging, including an 80 ms drag,
pausing control, entering and leaving full screen, double-clicking the title
bar to maximize, and disconnecting cleanly. A separate startup check verified
title-bar dragging, resizing from 960×640 to 800×480 with the toolbar remaining
inside the window, and user closure before a `start` command. The receiving peer
observed a video
center click at normalized `(0.5, 0.5)` and Ctrl+A. Toolbar gestures produced
only `releaseAll` resets; video clicks and KeyB while control was paused were
not forwarded. `DESKFLEET_SMOKE_REPORT_INPUT=1` makes the fixture peer emit
`{"kind":"input","event":...}` diagnostics for these checks without injecting
input into the operating system. These checks predate the full toolbar,
persistent peer replacement, and physical-key hooks; they do not establish
runtime acceptance of those changes.

The replacement-window follow-up passed 27 viewer tests, 20 input tests, and
strict Clippy on Linux. Focused native session/IPC tests and Electron type
checking also passed. A live Wayland H.264 fixture exercised display selection,
stop/start across three peers in one window, disconnect/reconnect, live control
configuration without a peer restart, and clean process shutdown. Physical
Ctrl+A reached the fixture as `ControlLeft`/`KeyA`; pause suppressed KeyB and
resume restored KeyC. The full floating toolbar and display selector were
visually inspected; an 80 ms drag and keyboard nudging retained its bounded
position. The final build also preserved the settings panel across control
changes and rendered Chinese translations, light colors, settings errors, and
full-screen controls. These checks used explicit software decoding and
synthetic pixels, and do not
establish macOS/Windows runtime acceptance or latency parity.

The recorded Windows and macOS results below are historical results from the
removed winit/wgpu presenter; they do not validate the NSH/GPUI UI. Its acceptance
on those platforms also requires toolbar dragging, window resizing, full-screen
transitions, local input interception, focus-loss release, and user closure
during startup. Focus-loss release is unit-tested but has not yet been checked
with a held key during a real desktop session.

Windows validation on the implementation host passed the fixture WebRTC →
D3D11 decode → wgpu submission smoke with clean shutdown and at most two
decoded candidates. The opt-in runtime test below also verifies red RGBA output
and delivery of a single idle IDR without another input picture or EOS. The
same test and window smoke pass with the explicit software diagnostic. Actual
Windows display completion, final dependent-P delivery while idle, real remote
desktop/input acceptance, and packaged installation remain unverified.

```sh
mise exec -- cargo test -p deskfleet-desktop-viewer --lib --locked windows_decoder::tests -- --include-ignored
```

The decoder setup follows Microsoft's [H.264 decoder contract](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-decoder)
and [low-latency property type requirement](https://learn.microsoft.com/en-us/windows/win32/medfound/codecapi-avlowlatencymode).

macOS runtime tests exercise an idle fixture IDR, a synthetic VideoToolbox
IDR/dependent-P sequence, RTP timestamp wrap, and a resolution change. Each
picture must arrive before the next input picture or EOS; decoded pixels are
checked for red RGBA output. These tests use synthetic pixels and require no
Screen Recording or Accessibility permission.

```sh
mise exec -- cargo test -p deskfleet-desktop-viewer --lib --locked macos_decoder::tests -- --include-ignored
DESKFLEET_VIEWER_DECODER=software mise exec -- cargo test -p deskfleet-desktop-viewer --lib --locked macos_decoder::tests -- --include-ignored
mise run desktop:smoke-native-viewer
```

`DESKFLEET_SMOKE_VIEWER` can select the executable inside a packaged app instead
of `target/debug/deskfleet-native-ui`, allowing the same WebRTC/decode/window/cleanup
smoke to validate the packaged binary.

On the macOS ARM64 implementation host, all 14 viewer tests passed, including
both opt-in hardware runtime tests. Both runtime tests also passed with the
explicit software decoder. The fixture WebRTC → VideoToolbox → Metal window
smoke passed in both modes with clean shutdown and at most two candidates.
Release staging and a local unpacked `.app` build also passed; the executable at
`Contents/Resources/native/deskfleet-viewer` passed the same hardware smoke.
That local build reused the existing native addon and disabled Developer ID
signing and notarization. Formal signed installation and real remote input
acceptance remain unverified.
That removed presenter reported `fifo-hint`; these runs did not measure actual
display completion or comparative end-to-end latency.

`DESKFLEET_SMOKE_HARDWARE=1` selects generated 320×240 pixels encoded by the host's
video encoder, including the optional x264 fallback on Linux. In that mode,
`DESKFLEET_SMOKE_FPS` accepts a finite rate from 1 through 240, defaulting to 10.
Capture deadlines follow an elapsed monotonic clock so encoder
work does not add to every frame interval; missed slots are skipped after a
stall. The pre-encoded 64×64 fixture keeps its fixed 10 fps rate.

GStreamer 1.26's VA H.264 decoder retains the final picture of the existing
all-IDR `red-64x64.h264` fixture, whose SPS specifies a one-picture DPB, until
another picture arrives. The fixture diagnostic reports this delay without
flushing it away with EOS. The tested production VA encoder instead supplies a
four-picture DPB with zero reorder frames; both its first IDR and final P picture
are delivered while the source is idle. The software diagnostic decoder also
delivers the single fixture picture immediately. This decoder behavior is
separate from the decoded-frame queue and GPUI presentation.

## Mouse and keyboard control

**Mouse and keyboard control** is enabled by default for the selected display.
Click the video to focus keyboard input; the surrounding application keeps its
normal keyboard behavior when the video is not focused. The toolbar can
pause/resume input without stopping the video. In both the embedded browser
viewer and the native window, changing control while connected updates the
current peer; disabling it releases held input.
The daemon acknowledges each settings request on the ordered input channel and
checks stream and control authorization separately. A rejected settings change
reports an error without closing the video connection. Native settings requests
are serialized on the same channel, and input stays gated by the acknowledged
remote control state.

#### Desktop input compatibility

Viewer and daemon agree on one input profile per desktop peer. The viewer
adds a session-level `a=deskfleet-input:protobuf-v1 json-split json-single`
attribute to the SDP offer. The daemon answers with the preferred mutual
profile. An explicit `none` permits viewing and audio settings but blocks
control, including later attempts to enable it. A profile grants no permissions.
The daemon still checks the stream and control grants before injection.

| Profile | Viewer events | Host clipboard | Focus and reset notifications |
| --- | --- | --- | --- |
| `protobuf-v1` | Binary Protobuf on three channels | `deskfleet-clipboard` | Enabled |
| `json-split` (0.34) | JSON with epochs on three channels | `deskfleet-clipboard` | Enabled |
| `json-single` (0.33) | Bare JSON on ordered `deskfleet-input` | `deskfleet-input` | Suppressed |

Settings and host replies are JSON in every profile. Both released daemons
return the same `ready` message and omit the SDP attribute. Only in that case
does a viewer consult the selected machine's `systemStatus.daemonVersion`.
Unknown versions cannot enable control. A missing offer attribute identifies
a pre-negotiation viewer. The daemon waits for a split channel or the first
input event to pin reply routing. Until then it defers clipboard and focus
polling. A pre-enable release from an authorized old viewer advances the
ordered fence without injecting anything. A reconnect keeps the selection.
Never replay an action to discover support or change profiles after errors.

Keep both JSON profiles until explicit removal in a designated release.
The schema lives in [input.proto](../../proto/deskfleet/desktop/v1/input.proto).
Run `mise run protocol:input:generate` after schema changes and
`mise run check:desktop-input` in a full checkout. New channels, sequencing
rules or required event variants need mutual support before use, even when
Buf accepts the field changes.

Both split profiles use reliable, ordered `deskfleet-input` for
buttons, keys, wheel, release and settings; unordered `deskfleet-pointer` with no
retransmission for pointer movement; and reliable, ordered `deskfleet-clipboard`
for clipboard transfers. The native SCTP send counter includes unacknowledged
data. Waiting for it to reach zero between moves can stall a drag until the
delayed acknowledgement arrives. Native viewers therefore allow about eight
typical positions in flight (208 bytes of Protobuf or 768 bytes of JSON), try
at most once every 8 ms and keep only the newest unsent position. Clipboard
updates still wait for an empty clipboard buffer. Browser viewers wait for
the corresponding browser buffer to drain before sending either update.
Reliable input has a separate 64 KiB buffered-send budget and fails the peer
on overflow. The channels share the SCTP association and network bandwidth.

Every reliable action advances an input epoch. Movement carries that epoch and
a monotonically increasing sequence; the host retains at most one future position,
rejects old epochs or reordered movement, and applies it only after its matching
reliable action. Buttons carry their target position, and wheel actions snapshot
the latest pointer position, so dropped movement cannot retarget those actions.
The host bounds its ordered work queue to 256 entries. Clipboard writes run
one at a time. While a write is in progress the host keeps the newest eligible
update and at most one update per future epoch within the same 256-action limit.
A future update becomes eligible only after its preceding action finishes,
so another copy cannot replace text during an earlier paste. Native viewers
flush pending updates on a persistent 16 ms interval. Browser viewers use
channel-open and buffered-amount notifications.

`pointerMove` and `pointerButton` use normalized display coordinates
in [0, 1]; the viewer removes the video's letterboxing before mapping pointer
positions. Buttons follow DOM numbering (left, middle, right, back, forward).
`wheel` carries CSS pixel deltas (positive right/down), and `key` carries physical
`KeyboardEvent.code`, pressed state, and repeat. The remote keyboard layout
determines characters. Physical keys that the target cannot map are ignored without
releasing held input or disconnecting the stream. Rejected input operations,
including unsupported actions, native validation errors, and OS injection failures,
return an `inputError` reply. Both viewers display the error without stopping
video or closing the controller; later events use the same ordered channel.
The native controller attempts held-input cleanup after failed injection, and
the Windows helper continues serving subsequent input requests. Invalid channel
framing, expired or revoked grants, and WebRTC transport failures still close the peer.
`clipboard` carries plain-text UTF-8 payloads
from 1 through 32,768 bytes (`MAX_CLIPBOARD_BYTES`) in both directions on
the profile's clipboard channel while control is active, deduplicating echoes so remote writes
do not loop back. Both the embedded browser viewer and the native GPUI desktop
window expose a **Clipboard sharing** setting (enabled by default) and sync on
window focus and paste gestures. Android and iOS viewers expose the same setting
for automatic `ClipboardManager` / `UIPasteboard` sync on focus and change events.
On iOS the Rust video view observes the pasteboard on the main thread and
uses its change count as the opening baseline. A paste gesture can read that
baseline once. Hardware and toolbar paste keys reference their clipboard
sequence. Ordinary actions continue independently of clipboard transfer; only
the paste shortcut waits, for up to three seconds, before its following ordered
key releases proceed. Missing or superseded clipboard updates reject that paste
instead of injecting KeyV against stale text. Each viewer retains up to 16
distinct unsent clipboard updates referenced by accepted pastes in order,
plus the newest unreferenced update. At capacity the viewer rejects a paste
that needs another slot without consuming an input epoch.

Release clears the sender's paste reference and fences earlier movement and
clipboard epochs on the host. A disconnect also cancels waiting pastes and
discards buffered updates. On reconnect or re-enabling control the host may
request an ordered release with `resetInput`. A quick reconnect keeps
movement and clipboard updates blocked until the host has released held
input. The browser defers a reset received during startup settings changes
until the host confirms control. This lets the viewer advance the epoch
even if only the host observed the disconnect.
The native floating toolbar's explicit clipboard action works independently of
automatic sharing while input is enabled. Target clipboard integration uses Win32
`CF_UNICODETEXT` on the bound input desktop (including across the Windows
desktop service worker pipe on `RefreshInput`), macOS `NSPasteboard`, Wayland
`org.freedesktop.portal.Clipboard`, X11 `CLIPBOARD` selection ownership and
`XFIXES` notifications, Android `scrcpy-server` control/device messages, and
external TCP screen bridge `clip` messages.
Mobile system keyboards commit text after IME composition through ordered
`clipboard` and paste-key events (Command+V on macOS targets, Control+V elsewhere).
The **Terminal paste** option uses Control+Shift+V for terminal applications on
non-macOS targets. This explicit text entry replaces the remote clipboard, independently of automatic
clipboard sharing, and requires an application that accepts that paste shortcut.
It also requires working target clipboard support; the existing clipboard message
has no acknowledgement for reporting an unsuccessful paste to the mobile editor.
Preedit/composition state is kept locally. Operating system shortcuts intercepted
by the viewer's OS remain outside this contract, apart from the explicit Windows
`secureAttention` action described above.
`releaseAll` releases only controls held by this controller.

### Phone and tablet controls

Native Android/iOS viewers use the shared NSH floating toolbar, settings, and
Hacker Keyboard, with touch-sized buttons and a compact layout. The controls
provide display and control settings, pause/resume, clipboard,
disconnect/reconnect, and close actions.
Rust constructs the Android and iOS viewer hierarchies. Both hosts pass their
available viewport to the shared Rust layout, which places the toolbar,
dropdown, and Hacker Keyboard and determines which points belong to those
controls. The toolbar stays within safe areas when the device rotates or the
system keyboard opens. Collapsing the mobile toolbar closes its dropdown.

Pinch zoom magnifies the presented video locally, up to 5× and the GPU's largest
viewport. It changes neither the remote display nor the stream, so it also works
in view-only sessions; **Pinch to zoom** in Control disables it and resets the
view. The fingers' midpoint stays on the same video point, so moving two fingers
while pinching pans. A zoomed edge never exposes letterboxing. Touch input maps
through the zoomed rectangle, and a trackpad cursor that leaves the view pans it
along. A new video size starts unzoomed. Hosts send touch kinds 15 (one pinch
step: focal point in surface pixels and the incremental scale), 16 (pinch end),
and 17 (reset). Once a gesture pinches, it no longer scrolls the remote. Desktop
viewers do not zoom. The embedded browser/PWA viewer keeps its existing floating toolbar and
adds touch controls on devices with a coarse pointer, including tablets with a mouse.

Absolute mouse mode maps taps to the visible remote image, ignoring letterboxing;
one-finger motion drags. Relative mode acts as a trackpad, preserving the cursor
between gestures and moving it by finger displacement. Taps click at that cursor.
Long press sends a secondary click and two-finger motion scrolls. Native viewers
switch to relative mode and press the primary button immediately when drag lock
is enabled. Unlocking, pausing, losing focus, or switching displays releases it.
Android and the embedded viewer support
double-tap-and-hold dragging. In the iOS and Android native viewers, an external
mouse or trackpad moves the remote cursor at the indicated point on the video
in either touch mode. A button press on the video starts a remote drag or
click. Secondary and middle buttons retain their identities, including when
pressed together. Wheels and two-finger trackpad scrolling use the viewer's
reverse-scroll setting. The overlay handles clicks that begin on its controls.

Hardware keyboards work as soon as the viewer has focus and the remote host
acknowledges input control. UIKit supplies HID positions and Android supplies
evdev scan codes or platform key codes. Both forward key presses, releases,
and modifiers through the same ordered channel as pointer buttons. A shortcut can
recover a modifier already held when the viewer took focus. When the system
editor is open, composing text and choosing an IME candidate stay local until
commit. Switching modes, losing focus, pausing, and disconnecting release held
input.

**System keyboard** focuses a native IME editor (or a browser textarea).
**Hacker Keyboard** opens a built-in special-key panel: Esc, Tab, navigation,
delete, function keys, shortcut letters, and one-shot Ctrl/Alt/Shift/Meta modifiers.
These modifiers are applied and released with the next key, so selecting a modifier
never leaves it held remotely. Both keyboards obey the acknowledged remote-control
state; opening a keyboard does not grant control. Native key/text commands and
relative touch coordinates stay local to the viewer and reuse the existing desktop
DataChannel contract.

`deskfleet-input` owns validation, held state and platform injection behind one
backend interface. Windows uses SendInput scan codes and physical virtual-desktop
coordinates; macOS uses CoreGraphics events and display bounds in points, including
Retina and displays with negative origins. Linux uses Wayland EIS or X11 XTEST
with shared capture-source coordinates. A dedicated input thread owns injection,
held controls and clipboard writes. napi forwards bounded messages asynchronously.
Revoking control cancels queued requests immediately. A three-second input
timeout revokes the controller without replaying events. The exclusive lease
stays with the old session until the input thread releases its held controls
and drops the session. Tokio sends at most one batch of clipboard and focus
replies at a time so WebRTC contention cannot block injection.
On macOS and Windows, each controller owns a Tokio runtime limited to two
blocking workers, one for clipboard reads and one for text-input focus.
This isolates thread-local desktop bindings from the daemon pool and works
in the synchronous Windows service. Closing control drops pending replies and
shuts down the pool without waiting for a blocked OS call to return.
A process-wide limit of eight outstanding queries covers reconnects. When
all slots are busy, the next refresh retries without holding up input.
Each worker handles one request at a time. The next refresh collects completed
results without waiting. A primary click invalidates earlier focus samples,
a clipboard write invalidates earlier reads, and a desktop switch invalidates
both. Windows observers bind their own threads to the input desktop. macOS
still dispatches accessibility queries for the host app to the main thread.
Loading the addon and viewing a desktop do not initialize input. One controller
per daemon process is allowed; additional peers may continue viewing.

While input forwarding is enabled, the local daemon reports the active
controller's peer, Team, user, device, and grant-expiry identifiers over its
authenticated local control socket. The Electron host opens a small frameless,
always-on-top, non-focusable BrowserWindow that shows the controller's
Team-member name (resolved by the signed-in account with a generic fallback) and
closes it when control is disabled or the peer ends. The indicator has its own
sandboxed preload and never exposes input or account authority. The daemon starts
input for the capture's selected display and sends `ready` only
after startup and DataChannel opening. If capture or input enablement fails, start
waits for peer cleanup before reporting the failure. Cleanup diagnostics preserve
the original encoder failure classification so codec fallback remains available.
Duplicate start requests are rejected without interrupting capture or input that
is already starting or running. Input arriving before enablement, without
a control grant, or with malformed fields fails the connection. Focus loss,
hidden pages, and pointer cancellation release held controls. Peer disconnect,
revocation, expiry, capture failure, and daemon shutdown release native state.
Desktop close acknowledges native cleanup before a client reconnects; overlapping
close requests wait for the same cleanup. Encoder fallback and manual reconnect
also wait for closure before acquiring another controller.

macOS requires Accessibility permission for the process hosting the daemon.
The desktop welcome flow requests it after Screen Recording; standalone daemons
request it during startup. Remote input
startup still checks current permission and reports denial without opening a consent dialog.
Screen Recording permission is separate. Without the optional desktop service,
Windows injection follows SendInput's integrity restrictions: it cannot control
elevated applications from a lower integrity process or operate the secure
desktop. Service workers inject within their authorized console session at
SYSTEM integrity. Wayland input uses the
authorized EIS devices and follows compositor restrictions.

The native package can also be used directly:

```ts
import { createPeer } from "@deskfleet/native"

const peer = await createPeer({
  video: "h264",
  audio: false,
  iceServers: [{ urls: ["stun:stun.example.org:3478"] }],
})
try {
  // Exchange SDP and ICE over the authenticated signaling connection.
  // Start capture after authorizing desktop access and selecting a display.
  await peer.startDesktop({ displayId: 1, fps: 30, bitrateBps: 8_000_000 })
} finally {
  await peer.close()
}
```

## Builds and checks

The locked CMake 4.4 toolchain builds the bundled Opus source. Opus 0.4 uses
`opusic-sys`'s bundled static library by default, so the native addon carries its
own Opus library. Windows NVENC loads the NVIDIA driver at runtime;
building its bundled header bindings requires LLVM/libclang and the Windows SDK.
CI sets `LIBCLANG_PATH` to the hosted runner's LLVM installation. No NVIDIA SDK
binary is redistributed.

Windows and macOS do not bundle GStreamer or x264. Their software fallback
requires an optional host installation containing the GStreamer 1.x core, app,
and video libraries, GLib, `appsrc`, `appsink`, `videoconvert`, `h264parse`, and
`x264enc`. Missing software components do not disable native hardware encoding
or data-only services.

On Windows, install the MSVC GStreamer runtime and put its `bin` directory on
the encoding process's `PATH`, so both the core libraries and plugin dependencies
can load. With the desktop service installed, configure the service's environment
as well; the user daemon's `PATH` does not configure service workers.
The macOS loader first checks
`/Library/Frameworks/GStreamer.framework/Versions/Current/lib`, then the system
dynamic loader's search paths. Runtime discovery does not modify process search
paths. Install the runtime for the daemon process's architecture, then restart
the application or standalone daemon, and the desktop service if used, because
runtime discovery is cached for the process lifetime.

The signed macOS Desktop app permits third-party native libraries through
`com.apple.security.cs.disable-library-validation`, allowing the host-installed
GStreamer framework and plugins to load under the hardened runtime. This relaxes
the app's same-Team-ID library restriction; runtime libraries are not bundled or
re-signed by DeskFleet. Validate plugin loading in a signed macOS build when
changing this integration.

Encoded GStreamer timestamps are converted through each sample's time segment
before entering the native media transport. This removes x264's internal DTS
safety offset while preserving the capture timestamp.

Linux media libraries are optional at runtime: GStreamer 1.x core, app and video
libraries, GLib, `videoconvert`, `appsrc`, and `appsink`, plus at least one
available encoder and its codec parser. Wayland capture additionally requires
`pipewiresrc`; X11 capture uses the X protocol directly:

| Codec | VA-API factories | NVENC factories | Parser |
| --- | --- | --- | --- |
| H.264 | `vah264enc`, `vah264lpenc` | `nvh264enc`, `nvautogpuh264enc` | `h264parse` |
| H.265 | `vah265enc`, `vah265lpenc` | `nvh265enc`, `nvautogpuh265enc` | `h265parse` |
| AV1 | `vaav1enc`, `vaav1lpenc` | `nvav1enc`, `nvautogpuav1enc` | `av1parse` |

Hardware factory availability depends on the installed GPU and driver; one codec's
missing plugin does not disable other codecs. The H.264 software fallback needs
[`x264enc`](https://gstreamer.freedesktop.org/documentation/x264/index.html),
typically in `gstreamer1.0-plugins-ugly` on Debian and Ubuntu. It also needs
`h264parse`, typically in `gstreamer1.0-plugins-bad`. The [VA-API](https://gstreamer.freedesktop.org/documentation/va/index.html)
and [NVENC](https://gstreamer.freedesktop.org/documentation/nvcodec/index.html)
plugins generally come from the distribution's GStreamer bad package, alongside
the base and PipeWire packages. The addon has no ELF dependency on
GStreamer, PipeWire, libei, or Xlib; EIS uses the Rust `reis` implementation and
X11 uses x11rb. Machines without the desktop runtime still load the addon and run data-only services.

`mise run check` covers Rust/TypeScript checks and tests, including two real
local WebRTC peers, binary/text DataChannel delivery, SDP profile and H.265
packetization checks, and Opus encode/decode roundtrips. Capture tests requiring
a screen or recording permission are ignored in ordinary runs.

To measure loopback handshake latency, run

```sh
mise exec -- cargo test --locked -p deskfleet-native --lib measure_local_handshake -- --ignored --nocapture
```

Each of the ten samples starts with data channel creation and ends when both
peers report an open channel. Run the slow desktop connection test with

```sh
mise exec -- cargo test --locked -p deskfleet-native --lib weak_network
```

Two loopback peers exchange only the UDP proxy's candidates. In each direction
the proxy drops the first ICE check and holds each subsequent datagram for
50 ms before forwarding it. The test verifies receipt of a desktop input message
on the host and an H.264 RTP payload on the viewer, without capture permissions.

The same filter includes a short mixed-load smoke test. To exercise sustained
load and bandwidth changes, run

```sh
mise exec -- cargo test --locked -p deskfleet-native --lib mixed_network_matrix -- --ignored --nocapture
mise exec -- cargo test --locked -p deskfleet-native --lib mixed_network_reordering -- --ignored --nocapture
```

The seeded proxy serializes each direction independently with 250 ms of
queue space. The matrix covers 12 Mb/s at 40 ms RTT and 0.1% loss, 5 and
2 Mb/s at 80 ms and 0.5%, 1 Mb/s at 120 ms and 1%, 500 kb/s at 150 ms
and 2%, and a 12→2→12 Mb/s step at 5 and 15 seconds with 80 ms and 0.5%.
The separate step case adds independent ±10 ms packet jitter.

To measure pointer delivery at 60 Hz over a 512 kb/s link with 100 ms RTT, run

```sh
mise exec -- cargo test --locked -p deskfleet-native --lib pointer_window -- --include-ignored --nocapture --test-threads=1
```

The isolated case sends binary position samples without other application
traffic that could trigger an early SCTP acknowledgement. The mixed case adds
synthetic video, audio and reliable actions to JSON movement, with ±5 ms jitter
and 1% loss. The pointer report measures the age of new samples and gaps between
them at the host DataChannel, before OS input injection.

Each mixed-load JSON record measures a real loopback WebRTC connection carrying
synthetic video and audio plus timed reliable input. Complete access units
count all RTP fragments after connection setup. They do not establish
successful decoding or presentation. The input p95 ends at host message
receipt. The step records when the estimate exceeds 3 Mb/s and when a
one-second interval delivers at least 2.4 Mb/s of video payload.

To check a particular TURN path, set `DESKFLEET_TEST_TURN_URL`,
`DESKFLEET_TEST_TURN_USERNAME` and `DESKFLEET_TEST_TURN_PASSWORD` to a TURN
URL and valid credentials for that server. Run the relay test with

```sh
mise exec -- cargo test --locked -p deskfleet-native --lib desktop_video_and_input_over_turn_only -- --ignored
```

Both peers require relay candidates. The test checks the selected ICE pair on
each peer before sending input and video through the relay. The backend CI job
runs it with UDP and TCP listeners on separate host ports so a TCP trial cannot
pass over UDP on the same port.

Run the macOS capture and hardware-encoder tests on a graphical host with:

```sh
mise exec -- cargo test -p deskfleet-capture -- --ignored
mise exec -- cargo test -p deskfleet-encoder -- --ignored
```

Linux CI also runs the X11 capture and input integration tests against Xvfb,
without hardware encoding or a user desktop. Run the same checks locally with:

```sh
xvfb-run -a env -u WAYLAND_DISPLAY XDG_SESSION_TYPE=x11 mise exec -- cargo test -p deskfleet-x11 -p deskfleet-capture --locked x11_ -- --ignored --test-threads=1
```

These checks validate real X protocol capture, input, and stream cleanup. Real
Xorg multi-monitor layouts, display changes, cursor rendering, and GPU encoding
still need acceptance checks on the target desktop.

The Linux audio integration tests can run against a private PulseAudio-compatible
server with a stereo virtual sink named `deskfleet_test`. Set `PULSE_SERVER` to
its socket, select that sink as the server default, and point `ALSA_CONFIG_PATH`
at a configuration that routes the default PCM to that server through the Pulse
plugin. With the tests prebuilt, run them concurrently. The viewer plays a 440 Hz
Opus tone for two seconds and the host checks its frequency on the sink monitor.

```sh
export PULSE_SINK=deskfleet_test
mise exec -- cargo test -p deskfleet-desktop-viewer --lib runtime_plays_opus_tone_on_private_output -- --ignored &
mise exec -- cargo test -p deskfleet-capture runtime_records_stereo_tone_from_default_monitor -- --ignored
wait
```

On a Windows console with a working default playback device, the following test
plays a tone and checks its frequency and channel format through WASAPI loopback.

```powershell
mise exec -- cargo test -p deskfleet-capture captures_playback_at_requested_rate_and_channels -- --ignored
```

`mise run desktop:smoke-media` uses a test-only native sender and a small generated
H.264 fixture to exercise Chromium negotiation and video decoding without screen
capture. TURN service connectivity, GPU/driver combinations, and physical
screen/audio capture need integration testing on the target devices.

On an interactive Windows host, explicitly exercise MF hardware encoding and
decode a real desktop stream in Chromium (PowerShell):

```powershell
$env:DESKFLEET_WINDOWS_ENCODER = "media-foundation"
mise exec -- cargo test -p deskfleet-encoder --locked windows_platform_encodes -- --ignored --nocapture
$env:DESKFLEET_SMOKE_CAPTURE = "1"
mise run desktop:smoke-media
Remove-Item Env:DESKFLEET_SMOKE_CAPTURE
Remove-Item Env:DESKFLEET_WINDOWS_ENCODER
```

The hardware test submits a single retained desktop frame, waits for output
without another input, and checks a requested keyframe and timestamps. Capture
smoke mode validates real H.264 decoding without saving screen pixels to disk;
the default smoke remains the generated fixture. Run again with `nvenc` to
check the existing path. Intel/AMD and non-default-adapter displays require
corresponding hardware; success on one GPU does not validate other drivers.

On an NVIDIA-backed Windows display that supports all three codecs, also run:

```powershell
mise exec -- cargo test -p deskfleet-encoder --locked windows_nvenc_emits_each_frame_without_lookahead -- --ignored --nocapture
```

This directly exercises NVENC H.264 Baseline/Main/High, HEVC Main, and AV1.
Each submitted frame must return one packet immediately, including an explicitly
requested keyframe on an unchanged desktop. The test also checks submitted
timestamps are preserved and EOS completes successfully. It checks output
behavior, not decoded quality or end-to-end WebRTC latency.

On a Linux graphical host with the runtime and GPU drivers installed, run:

```sh
mise exec -- cargo test -p deskfleet-gstreamer-media --locked -- --ignored --nocapture
```

These tests copy a generated GStreamer frame, retain the last update of a burst
across paced reads, and check capture timeouts and stop handling. They also encode
a generated frame and an idle keyframe with the hardware encoders of every
advertised codec, and with `x264enc`. Both keyframes must decode in fresh decoder
pipelines, with increasing timestamps and correct dimensions/pixels.
On a VA host the tests also exercise DMA-BUF import, assert that repeated
submissions reference the same GPU memory, and decode full-size and scaled VA
output. The shared BGRA test checks that GStreamer keeps the Rust allocation
alive until it releases the buffer.
No desktop authorization is requested.

The shared x264 tests run on Linux, Windows, and macOS, need `x264enc`,
`h264parse`, and an H.264 decoder plugin, and never select a hardware encoder.
On a host without GPU encoding, run them alone:

```sh
mise exec -- cargo test -p deskfleet-gstreamer-media --locked x264_ -- --ignored --nocapture
```

On Windows or macOS with the optional runtime installed, also exercise the
platform software wrapper's profiles, idle keyframes, timestamps, and live
bitrate updates:

```sh
mise exec -- cargo test -p deskfleet-encoder --locked software_profiles_emit_idle_keyframes_and_accept_bitrate_updates -- --ignored --nocapture
```

These generated-frame tests do not validate native surface readback or a real
hardware failure followed by recovery. For capture acceptance, force `x264`
with the platform diagnostic override and run `desktop:smoke-media` with
`DESKFLEET_SMOKE_CAPTURE=1` on the target graphical host.

To send generated video through WebRTC to Chromium, run each
codec explicitly:

```sh
DESKFLEET_SMOKE_HARDWARE=1 DESKFLEET_SMOKE_CODEC=av1 mise run desktop:smoke-media
DESKFLEET_SMOKE_HARDWARE=1 DESKFLEET_SMOKE_CODEC=h265 mise run desktop:smoke-media
DESKFLEET_SMOKE_HARDWARE=1 DESKFLEET_SMOKE_CODEC=h264 mise run desktop:smoke-media
```

This mode uses synthetic frames and opens no Portal dialog. A codec absent from
Chromium's receive capabilities is reported as skipped; advertised codecs that
fail hardware initialization or decoding fail the smoke test.

On the actual Wayland or X11 desktop, verify real screen decoding with:

```sh
DESKFLEET_SMOKE_CAPTURE=1 mise run desktop:smoke-media
```

The full-capture smoke test defaults to 30 fps. Set `DESKFLEET_SMOKE_FPS=60` and
`DESKFLEET_SMOKE_CAPTURE_SECONDS=10` to measure decoded throughput while the
display is in motion. Preview capture always requests 1 fps.

This streams to a hidden Chromium window without saving screen pixels and
opens/releases the input controller twice without injecting keys or pointer
events. On Wayland it allows two minutes for local consent and uses temporary
token storage; on X11 it checks the current X server without opening a Portal
dialog. Monitor coordinate mapping and display changes require acceptance checks
on the target desktop. Wayland also needs persistent restoration across daemon
restarts and compositor revocation checks.

Windows capture smoke also opens/releases the input controller twice. After
enabling **Remote control while locked**, require the service explicitly so an
absent installation cannot pass by using the user-process backend:

```powershell
$env:DESKFLEET_SMOKE_CAPTURE = "1"
$env:DESKFLEET_SMOKE_WINDOWS_SERVICE = "1"
mise run desktop:smoke-media
Remove-Item Env:DESKFLEET_SMOKE_WINDOWS_SERVICE
Remove-Item Env:DESKFLEET_SMOKE_CAPTURE
```

This checks the current desktop's service-backed capture, encode, WebRTC decode,
and input attach/detach. It does not lock the host, inject credentials, or exercise
UAC, user switching, software SAS policy, or app installation/update recovery;
those remain the interactive acceptance steps above.

Set `DESKFLEET_SMOKE_CAPTURE_SECONDS=60` (an integer from 1 to 300) to keep the
same capture peer open for that many seconds after its first decoded frame.
The smoke prints timestamped frame/keyframe counters, dimensions, and connection
state once per second without recording pixels. Lock and unlock the host during
this observation, then compare counters around each transition; an overall smoke
pass alone does not establish that every transition produced a fresh frame.
Run a separate service-required smoke while the host is already locked to check
fresh display discovery, capture startup, and input-controller attach/detach.
Remove `Env:DESKFLEET_SMOKE_CAPTURE_SECONDS` afterward to restore the quick check.

To exercise live JPEG capture over a native WebRTC loopback, build the native
addon and run the following on a supported host with a display. The smoke
checks the JPEG envelope, dimensions and message limit, then disconnects the
preview and checks that other streams survive. It saves no screen images.

```powershell
mise run native:debug
$env:DESKFLEET_SMOKE_JPEG = "1"
mise exec -- node --test --test-isolation=none apps/daemon/src/peers/mux-rtc.test.ts
Remove-Item Env:DESKFLEET_SMOKE_JPEG
```

To verify bounded H.264 scaling and frame pacing against a real desktop on
Windows, use the legacy video smoke profile. This exercises the media pipeline
separately from the JPEG thumbnails.

```powershell
$env:DESKFLEET_SMOKE_CAPTURE = "1"
$env:DESKFLEET_SMOKE_PREVIEW = "1"
$env:DESKFLEET_SMOKE_CAPTURE_SECONDS = "5"
mise run desktop:smoke-media
Remove-Item Env:DESKFLEET_SMOKE_CAPTURE
Remove-Item Env:DESKFLEET_SMOKE_PREVIEW
Remove-Item Env:DESKFLEET_SMOKE_CAPTURE_SECONDS
```

This checks decoded dimensions within 320 x 180 and at most one decoded frame
per second over the observation period, allowing one in-flight frame. The smoke
records decoder counters without saving desktop pixels.
