# Terminal transport and lifecycle

The shared Electron/Web terminal uses xterm.js and a reliable, ordered message
transport. Remote connections use a WebRTC DataChannel. Electron connections to
the registered local machine use the
[direct message channel](architecture.md#local-message-channel). Both implement
the same DataChannel-compatible interface consumed by `TerminalClient`.
Live views yield between placing the window, opening xterm and initializing
the renderer. Replay waits for the final renderer and fitted dimensions.
Hidden tabs ignore zero-sized resize observations to preserve their scrollback.
`TerminalSurface` prefers the `@xterm/addon-webgl` renderer after the terminal opens
and falls back to xterm's default DOM renderer when WebGL2 is unavailable,
fails to create a context, or reports context loss. On unmount (including tab
remounts) it force-releases the WebGL2 context via `WEBGL_lose_context`, because
addon `dispose()` alone leaves zombie contexts that can exhaust Chromium's per-page
cap. The WebRTC transport negotiates a data-only peer:
no video/audio tracks, capture devices, codec selection, or screen-recording
permission are involved. SDP and ICE reuse the authenticated central signaling
service used by desktop streaming.

## Appearance

Every terminal surface has 12 px of padding around its output. The fit addon
measures the inner host so terminal rows and columns exclude this space.
Appearance settings belong to the viewing client and apply to live terminals,
history, and Agent output. Presets include DeskFleet, Dracula, One Dark, Nord,
Solarized Light, and Catppuccin (Latte, Frappé, Macchiato, Mocha). Users can
override the background, text, cursor, selection, and 16 ANSI colors, or reset
overrides to the selected preset. Users can also enable separate light and dark
terminal presets and color overrides that switch automatically with the client's
resolved light or dark theme (defaulting the light preset to Catppuccin Latte).
Selecting another preset clears overrides for the active slot. Colors update
existing xterm instances without clearing their buffers; applications that
explicitly emit truecolor retain those colors. Desktop preferences persist in
the installation's appearance settings; Web preferences persist in browser
storage. Existing saved preferences use DeskFleet colors until changed.

## Frontend addons

The shared terminal pins xterm.js 6.0.0 and its compatible stable addons.
The [WebGL patch](../../patches/@xterm__addon-webgl.patch) emits an
explicit `normal` font style so canvas font strings never start with whitespace.
Electron 45.2.3 rejects that whitespace and otherwise draws normal text with the
canvas's fallback font inside full-size cells
([Electron #55616](https://github.com/electron/electron/issues/55616),
[xterm #6297](https://github.com/xtermjs/xterm.js/issues/6297)). The patch covers
both font builders and the published CommonJS/ESM bundles. Remove it when the
pinned addon includes the fix. `mise run desktop:smoke-terminal-font` checks
real WebGL glyph fonts at 2× display scale and saves a screenshot under
`target/terminal-font-smoke/`.

The [official addon list](https://github.com/xtermjs/xterm.js#addons) includes
features for other transports and newer xterm releases, so installation alone
does not imply support in DeskFleet.

| Addon | Version | Supported behavior |
| --- | --- | --- |
| Fit | 0.11.0 | Resize the terminal to its container. |
| Image | 0.9.0 | Sixel and iTerm2 inline images; see the image limits below. |
| Ligatures | 0.10.0 | Optional font ligatures, with the repository's existing patch. |
| WebGL | 0.19.0 | GPU rendering with DOM fallback and explicit context cleanup. |
| Search | 0.16.0 | Search the loaded buffer, highlight matches, navigate results, and toggle case sensitivity, whole words, and regular expressions. |
| Web links | 0.12.0 | Detect HTTP(S) URLs; detected links and OSC 8 links share the external-link handler. |
| Serialize | 0.14.0 | Explicitly download the loaded buffer as ANSI or styled HTML. ANSI export excludes terminal modes and the alternate buffer. |
| Clipboard | 0.2.0 | Stage live OSC 52 writes as a copy request that the user can accept. Clipboard reads return an empty string. |
| Unicode 11 | 0.9.0 | Use Unicode 11 character widths. |
| Progress | 0.2.0 | Display OSC 9;4 percentage, indeterminate, error, and paused progress. |

Search and export cover the renderer's current buffer, including its retained
scrollback, rather than the full daemon transcript. Export does not replace
durable history. Clipboard requests are ignored during replay and in read-only
views; terminal output never reads or automatically overwrites the system
clipboard. Progress is cleared when the surface resets.

The terminal toolbar exposes search, copy selection, and both export formats in
machine, Session, and read-only Agent terminals. Ctrl/Cmd+F opens search within
the focused terminal; Enter/Shift+Enter or F3/Shift+F3 navigate matches while
search has focus, and Escape closes it and returns focus to the terminal.
Ctrl+C copies the terminal selection when text is selected and otherwise sends
`\x03` in interactive terminals. On iPhone, iPad, and Android, physical keyboards (including Bluetooth keyboards)
send Ctrl, Alt/Option, and navigation shortcuts using the same control characters
and escape sequences as the terminal keypad. The viewer uses the reported key
and falls back to its physical position for unidentified shortcuts. AltGr types
the character produced by the keyboard layout. Dead keys and composing text
stay with the IME.
In interactive terminals, Cmd+Left and Cmd+Right move the cursor to the line
start (`\x01`) and end (`\x05`). Alt+Left and Alt+Right move it by word (`\x1bb`
and `\x1bf`).

Search 0.16.0 caches highlights across option changes; the UI clears that cache
when case, whole-word, or regex mode changes. The pinned
[search patch](../../patches/@xterm__addon-search.patch) also continues past
non-whole-word candidates within a line, so searching `food foo` for the whole
word `foo` finds the second occurrence in both navigation directions.

The remaining official addons are not enabled:

| Addon | Reason |
| --- | --- |
| Unicode graphemes 0.4.0 | Upstream still marks grapheme clustering experimental. Unicode 11 remains the active width provider. |
| Program status 0.1.0 | Its [published package](https://registry.npmjs.org/@xterm%2Faddon-program-status/0.1.0) requires xterm `^6.1.0-beta.316`. |
| Web fonts 0.1.0 | Its [published package](https://registry.npmjs.org/@xterm%2Faddon-web-fonts/0.1.0) requires xterm `^6.1.0-beta.86`; terminal fonts use the existing appearance settings. |
| Attach 0.12.0 | Connects a WebSocket directly; DeskFleet uses a flow-controlled DataChannel interface over WebRTC or local IPC. |
| Canvas 0.7.0 | Removed in the [xterm 6.0 release](https://github.com/xtermjs/xterm.js/releases/tag/6.0.0), which recommends DOM or WebGL rendering. |

See the pinned upstream APIs for [search](https://github.com/xtermjs/xterm.js/blob/6.0.0/addons/addon-search/typings/addon-search.d.ts),
[serialization](https://github.com/xtermjs/xterm.js/blob/6.0.0/addons/addon-serialize/typings/addon-serialize.d.ts),
[clipboard](https://github.com/xtermjs/xterm.js/blob/6.0.0/addons/addon-clipboard/typings/addon-clipboard.d.ts),
[progress](https://github.com/xtermjs/xterm.js/blob/6.0.0/addons/addon-progress/typings/addon-progress.d.ts),
and the [grapheme warning](https://github.com/xtermjs/xterm.js/blob/6.0.0/addons/addon-unicode-graphemes/README.md).

## Ownership and lifecycle

`TerminalSessions` in the TypeScript daemon owns native PTYs. The reusable Rust
backend uses `portable-pty`, exposed through the thin `NativeTerminal` napi-rs
binding. Spawn, write, resize, wait, and termination run outside Node's event
loop. The daemon continuously consumes native output even with no viewer.
On Unix, nonblocking PTY descriptors are registered with Tokio for read/write
readiness. Separate async read and write tasks preserve bounded output
backpressure and serialized input without a dedicated I/O thread or periodic
readiness timeout. One blocking waiter observes child exit without reaping it,
then serializes reaping with termination requests so a reused PID cannot be
signalled. Exit wakes the reader to drain available bytes even when a descendant
keeps the slave open; the exit event follows the final output. Explicit close
cancels pending I/O and drops PTY handles before waiting for termination.
The workspace patches `portable-pty` 0.9.0 in `vendor/portable-pty`: Unix child
startup marks inherited descriptors close-on-exec instead of calling `close()`
before exec. This avoids Chromium's FD ownership abort in Electron's hosted
daemon and keeps Rust's exec-error pipe open until success or failure is known.
The kernel closes those descriptors when exec succeeds; the parent retains its
original descriptors and flags. The vendored README records provenance and
removal conditions for this temporary dependency patch.
On Windows, portable-pty asks ConPTY to inherit the cursor. ConPTY writes
`ESC[6n` when the child connects and will not let that process run until the
host reports a cursor position. The PTY reader answers that startup query with
the origin of the still-empty session and removes the query from the output.
Later cursor queries stay in the stream so the attached terminal can answer
with the cursor it has rendered.

The UI creates machine-scoped terminals in the daemon user's home directory,
or in a Workspace's first path with the sidebar's **Open terminal in default
directory** button. Workspace rows expand and collapse their Sessions; they do
not open a separate details page. The row's context menu provides Workspace
editing and deletion.
The working directory is independent of resource ownership: those terminals
remain under the local machine, and editing/deleting a Workspace does not retarget
or close them.

A Session's terminals are owned by its Worktree. `terminalDial` accepts a
`worktreeId`; the daemon rejects it unless the Worktree belongs to a Session and,
without an explicit `cwd`, starts the shell in that Worktree's first directory.
The owner is recorded in terminal metadata and survives daemon restart. These
shells appear only in the Session's bottom panel, not in the sidebar or the
machine terminal tabs. Leaving the Session detaches the panel; destroying the
Session through internal cleanup hangs up its terminals before the Worktree is removed.
The user-facing archive operation stops Session-owned PTYs while preserving
terminal metadata, transcripts, and ownership, then removes generated Worktree
checkouts, including uncommitted changes and untracked files. It must not call
the existing destructive hangup path. A terminal with the same cwd but different
ownership is not stopped. Terminal creation and archive share the Session's
admission queue, so a concurrent dial cannot leave a new process behind archive.

The Session and Machine window manager reserves the final terminal ID and
places the tab while the daemon starts the shell. A close hides the tab
immediately and sends hangup after any pending creation completes. A failed
hangup restores the tab if the shell still exists.

Navigating away detaches the view. Losing a peer, reloading the renderer, or
closing the window closes the transport without terminating the shell. Quitting
the app stops the daemon it hosts, which interrupts the shell. On startup
the client lists daemon sessions; attaching an existing ID does not spawn a new
process. One client can control a terminal at a time: a new interactive `attach`
takes over control and evicts the previous viewer with an `evicted` event so the
displaced view stops auto-reconnecting until the user explicitly takes control
back. Each shell has its own tab.
The window manager keeps activated tabs attached while switching. Closing
a shell tab with the close button or a middle-click invokes **Hang up**. It
terminates only that shell and deletes its history. A natural shell exit reports
its exit code and closes its tab through the same hangup path. Dedicated setup
terminals retain their transcripts under their own lifecycle.

Daemon shutdown terminates its PTYs but preserves their history. After restart,
previously running sessions become `interrupted`, with read-only history. Dialing
an interrupted session does not start a replacement shell. Keeping live
PTY processes across daemon restarts requires a separate recoverable backend.

Session archive/restore uses the terminal service's stop-and-retain path.
Archived terminal records remain available
for read-only replay. Restoring a Session preserves those records without
starting a process. A later terminal start creates a new PTY without overwriting
the previous terminal's identity or transcript. Archive requires the machine
online and completes only after its owned PTYs have stopped, their final output
has been retained, and generated checkouts have been removed. Restore recreates
generated checkouts at their saved committed HEADs before new terminals can start.

Remote [peer authorization](webrtc-security.md) expires after at most 24 hours
or on explicit revocation/closure. That event detaches terminal access without
terminating the PTY or deleting its transcript. A working peer can survive
signaling loss only within its existing authorization deadline.

## Dedicated setup terminals

Provider installation and login use dedicated machine-scoped terminals. The
daemon selects the executable, arguments, environment overrides, and title, then
calls `TerminalSessions.run()`. The native PTY launches that program directly
with its argument vector and inherited environment plus overrides. Its working
directory defaults to the daemon user's home directory.

Setup terminals use the same input, output replay, resize, exit status, and
hangup lifecycle as shells. A client can attach after the program has started
and read all output already produced. Natural exit retains the transcript;
detaching does not cancel an operation. Command arguments and environment
overrides are not stored in terminal metadata.

The public `terminalDial` RPC still creates interactive shells or resumes existing
terminal IDs. It does not accept arbitrary command, argument, or environment
fields. Each host can optionally override its default interactive shell through
its local daemon settings (`terminal.defaultShell` in `terminal-settings.json`,
managed via `deskfleet-daemon settings` and Desktop **Settings → Preferences**).
When unset (`null`), new interactive shells use the OS user's default login
shell; when configured, the daemon validates that the executable exists and
launches it as a login shell on Unix (via `SHELL`) or directly on Windows
without mutating `ComSpec`. Provider operations own their setup commands; the
terminal service only owns the resulting process and transcript.

## ACP command terminals

Managed Agent Sessions advertise ACP v1 `clientCapabilities.terminal` and implement
`terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, and
`terminal/release`. Configuration probes and standalone ACP clients without a
terminal service do not advertise that capability. Each handle belongs to its
provider connection and ACP Session; another Session cannot operate on it.

Creation runs the requested program and argument vector directly, with environment
overrides, in the requested absolute cwd or the Session's first directory. The
resulting terminal belongs to the Session's Worktree regardless of cwd. Its
durable metadata marks it as `kind: "acp"`. ACP handles use the daemon terminal ID,
so a tool call's `{type: "terminal", terminalId}` references the same transcript.
When shell environment loading is enabled for the provider, command terminals
inherit the same shell and provider variables as the Agent. Variables supplied
by `terminal/create` override them; the bundled command directory remains on
`PATH` when available.

`terminal/output` returns a UTF-8 snapshot, retaining the requested
`outputByteLimit` tail on character boundaries and reporting truncation. That
limit applies to the ACP response, not the durable transcript. Waiting for exit
also waits for final output persistence. Cancelling that wait leaves the command
running. Kill stops the command while keeping its ACP handle valid; release
stops it if necessary and invalidates the handle. Both retain the daemon record
and output for tool-call replay. Closing the provider or failing Session setup
stops its outstanding commands, including launches still in progress.

ACP terminals have a distinct Agent icon and a read-only label in tool calls and
terminal tabs. Viewers may select and copy output, reconnect, and read exit status.
They cannot send keys or paste, resize the process terminal, or hang it up.
The daemon enforces these restrictions as well as the UI. Multiple viewers may
attach concurrently without claiming the interactive controller. Ordinary shells
and setup terminals retain their existing interactive behavior.

Output uses the terminal message channel and daemon-local history files;
it is not copied into the Agent event journal or synchronized to central history.
Release, Session archive, and daemon restart retain read-only replay while the
machine is available. Session restoration does not restart these commands.

Some providers, including Codex, execute commands themselves and report their
output through ACP v1 tool-call metadata (`terminal_info`, `terminal_output` or
`terminal_output_delta`, and `terminal_exit`). These provider-owned IDs are not
daemon terminal handles. The conversation projects their journaled text and exit
status into a read-only terminal surface, replaying on expansion and appending
live output without dialing a daemon terminal. Plain LF output starts a new line.
The same projection restores historical output, scopes IDs to each tool and run,
and shows output-only metadata on non-terminal tools as text content.

## Wire contract and flow control

`packages/protocol/src/terminal.ts` owns the provisional TypeScript contract.
Authenticated backend management owns the shell lifecycle. `terminalList` returns
the terminal list, `terminalDial` creates or resumes a stable terminal ID, and
`terminalHangup` ends it. Creation uses a client-selected ID so retrying a dial
cannot create a duplicate shell. Resume requires an existing ID. Hangup works
without a live message channel.

The daemon coalesces terminal list notifications for 100 ms and posts an empty
object to `/api/daemon/terminals-changed`. The server derives the Team and
Machine from the registration credential and sends a `terminalsChanged` hint
to that Team. Clients read the terminal list again if a new notification
arrives during a read. These changes never require an inventory upload.

The terminal message channel carries attach, detach, input and resize requests
plus output, replay-ready, exit and hangup events. A terminal must already exist
on the target machine; the connection's authenticated grant authorizes its attachment.
Writable viewers pass their initial `cols` and `rows` directly in `attach`, so the
daemon claims and resizes a running shell before snapshotting replay; standalone
peers without `connectChannel` authorize the session with `terminalDial` first,
while Mux and local-channel streams attach directly under their peer grant.
The UI separates terminal writability (which keeps stdin and the touch keypad
available across replay and transient reconnects, buffering early input until
`ready`) from live replay completion (which gates cursor blink and OSC 52
clipboard prompts).
Remote terminal input and output use the DataChannel. The local adapter
carries these same messages through the narrow Electron preload bridge and
authenticated local connection, without SDP/ICE or central payload forwarding.
Both paths preserve attachment ownership, permissions, and grant expiry/revocation.
A desktop media peer cannot invoke the terminal dispatcher.

With the negotiated `fixed4-v1` profile, each terminal attachment uses a logical
stream on the machine's shared Mux peer. History replay uses the bulk lane;
requests, readiness, and live output use the terminal lane. Per-stream sequence
numbers and the existing replay-consumption barrier preserve output ordering
without tying another terminal's live output to that replay. Legacy connections
retain the `deskfleet-terminal` DataChannel and the ordinary terminal store's
shared client. Electron local connections retain their existing IPC transport.

Output and input preserve raw bytes using base64 in JSON messages. This also
preserves UTF-8 characters split across reads. Output is sent in chunks of at
most 8 KiB, with up to 1 MiB of unacknowledged output bytes per attachment.
The daemon pipelines chunks until that window is full. The client acknowledges
the cumulative byte offset only after xterm consumes the output; acknowledgements
release window capacity for more chunks. The window counts raw terminal bytes,
before the transport's base64 encoding. Local and Mux sends wait for delivery
capacity or channel closure. A dedicated legacy terminal DataChannel retries
an explicitly refused native write for up to 30 seconds. Replay readiness and
process exit are published only after their preceding output has been consumed.
The client's request-response deadline is 60 seconds, leaving room for that
send-buffer wait and the remote reply without replaying accepted input.
Input is chunked and waits for each PTY write; the
renderer bounds queued paste/input to 256 KiB. Resize sends terminal columns and
rows, not pixel dimensions.

The local adapter preserves these queue bounds, cumulative acknowledgements,
replay ordering, and input limits. Its separate preload delivery acknowledgement
bounds messages still crossing Electron IPC; it does not replace xterm's consumed
byte-offset acknowledgement. Incoming local requests enter the same
`TerminalChannel`, whose pending-input budget is 256 KiB and whose ordered PTY
operations do not block receipt of output acknowledgements. A full delivery
window pauses output. Closing the viewer detaches it while the PTY continues.
Reconnection attaches to the same terminal ID and transcript.

## Inline images

New interactive shells receive an `icat` command through a daemon-managed
directory on their `PATH`. The launcher uses Node.js for source builds, the
standalone Bun executable for headless installations, and Electron for Desktop.
For Zsh, including the default macOS shell, daemon-managed
`ZDOTDIR` wrappers load the user's startup files in their normal order and
move the helper directory to the front of `PATH` after startup, keeping a single
entry even when system startup reorders the inherited path. This keeps `icat` available when
login configuration replaces `PATH`, including when the packaged app starts
from Finder with a different environment from a development shell. The wrappers
preserve changes to the user's `ZDOTDIR` and restore it when startup completes;
user startup files are not modified. Existing shells retain their original
environment. Other shells receive the initial `PATH` injection, which their
startup files can override. Setup programs and ACP command terminals retain
their explicit environments.

Use `icat image.png`, `icat -- 'image with spaces.jpg'`, or pipe image bytes into
`icat`. The helper accepts one PNG, JPEG, or GIF at a time; GIFs display their
first frame. It checks the image header and enforces the current renderer's
20,000,000-byte file limit and pixel count below 16,777,216. It does not convert
formats or implement the options of Kitty's `kitten icat`.

The current encoder emits iTerm2's legacy `OSC 1337;File=...` protocol with the
image bytes embedded as base64. The command name is independent of that encoding;
Kitty graphics are not implemented. The locked xterm image addon does not accept
iTerm2's multipart protocol. Electron's renderer policy allows the bundled
WebAssembly decoders through `script-src 'self' 'wasm-unsafe-eval'`.

Images use the same authorized terminal stream and durable transcript as text.
Replay restores the recorded image without rereading the original path. The
renderer's 64 MB image cache is separate from transcript storage; cache eviction
can replace older images with placeholders. Large images increase transfer and
replay time.

Injection applies on the machine that owns the terminal. An SSH destination or
container entered from that shell needs its own helper. Multiplexers can require
escape-sequence passthrough configuration; the helper does not configure or wrap
tmux/screen output. Windows-hosted PTYs also depend on the system ConPTY version
preserving the image sequence. A Windows client viewing a Unix-hosted terminal
does not pass that output through ConPTY.

## Durable history

The daemon saves the full output byte stream under
`<active machine directory>/terminals/<terminal ID>/output.bin`, with session metadata in
`session.json`. Electron uses `<userData>/daemon` as the daemon directory.
Standalone daemons default to `~/.deskfleet`; `DESKFLEET_DAEMON_DIRECTORY`
overrides their directory, including history storage. Directories
and files use private permissions. Output is flushed to disk before its offset
is published to viewers. Metadata is replaced atomically, and creation/deletion
use staged directories so incomplete operations cannot break recovery.

History remains until explicit hangup or the natural shell exit that closes an
interactive shell's tab; disconnect, client replacement, daemon restart, Session
archive, and restore do not delete it.
Replay reads bounded chunks from disk
instead of keeping the transcript in daemon memory. Slow viewers continue from
their acknowledged offset without discarding earlier output. An attachment
receives `ready` after consuming the history present when it attached, allowing
live input even if the process continues producing output.

The renderer rebuilds its terminal from the recorded bytes and keeps 5,000
scrollback lines locally. A future **Settings → Terminal → History size** will
choose that window. This client memory limit never truncates the daemon's files.
Each tab shows its connection as an icon, which reconnects a broken view, and
titles itself with the title the running program sets (OSC 0/2), truncated to 40
UTF-16 code units like other generated tab titles, replayed from
history after reattaching; until one is set it is numbered. History is terminal output, including control sequences;
keystrokes that the shell does not echo are not recorded separately.

## Running and validation

Run the central backend and either client, sign in, select a Team, and enroll
the machine. Electron can host its daemon; headless installations run
`mise run daemon:dev`. Open the selected machine's **Remote control → Terminal**
tab and choose **New shell**.
Use the tab bar to switch shells or open another, and its hangup action to close
one explicitly; a shell that exits closes its own tab. Returning to the Terminal
tab attaches to its existing process. A
Session's terminal button opens its bottom panel with shells in that Session's
Worktree, creating a shell automatically when none exists. Hiding and reopening
the panel keeps the existing shells; hanging up its last shell closes the panel.

`mise run check` covers native PTY behavior, daemon lifetime and flow control,
signaling ownership, and renderer input/output. `mise run desktop:smoke-terminal`
runs real Chromium, production preload and IPC handlers, a daemon, and a native
PTY. It checks data-only negotiation, UTF-8 output rendered by xterm, input,
resize, two independent shells, an `icat` image larger than the 1 MiB output
window, image pixels and full history recovered by a fresh Electron process,
the same shell identity, and signaling hangup after the data peer has closed.
Daemon tests additionally cover window bounds and cumulative acknowledgements,
restart recovery, incomplete creation/deletion, and hangup while a PTY write is
blocked. `mise run daemon:smoke` also exercises the bundled image encoder with
no Node executable on `PATH`.

On Linux, `mise run desktop:smoke-native-terminal` loads the native addon inside
Electron's browser main process, where Chromium enforces FD ownership. It checks
PTY input/output, a nonzero command exit, and spawn rejection when an executable's
interpreter is missing. The latter exercises the child error pipe after
`pre_exec`, ensuring exec failures reach the parent. The Linux backend CI job runs
this smoke under Xvfb. The WebRTC terminal smoke above hosts its daemon in the
outer Node process, so it does not exercise Chromium's FD ownership checks.

`mise exec -- node --test apps/daemon/src/control/local-channel.test.ts` verifies Agent
and terminal IPC with WebRTC creation disabled, including input, output, resize,
replay after disconnect, socket ownership, and delivery credit. Remote machines
and Web clients use authenticated central signaling and server-provided STUN/TURN
configuration; Electron's registered local machine uses the direct adapter.
