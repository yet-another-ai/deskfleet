# Files, transfers, and Agent resources

The machine file service supplies the two-pane file transfer panel and files
referenced by Agent Markdown. The panel lives in the machine's **Remote control**
page alongside **Terminal** and **Desktop**, including on headless machines. Both clients
use the same file contracts and transfer queue. The backend authorizes peers and
relays signaling; file contents travel directly over WebRTC, with TURN fallback.
File contents are not synchronized into central conversation history.

Machine-hosted Agents also use the transfer manager through
[built-in MCP tools](scheduled-tasks.md#handing-results-to-another-agent).
Bulk `fileUpload`, `fileDownload`, and `fileCopy` payloads travel over a
delegated WebRTC `files` peer, the same DataChannel path the Remote control UI
uses. The backend authorizes and signals that peer; file contents do not pass
through the control WebSocket or conversation history. Listing and bounded text
reads stay on the authenticated management route. Each host still applies its
own read and operate permissions. The calling daemon coordinates remote copies.
A transfer returns the actual published path and byte counts to the model.
WebRTC setup failure fails the transfer.

## Ownership and access

`FilesService` owns filesystem operations on the executing machine. Its paths
follow that machine's operating system. Listings and stat results canonicalize
ancestor aliases while preserving each entry's displayed name, so self-copy
checks compare actual locations. The selected remote target is identified
by central Team and Machine IDs; the client computer is a separate local
endpoint. The left local pane must never use the selected machine's directory
browser by accident. The local Electron endpoint works independently of the
**Allow this machine to be controlled** preference and does not require local machine enrollment.

The server issues a shared `mux` grant or a legacy `files` peer grant, including
`files:read` and `files:write` actions.
The daemon checks the grant's actor, Team, target Machine, purpose, and lifetime,
then checks the required action on requests and outgoing response chunks.
Listing, stat, Session resource resolution, and reads require `files:read`;
destination creation, writes, completion, and cancellation require `files:write`.
Paths and channel labels do not grant authority. File access uses the daemon's
OS user permissions; Session association supplies path context, not a separate
filesystem sandbox.

File endpoints and their logical streams have their own lifetime. When the
client, backend, and daemon support `fixed4-v1`, they share the machine's Mux
peer with Agent and terminal streams; otherwise they retain a separate files
peer. Closing a file stream leaves sibling streams running. Switching tools,
navigating to another page, changing
the selected machine, or disconnecting a desktop stream does not cancel the
queue. A functioning peer survives signaling loss under its existing grant.
Revocation, account changes, peer closure, or the grant's maximum 24-hour lifetime
end access and close the endpoint's unfinished writes. A later request may obtain
a new peer; pending writes are not automatically replayed on it.

Electron's main process owns its transfer manager, native WebRTC peers, local
filesystem endpoint, and narrow preload API. Each renderer document has a separate
queue and receives only its own transfer events. Transfers continue when its window
is hidden and while the application stays in the tray. Full document navigation,
renderer destruction/crash, account changes, and application quit revoke its local
grants and close its queue. Hash-route changes and switching views keep it alive.
The Web client owns its manager at page/account scope,
outside the selected machine's Vue/Pinia scope. Leaving that browser page ends
its transfers. The queue is not persisted or resumed across application restarts.

The desktop transfer mini window is a separate frameless, always-on-top
Electron `BrowserWindow`, not a component in the main renderer. It loads its
own `transfer-mini.html` document with a narrow preload and dedicated
`deskfleet:transfer-mini` IPC channel; it receives no main-renderer bridge,
filesystem grant, account token, or files API. The main process mirrors the
hosting main window document's `WindowFiles` snapshots into it and forwards its
cancel and retry requests to that same manager, so the host document remains
the single queue owner. Opening it from the **File transfer** panel associates
it with the requesting window; host navigation, crash, account change, or close
closes it. Closing or collapsing the mini window leaves transfers running and
does not create a second queue. Its window position is remembered per device;
the queue itself is not persisted.

The shared file panel snapshots source and destination locations, including their
nested targets, into plain objects before enqueueing. Vue reactive proxies cannot
cross Electron's context bridge or the browser transfer queue's structured clone;
the snapshots retain each location's paths and local access grant or machine IDs.

## Electron local file access

The local pane opens the OS user's home directory immediately. Desktop transfers
use the hosting process's OS file access, including Full Disk Access granted during
setup on macOS. **Choose folder** navigates to another directory; it does not grant
access or restrict subsequent browsing to that folder. Parent, home, and filesystem
root navigation remain available, subject to OS permissions.

On the first local browse or transfer request, the main process creates an opaque
filesystem grant bound to the requesting window document and current account epoch. Local
listings carry it through browsing and transfer selection; the queue retains it for
recursive reads, destination creation, and retries. Requests without an explicit
grant use that document's default grant. Forged, cross-window, and revoked grants
fail before filesystem access. These grants track access lifetime rather than
adding a separate user authorization step.

Windows drive-relative paths, device namespaces, alternate data streams, and
ambiguous trailing-dot/space names are rejected; ordinary absolute drive and UNC
paths retain their filesystem meaning.

Saving new files does not authorize replacement. Every local `replace` attempt
requires a native confirmation displaying the exact destination, including retries;
the endpoint rechecks the grant after that dialog. A folder replacement still replaces
the complete item. Revocation also prevents pending selection/confirmation dialogs
from continuing access after their document or account has ended.

Local Agent previews load automatically. Main resolves the Session's captured
first directory and its daemon-managed `<machine directory>/session-attachments/<sessionId>/`
directory through its daemon connection on the first resource request and
retains a read-only grant bound to that Session and the current window/account.
Absolute references, file URLs, and relative paths must stay within those roots; the renderer
cannot supply the captured root. The endpoint checks path containment and rejects
symlink and junction escapes for these Session grants. These path checks are not a
race-safe filesystem sandbox against another local process replacing entries
between validation and Node's path-based I/O. There is no per-Session preview button
or consent dialog. Operating-system file permissions are handled when creating the
daemon.
Downloading those resources selects a separate writable destination.
Remote file peers and explicitly authorized daemon terminal operations retain their
OS-user authority; Session roots do not globally restrict daemon filesystem access.

## Protocol and transfer behavior

The reliable ordered files stream carries length-prefixed JSON metadata followed
by raw binary file bytes. It uses the shared Mux bulk lane or the legacy
`deskfleet-files` DataChannel. File operations carry at most
127 KiB; this reserves 1 KiB for ordinary frame metadata so a full read or write
fits two wire messages instead of leaving a tiny third message. Larger metadata
still uses the same fragmentation. File wire fragments are at most 65,468 bytes
(four full 16 KiB Mux data frames, avoiding trailing runt frames)
and respect a smaller negotiated transport limit. Mux divides those fragments
into frames of at most 16 KiB, including its header, with per-stream credits and
fair scheduling: interactive Agent and terminal streams retain a 128 KiB window,
while `files` streams negotiate an 8 MiB window on `open`/`opened` (falling back
to 128 KiB with older peers) and coalesce queued credit updates on
the control lane. While a terminal is actively sending the sender limits each
Agent and file stream to 65 KiB of unacknowledged frame credit. This admits a
full 64 KiB message in four full-size frames and a final frame charged
1 KiB of credit. Oversized messages fail before enqueue. This keeps SCTP
from queueing megabytes ahead of input. Existing queued bytes drain normally.
An attached but idle terminal leaves the negotiated windows available; typing
re-applies the shared-window cap, and 100 ms without terminal sends releases
it again. Closing the last terminal also restores the negotiated window in
both directions.
Browser Mux peers keep interactive lane send buffers at
16 KiB / 32 KiB low/high water and give the bulk lane (and legacy `deskfleet-files`
DataChannel) 4 MiB / 8 MiB low/high water. These are application message sizes, not UDP packet sizes;
WebRTC owns SCTP/DTLS fragmentation. See [remote WebRTC transport](architecture.md#remote-webrtc-transport)
for shared peer ownership and capability selection.
Metadata frames have an 8 MiB limit. Each peer allows 580 pending requests,
leaving 64 slots beyond the bulk transfer window for control operations, with at
most 64 MiB of pending request payload and 8 MiB of
pending request metadata. Encoded request and response queues allow 72 MiB,
including metadata; transport sends retain their existing backpressure limits.
The RPC idle timeout is 60 seconds without send or receive progress, so a large
window can drain normally on slower links without an absolute request deadline.
The provisional protocol remains version 1.

Bulk file copies pipeline up to 516 chunks across source
reads and destination writes. Folder transfers scan up to 16 directories in
parallel while preserving deterministic manifest order, create destination
directories by depth (up to 16 per level), and copy up to 8 files concurrently
within that shared 516-chunk (64 MiB) payload budget. Whole-file previews pipeline
up to 16 read chunks per file. Writes enter the channel in offset order without
waiting for each preceding acknowledgement, so network round trips overlap with
disk work. The slot count is derived from a fixed 64 MiB file-content budget, so
larger operations do not increase the in-flight payload limit. This is a payload
budget; protocol copies and other buffers add to process memory. Only acknowledged
bytes advance progress. File completion waits for
all outstanding operations. The first failed directory listing or file operation
stops new work across that folder immediately, even while another read or write
is pending. On failure or cancellation, the RPC queue drops unsent listings
and file chunks for that transfer. Frames already started finish on the ordered
stream so unrelated operations can continue. Retry waits for outstanding
operations and cleanup to settle.
Native and browser receivers serialize each upload's mutations; browser
abort bypasses that queue to interrupt publication and reject pending writes.

The endpoint operations are `list`, `stat`, `resolve`, `openRead`, `read`,
`closeRead`, `begin`, `mkdir`, `write`, `finish`, `commit`, and `abort`.
`begin` accepts exactly one destination target: a `directory`, a `sessionId`
targeting `<machine directory>/session-attachments/<sessionId>/`, or a UUID
`draftId` targeting `<machine directory>/session-attachments/.drafts/<draftId>/`
for pre-Session composer file attachments (adopted into `session-attachments/<sessionId>/`
on `_deskfleet/input/submit`). Composer attachment uploads reuse the same
516-chunk write pipeline with acknowledged-byte progress reporting and
`AbortSignal` cancellation (`abort`). An upload's paths are relative to its
selected root: the empty path names a root file or directory, and slash-separated
paths name descendants. Absolute paths, traversal segments, backslashes, and
alternate-stream colons are rejected in upload paths. Reads and writes check
chunk sizes and offsets; writes are sequential. Source size and modification
time detect changes while copying.

Electron keeps the composer's `AbortSignal` in the renderer. Its context bridge
passes an opaque upload request ID, file bytes, and a progress callback; cancellation
uses that ID to abort the main process's own controller. Native `AbortSignal`
objects do not cross the isolated preload boundary. Upload startup failures,
including synchronous bridge errors, enter the composer's retryable error state.

Bulk copies and resource previews open one source read session per file. The
native endpoint retains its file handle; each read validates the path's file
identity, size, and modification time before returning bytes. `closeRead`
validates once more and closes the handle, including when validation fails.
The client drains outstanding reads and writes before closing the read session;
only successful final validation allows destination finish/commit. Cancellation,
failure, and peer closure release retained handles. Each endpoint permits at most
32 active source sessions. Browser sessions retain the selected file handle and
check its size and modification time; Electron still checks path authorization
for each read. Standalone reads without a session open and release their own handle.

All native WebRTC peers request a 4 MiB UDP receive buffer when each socket is
wrapped, including after ICE rebinding. The runtime keeps larger existing buffers
and accepts OS limits without changing system-wide settings. Native DataChannels
enforce an 8 MiB buffered-send budget, SCTP advertises an 8 MiB receive window,
and inbound DataChannel reads gate at 2,048 queued frames inside the 4,096-event
peer queue so bulk bursts apply SCTP backpressure without dropping signaling events. Native
file transports pass Buffer views over owned wire frames; NAPI takes one snapshot
on the JavaScript thread before dispatching asynchronous work. Rust then transfers
owned storage into the channel and back into Node buffers where possible. Shared
storage and hosts that forbid external buffers, such as Electron, retain the
required copy instead of borrowing mutable JavaScript memory across threads.

Each selected root file or folder is one queue item. A folder's internal manifest
includes its descendants and empty directories, but the UI never expands it
into individual file rows. Preparing a folder discovers its total byte count;
the active item then displays aggregate progress and a smoothed transfer speed.
The queue processes one item at a time. Cancel stops that item and cleans its
owned unfinished staging; retry starts the selected root again.

The default conflict policy is `ask`: an existing destination stops the item for
a user choice. `skip` leaves the existing item intact. `rename` selects an unused
sibling name. `replace` explicitly replaces the complete root item, including an
existing folder and all its previous children; it is not a directory merge or
synchronization operation.

Native filesystem destinations stage the complete root beneath a private
`.deskfleet-transfer-*` directory on the destination filesystem. Every file must
finish before commit. File publication uses an exclusive hard-link operation;
this requires hard-link support on the destination filesystem. Directory
publication uses platform-specific rename/reservation behavior so
`ask` and `rename` do not silently overwrite another concurrent transfer.
Explicit replacement retains the old root in staging until publication succeeds
and restores it if publication fails. If restoration also fails, that recovery
directory is retained outside automatic cleanup and its path is reported in the
transfer error. Normal cancellation and endpoint closure
remove only staging owned by that endpoint. Cleanup never recursively deletes an
uncommitted public destination reservation.

Transfers copy regular file contents and directory structure. They do not retain
source modification times, executable bits, ownership, or extended metadata.
Native staged files are created with mode `0600`. Single file symbolic links are
read as their target's contents; links themselves are not recreated. Directory
symbolic links and special files are unsupported. Recursive transfer scans use
strict listings: an unsupported or inaccessible child fails the item instead of
silently reporting an incomplete folder as transferred. Interactive browsing may
omit unsupported or inaccessible entries.

## Mobile local folders

The Capacitor Android and iOS clients inject a native local file endpoint into
the shared page/account transfer queue. They use the same remote WebRTC endpoint
and file protocol as Web, while local disk access belongs to the Capacitor bridge.
The local pane initially lists the application's Documents directory, without
requiring a browser directory handle. **Choose folder** opens Android's Storage
Access Framework tree picker or iOS's document folder picker. Cancelling the
picker preserves the current directory.

Android requires the picker result to grant both read and write access, without
requesting broad storage permissions. A selected directory that cannot be read
is not retained as a new root or home directory. iOS uses security-scoped access
for external folders; folders already inside the app's Documents need no extra
security scope.
Each Android folder selection becomes pending before its UI-thread launch is
queued and registers its own activity-result callback. Closing its endpoint clears
the pending selection and unregisters that callback immediately. Queued launches
skip cancelled requests; late results cannot resolve or block a replacement picker.

Displayed paths are labels beneath the app's Documents root or explicitly chosen
native roots. They cannot address arbitrary device paths. Each endpoint has a
unique native session ID and owns its selected roots, open reads and temporary
uploads. Account changes and page disposal close that session, cancel its work,
remove private staging and discard its directory capabilities. iOS balances
security-scoped access; Android uses temporary, non-persisted URI grants whose
OS lifetime remains Android-owned. Selecting a folder without starting a transfer
still establishes ownership that must be released.

The Documents directory and saved files belong to the app installation and remain
available across account changes; resetting an endpoint does not erase local
files or provide per-account filesystem isolation. On iOS, Documents is exposed
through Files and file sharing. Credentials and transfer staging remain outside
Documents. The iOS bridge bundles a FileTimestamp privacy manifest declaring app-container
metadata access (`C617.1`) and metadata access for user-selected folders (`3B52.1`).

## System share menu

The iOS/iPadOS Share Extension copies attachments into `<AppGroup>/DeskFleetShareInbox/<shareId>/`
and appends file entries to the shared App Group `UserDefaults` payload consumed
by `@capgo/capacitor-share-target`. `LocalFilesEndpoint` mounts that inbox
directory directly as a read-only `/@shared` virtual root (keeping internal
staging out of `Documents` and the iOS Files app without a second copy). When
the host app opens or returns to the foreground, the Capacitor adapter validates
each shared entry in place and surfaces it as `/@shared/<shareId>/<name>`.

On Android, `MainActivity` registers `ACTION_SEND` and `ACTION_SEND_MULTIPLE`
intent filters handled by `@capgo/capacitor-share-target`, which stages shared
`content://` streams into `cacheDir/shared_files`. `ShareInbox` atomically moves
validated cache files into `cacheDir/deskfleet_share_inbox/<shareId>/` without a
second copy, and `NativeFilesEndpoint` mounts that inbox as the same private
read-only `/@shared` virtual root.

On HarmonyOS, `EntryAbility` declares `ohos.want.action.sendData` skills with
`general.file` and `general.object` UTDs (`maxFileSupported: 50`) in
`module.json5` and handles both cold (`onCreate`) and warm (`onNewWant`) share
Wants while ignoring replayed recovery/continuation launches. `ShareTargetHandler`
reads shared records through `systemShare.getSharedData`, copies each regular
file once into `cacheDir/deskfleet_share_inbox/<shareId>/` with sanitized,
deduplicated names, and delivers a retained `shareReceived` event through
`DeskFleetBridgePlugin`. `ShareInbox` validates staged files in place without a
second copy, and `OhosLocalFilesEndpoint` mounts that inbox as the same private
read-only `/@shared` virtual root.

On macOS, the sandboxed Finder Share Extension (`DeskFleetShare.appex`, staged
into `Contents/PlugIns` and signed before the main app seal) copies attachments
into a per-share batch directory (`DeskFleetShare-<uuid>/`) under its sandbox
temp container and hands the batch ID to DeskFleet via
`ai.yetanother.deskfleet://share?batch=DeskFleetShare-<uuid>`. The Electron main
process (`IncomingShareController`) validates the batch ID, serves regular
non-symlink files directly from that batch directory without a second copy,
removes the batch directory on discard, and exposes them through the same
`incomingShareApiKey` SDK plugin.

On Windows, the NSIS installer registers a per-user `SendTo` shortcut
(`%APPDATA%\Microsoft\Windows\SendTo\DeskFleet.lnk`) invoking
`deskfleet.exe --share`. Cold starts (`process.argv`) and warm starts
(`second-instance`) validate regular non-symlink paths directly in place with
zero copies and never delete user source files on discard.

On Linux, the DEB, RPM, AUR, and Nix packages install a hidden
`io.github.yet_another_ai.deskfleet.share.desktop` (`Exec=deskfleet --share %F`)
entry for file managers' **Open With** menus plus a KDE Dolphin Service Menu
(`/usr/share/kio/servicemenus/io.github.yet_another_ai.deskfleet.share.desktop`),
feeding into the same zero-copy `--share` CLI handoff.

On all platforms, machine folder transfers and session attachment uploads
stream through `FilesApi` in bounded chunks without buffering entire files in JS
memory. Discarding a share removes its staging directory, and startup sweeps
remove stale directories older than 24 hours.

The share picker is account-scoped and wired through the `incomingShareApiKey`
`injeca` SDK capability so it works before a machine surface is selected. It
splits into two features: **Send to machine** and **Attach to session**. Send to
machine lets the user change Team and choose a machine, then enqueues one root
file per shared attachment to that machine's default folder using the shared
`FileTransferRow` progress and conflict controls. Attach to session shows the
Team's active Sessions in a searchable, expandable machine tree keyed by
`(machineId, sessionId)`; sending uploads each file via streamed
`uploadAttachment` without clearing unrelated session drafts, submits a user
message containing resource links (and an optional note), and discards the
staged share.

Native reads and writes pass bounded chunks through the bridge, encoded as base64
only at that boundary. Incoming files are staged in the application's cache and
must finish before publication. Android copies through native streams because
SAF providers do not expose a common atomic publication operation. An interrupted
copy can leave files already saved in the selected destination, including a
partially replaced file. Cleanup keeps these public files, removes private staging
and reports the partial copy. iOS coordinates provider access, copies into a
private sibling, then moves or replaces the destination. Its cleanup removes the
temporary sibling and preserves the public destination if publication fails.
Existing directories cannot be replaced; keep both is available. Mobile local
transfers do not use the browser's directory picker or OPFS.

Android endpoint coverage runs with the bridge's Gradle unit tests. On macOS,
`mise exec -- node packages/capacitor-bridge/ios/Tests/run.ts` tests the production
Foundation endpoint independently of the viewer XCFramework. The native folder
pickers and external document providers still require device validation.

## Browser local folders

The Web local pane uses an explicit `showDirectoryPicker({ mode: "readwrite" })`
selection and browses only retained directory handles. Displayed paths are
application labels rooted at those handles, not arbitrary OS paths. Directory
selection requires a user gesture and browser support; an unsupported browser
receives an actionable error directing the user to a supported browser or the
desktop app. The current implementation has no ZIP-download or file-input
fallback for the two-pane workflow.

Incoming data is staged in the browser's origin-private filesystem (OPFS), so
available browser storage and quota limit a transfer before it is copied into the
selected directory. The browser does not expose an atomic directory rename
between OPFS and user-selected folders. Commit copies the staged root to the
destination, and a cancelled or interrupted commit can leave files already saved
there. Those files are kept and the error explains this; cleanup removes private
staging rather than deleting a destination another application may have changed.
The browser supports explicit file replacement but rejects replacement of an
existing directory; use rename/keep-both for that case. Browser entry creation
also lacks an exclusive no-clobber primitive, unlike the native endpoint.

## Agent Markdown references

The renderer classifies filesystem references in links, image sources, and ACP
resource links, retaining the trusted executing Machine and Session context.
Absolute paths and `file:` URIs resolve on that machine. Relative paths resolve
against the Session's captured first directory, including archived Sessions whose
working context remains available. Editing Workspace directories later does not
retarget those references. Link fragments and trailing `:line[:column]` editor
locations are removed before URI decoding; encoded filename characters remain
part of the path. In a Session view, clicking a resource link opens a right-side
preview tab or mobile preview view. A dialog opens when preview tabs are
unavailable. The view resolves workspace authorization and file type before
rendering. The shared previewer handles supported image, audio, video, 3D model,
CSV, PDF, and modern Office files. Directories open in a file browser, while text
files and links with line references open as source. Text previews use the shared Shiki highlighter
for recognized filenames, with the same light/dark colors as Markdown code blocks.
Unknown languages, files over 200,000 characters, and highlighting failures retain
plain text. Highlighting preserves source text, line endings, and blank lines.
Text previews highlight the whole line for
`:line[:column]` and `#Lline` locations, or all lines in an ordered
`#Lstart-Lend` range, and scroll to the first requested line. Encoded location
separators remain filename characters. Invalid or unavailable line numbers do
not select another line.
HTML `.html` and `.htm` files open in the syntax-highlighted source view first
and offer a toggle into a sandboxed `<iframe :src="\`\${BASE_URL}html-preview.html\`">`
preview (`sandbox="allow-scripts allow-forms"`, without `allow-same-origin`)
emitted by the shared `htmlPreviewAsset()` Vite plugin. Updates render inside an
inner sandboxed `#stage` iframe navigated to opaque-origin Blob documents in its
own policy container, revoking each Blob URL immediately on load or replacement
while allowing inline scripts to run without inheriting the host renderer's
`script-src` policy.
Other authorized files can be opened locally or downloaded from that tab or dialog.

On desktop, clicking an inline image opens it over the conversation. **Back to
conversation** or Escape closes the focused preview at the current reading
position, including while the image is loading. **Locate original message**
scrolls to the message containing the preview.

Markdown `.md` and `.markdown` files open in the rendered preview first and offer a
source toggle. Line locations (`#Lline`, `#Lstart-Lend`, and trailing
`:line[:column]`) still open the highlighted source view. Switching lenses and
turning the split layout on or off restores the block at the top of the view, so
readers do not return to the start of the document. Tabs, focus views, separate
windows, and inline Markdown cards switch to the split layout automatically when
the viewer is at least 640 px wide, and the toolbar can pin both lenses at any
width. Dialogs keep one lens at a time. Both lenses follow each other's scroll
position while split.

Tab and inline Markdown previews also accept block comments. Inline Markdown
accepts them from either lens, while a tab keeps line comments in its source
lens. Hovering a rendered block shows a gutter control that selects the block;
dragging selects consecutive blocks. A block
comment quotes the block's source lines in the same `@@ path (Lstart-Lend) @@`
form as a source line comment, so the Agent receives the Markdown the file actually
contains. The source lens highlights the matching lines. Block targets are built
from the parser's top-level block map and verified against the rendered node order;
when the two cannot be aligned, only headings remain selectable instead of risking
a comment on the wrong block.

Messages render Markdown content inline. A fenced Markdown document, including a
fence whose info string names a `.md` file, an embedded Markdown resource, and a
Markdown `resource_link` all use the same document card with the Source and
Preview lenses, capped to the reading column. Other pasted text keeps its
collapsible raw card, and non-Markdown links keep their link card.

CSV previews decode UTF-8, UTF-16 (with BOM), and locale-hinted GB18030/GBK,
Shift_JIS, or Windows-1252 files into a read-only, scrollable table with a
one-click encoding switcher for raw byte sources, using the first record as
column headers when multiple records exist and rendering single-record files as
a data row. The preview shows up to 200 records and 50 columns and
indicates when it shows part of the file.

The PDF preview plugin registers with the Preview SDK and lazy-loads PDF.js
to render one page at a time at the width of the preview, with toolbar and
debounced `Ctrl`/`Cmd`+wheel zoom controls and direct page-number jump
navigation.
Readers can move between pages, and screen readers can access text extracted
from the current page. Password-protected files prompt the reader to open them
in an external PDF reader. The worker, character maps, fallback fonts, color
profiles, and image decoders ship with the client.

Word `.docx`, Excel `.xlsx`, and PowerPoint `.pptx` previews use
`@silurus/ooxml` to parse the loaded bytes locally with bundled WASM and
render them in the client. Word pages and slides use a scrolling viewer; Excel
includes worksheet tabs. The previews are read-only. Spreadsheet formulas display
their saved cached results without recalculation, and PowerPoint animation
playback is not provided. Complex layouts and unavailable fonts can differ from
Office. Legacy `.doc`, `.xls`, and `.ppt` files use the Open or Download action.
The viewers disable Google Fonts, external hyperlink interaction, and embedded
media playback. Electron permits same-origin WASM fetches, in-memory Blob/data
previews, and bundled Blob Workers through its renderer CSP; other network origins
still require the existing explicit configuration. Parsing receives a copy of the file bytes so
Worker transfers cannot detach the bytes retained for downloading.

Codex `:codex-file-citation{path="..." purpose="output"}` markers render as
filename links through the same resource path. The quoted path is parsed before
Markdown typography and formatting can alter it; the marker cannot select a
different Team, Machine, or Session. Code examples and escaped markers stay
literal, and incomplete streamed markers become links only after they close.

Markdown embeds such as `![Clip](./clip.mp4)` use the shared previewer for
supported image, audio, video, 3D model, CSV, PDF, and Office MIME types. The file
client assigns media MIME types from filename extensions. Playback also requires
browser codec support. Raw HTML `<video>` tags remain escaped.
BMP uses `image/bmp`; ICO uses `image/vnd.microsoft.icon`, with the legacy
`image/x-icon` type also accepted for previews.

For machine audio and video, the viewer requests a temporary URL from
`FilesApi.openMedia`. The file manager resolves the original Session request
on its Team and Machine endpoint and keeps the path, size and modification time
behind an opaque ID. The player can request metadata and seek without waiting
for a complete download. The same ID serves `HEAD`, sequential `GET`, and
single byte ranges with `206` and `Content-Range`. Unsatisfiable ranges return
`416`. Responses use `no-store`. The player decides which ranges to fetch and
can still read sequentially, depending on the file's index and browser
buffering. Long open-ended ranges start with two individual 64 KiB reads
to limit overfetch during metadata probes. Sustained playback pipelines up
to four 127 KiB chunks per response, with at most 16 media reads outstanding
across a document's manager.
Each read uses the existing authenticated file RPC with the original timestamp
and a temporary read handle, so a paused player holds no open file. Cancelling
a response stops further reads and discards unsent requests. Closing or
replacing the viewer revokes the URL and cancels its streams.

Electron main serves `deskfleet-media` only for media requests from the owning
renderer document. The Web app registers a service worker on demand in secure
contexts. It routes virtual media requests to the requesting tab and receives
a transferable response stream. Account changes and document teardown revoke
the manager's URLs. A separate window resolves its own URL from the original
file request. Neither adapter needs a network file server.

Whole-file previews use `readResource` and typed Blob URLs released when the
view changes or closes. This includes the fallback for browsers without service
workers or transferable streams. Remote whole-file reads are capped at 16 MiB.
Browsers without a directory picker use whole-file previews up to that limit
so users can still download the buffered file. They can stream larger media
when supported, but saving it requires directory access.
Electron removes this size cap for this computer's files. Main determines locality
from the active server and the configured, non-revoked Team/Machine registration.
A machine-scoped request retains its existing authenticated endpoint. The renderer
cannot opt out of the remote limit.

For authorized local files, the actions are **Open** and **Show in Finder**
(**Show in File Explorer** on Windows, **Show in File Manager** on Linux) instead
of **Download**. Main resolves the Session resource again, checks that its target
is still local, and opens the canonical file path in the default application or
reveals it in the system file manager. Both remain available when the format
cannot be previewed, and neither copies the file or enqueues a transfer.

**Download** on a streamed player queues a normal file transfer from the
original resource request. For whole-file previews it saves the bytes already
loaded, including attachments and unsupported file formats. Web browsers and
Electron use a download link for those bytes.
On iOS and Android, the native folder picker selects the destination. HarmonyOS
uses the app's Documents folder. The mobile file endpoint stages and commits the
bytes in bounded chunks, keeping both files on a name conflict. A successful
save triggers haptic feedback where supported. Cancelling the picker skips the
write. The WebView reads inline data and Blob URLs locally and hands direct
HTTP(S) links to the system browser.

If the file resolves but playback fails, local actions and buffered downloads
remain available. When there are no buffered bytes, **Download** selects a
local destination for a normal transfer queue item. The preview
shows that download's progress, errors, and choices to replace, keep both files,
or skip an existing destination. The transfer rechecks file access through the
same scoped file endpoint. Media loading failures retain a visible retry action.
Inline, focused, tab, and separate-window previews retain the original resource
request's Team, Machine, Session, and URI. Local directory grants belong to one
renderer document and are not serialized into another window's URL.

The daemon resolves filesystem references only. It does not proxy HTTP URLs,
remote `localhost` services, arbitrary network resources, or port-forwarded web
previews. References read the file currently present on the machine; they are not
immutable attachments or historical snapshots. The target must be reachable and
the file must still exist. No new central blob store or automatic artifact
snapshot policy is introduced.

## Implementation and validation

- `apps/daemon/src/files/` owns machine filesystem behavior: `service.ts`,
  `uploads.ts`, and `paths.ts` implement reads and staging, and `channel.ts`
  binds the wire protocol to authorized peer access.
- `packages/client/src/files-rpc.ts` and `files-signaling.ts` own common remote
  requests and peer lifetime; `file-transfers.ts` owns queue behavior.
- `packages/client/src/file-media.ts` maps player ranges to file reads.
  `apps/desktop/src/main/core/files-media.ts` scopes the Electron protocol.
  `packages/client/src/browser-media.ts` and `apps/web/src/deskfleet-media-worker.ts`
  bridge the Web player to its owning page.
- `apps/desktop/src/main/core/files.ts`, `files-controller.ts`, and `files-grants.ts` own
  the Electron host, window/account lifetime, and local capability checks, while
  `packages/client/src/browser-files.ts` owns browser directory handles and OPFS.
- Shared files components and Agent Markdown/resource components live under
  `packages/components/src/components/`.

Focused tests cover binary framing, default local browsing and transfers without
folder selection, grant checks and revocation, captured Session paths, empty
files/directories, traversal rejection, conflict choices, concurrent
native commits, cancellation cleanup, queue aggregation, and renderer resources.
Run daemon tests with `mise exec -- node --test apps/daemon/src/files-*.test.ts
apps/daemon/src/peers/authorized-peers.test.ts`; shared client/UI tests use
`mise exec -- pnpm --filter @deskfleet/desktop test`.

`mise run files:benchmark` measures native WebRTC uploads and downloads after the
connection is established, verifies each destination with SHA-256, and reports
per-round rates and medians. For a larger sample after building the addon, use
`mise exec -- node scripts/benchmark-files.ts --size-mib 256 --rounds 3`.
Measurements include queueing through destination commit; data generation,
connection setup, and hash verification are excluded. Run one benchmark at a
time and compare the same native build profile; real network rates also depend
on both machines and the network between them. Unit tests cover bounded overlap,
ordered writes, and failure/cancellation behavior.

For transport isolation, run `mise exec -- node scripts/benchmark-webrtc.ts
--size-mib 32 --rounds 3`. This connects two native peers on the same host,
exchanges SDP and host ICE candidates directly without STUN/TURN, and measures
delivery in both directions without filesystem or file RPC work. Timing includes
copying received messages into a preallocated buffer; allocation and SHA-256
verification are excluded. JSON output records throughput, process CPU,
event-loop delay, send-call latency, and backpressure retries. `--chunk-kib`,
`--window`, and `--retry-ms` allow controlled comparisons; the window limits
outstanding send calls, not the transport's internal buffering.

`files:benchmark` builds a debug addon. For optimized measurements, explicitly
run `mise run native:release`, then invoke either benchmark script directly so
the task does not rebuild debug. Both scripts accept `--addon /absolute/path`
to select a separately built native addon without replacing the installed one.
The file harness also accepts `--transport mux|legacy|direct` (`native` aliases
`mux`) to compare Mux, legacy DataChannel, and WebRTC-bypassed runs, `--rtt-ms`
to inject symmetric simulated latency, `--terminal-scenario none|silent|typing|closed|compare`
to keep Agent history load constant while comparing those terminal states
(including the first input round trip after an idle period for `typing`), and
`--profile` to include process, filesystem RPC, and native send metrics. RPC
latency includes time in the endpoint's serialized queue; it is not a measure
of disk service time alone.

### Linux TURN and Mux gates

Use the backend CI coturn fixture with its temporary
`DESKFLEET_TEST_TURN_USERNAME` and `DESKFLEET_TEST_TURN_PASSWORD`. Set
`DESKFLEET_TEST_TURN_URL` to `turn:127.0.0.1:3478?transport=udp` and run

```sh
mise exec -- node scripts/benchmark-webrtc.ts --gate --size-mib 4 --rounds 1
mise exec -- node scripts/benchmark-files.ts --gate --size-mib 1 --rounds 1
```

Both gates require relay-only ICE and compare open files and sockets in
`/proc/self/fd` before setup and after cleanup. The raw DataChannel gate
bounds outstanding data to 64 KiB to avoid overflowing local UDP buffers.
Each direction must sustain at least 0.5 MiB/s with p99 receive gaps below
250 ms. A second reliable DataChannel carries protobuf desktop input every
16 ms during the same transfer. The production daemon input channel decodes
and orders each packet. A recording sink replaces OS injection. The p99
input receive gap and delivery latency must each stay below 250 ms.

The file gate puts a UDP proxy between the daemon peer and coturn. After
stream setup, each direction has a 12 Mbit/s cap, 200 ms queue, up to 40 ms
of burst jitter and 1% packet loss. Use `--loss-percent 1` through
`--loss-percent 5` and `--seed 1051` to vary the fault profile. The seed
controls packet decisions. Native scheduling and retransmissions can change
the number and timing of packets.

Uploads and downloads share a single `fixed4-v1` connection with repeated
256 KiB ACP history replies and 16 ms terminal input requests. The journal
and PTY use fixtures. The channel codecs, Mux credit, native transport and
filesystem transfers run in process. Each direction requires at least
0.025 MiB/s, history progress, 20 terminal replies during transfer, p99
terminal receive gaps below 1 s, and all input acknowledgements within 5 s.
The gate checks SHA-256, packet loss and forwarded bytes in both directions,
and rejects staging paths left after peer teardown. Desktop input stays
outside the four Mux lanes. The separate native TURN smoke also exercises
desktop video with input.
