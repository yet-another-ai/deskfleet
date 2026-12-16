// Run with a full checkout. The two published peers must come from Git objects,
// including their native serializers and reply parsers, even when HEAD changes.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DesktopInputChannel } from "../apps/daemon/src/desktop/input.ts"
import { DesktopInputSender } from "../packages/client/src/desktop-input-transport.ts"
import type { DesktopInputMessage } from "../packages/client/src/desktop-input.ts"
import {
  acceptDesktopInput, answerDesktopInput, offerDesktopInput, selectDesktopInput,
  type DesktopInputProtocol,
} from "../packages/protocol/src/desktop-input.ts"

const releases = {
  "0.33.0": "8c39214444e3d0b542781bdfca65896ebc45669f",
  "0.34.0": "252f77e8b33f9091f0e3834fb4f956880a2a2c79",
}
type Release = keyof typeof releases
type Version = Release | "current"
type Packet = [label: string, payload: string | Uint8Array]
const root = join(import.meta.dirname, "..")
const directory = mkdtempSync(join(tmpdir(), "deskfleet-input-"))
const input = "deskfleet-input"
const events: DesktopInputMessage[] = [
  { type: "pointerMove", x: 0.25, y: 0.5 },
  { type: "pointerButton", button: 0, pressed: true, x: 0.5, y: 0.75 },
  { type: "pointerButton", button: 0, pressed: false, x: 0.5, y: 0.75 },
  { type: "wheel", deltaX: -3, deltaY: 12 },
  { type: "clipboard", text: "copy é\n桌面" },
  { type: "key", code: "ControlLeft", pressed: true, repeat: false },
  { type: "key", code: "KeyV", pressed: true, repeat: false },
  { type: "releaseAll" },
  { type: "secureAttention" },
]

function source(version: Release, path: string) {
  return execFileSync("git", ["--no-replace-objects", "show", `${releases[version]}:${path}`], {
    cwd: root, encoding: "utf8", windowsHide: true,
  })
}

function inputEvent(lib: string) {
  // Isolate the actual Serde enum from platform-specific input injection.
  const start = lib.lastIndexOf("#[derive", lib.indexOf("pub enum InputEvent"))
  const end = lib.indexOf("impl InputEvent")
  assert(start >= 0 && end > start)
  return lib.slice(start, end)
}

function stage(version: Release, suffix: string) {
  const save = (file: string, contents: string) => writeFileSync(join(directory, file), contents)
  save(`wire${suffix}.rs`, source(version, "crates/desktop-viewer/src/input_wire.rs"))
  save(`reply${suffix}.rs`, source(version, "crates/desktop-viewer/src/input_reply.rs"))

  // Only redirect imports. Both runtime dependencies are from the same release.
  save(`control${suffix}.ts`, source(version, "packages/protocol/src/control.ts"))
  save(`client${suffix}.ts`, source(version, "packages/client/src/desktop-input.ts"))
  save(`host${suffix}.ts`, source(version, "apps/daemon/src/desktop/input.ts")
    .replace('"@deskfleet/protocol/control"', `"./control${suffix}.ts"`)
    .replace('"@deskfleet/client/desktop-input"', `"./client${suffix}.ts"`))
  return inputEvent(source(version, "crates/input/src/lib.rs"))
}

function native(mode: "encode" | "validate", data: unknown) {
  return execFileSync("cargo", ["run", "--quiet", "--manifest-path", join(directory, "Cargo.toml"), "--", mode], {
    cwd: root, input: JSON.stringify(data), encoding: "utf8", windowsHide: true,
    env: { ...process.env, CARGO_TARGET_DIR: join(directory, "target") },
  })
}

function currentPackets(profile: DesktopInputProtocol) {
  const packets: Packet[] = []
  const labels = profile === "json-single" ? [input] : [input, "deskfleet-clipboard", "deskfleet-pointer"]
  const channels = new Map(labels.map(label => [label, {
    readyState: "open" as const, bufferedAmount: 0,
    send(payload: string | Uint8Array) { packets.push([label, payload]) },
  }]))
  const sender = new DesktopInputSender(channels, profile)
  for (const event of events) assert.equal(sender.send(event), true)
  return packets
}

const injections: [Version, string][] = []
const responses: [Version, string][] = []

async function exercise(viewer: Version, host: Version, Host: typeof DesktopInputChannel, releasedPackets?: Packet[]) {
  const binary = viewer === "current" && host === "current"
  const single = viewer === "0.33.0" || host === "0.33.0"
  console.log(`Viewer ${viewer} -> daemon ${host} (${binary ? "protobuf" : single ? "single JSON" : "split JSON"})`)
  // Released peers neither offer nor answer the desktop input SDP extension.
  const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
  const offer = viewer === "current" ? offerDesktopInput(sdp) : sdp
  const profile = host === "current" ? acceptDesktopInput(offer) : undefined
  assert.equal(profile, binary ? "protobuf-v1" : undefined)
  const answer = profile ? answerDesktopInput(sdp, profile) : sdp
  const packets = releasedPackets ?? currentPackets(await selectDesktopInput(answer, async () => host))

  const injected: string[] = [], replies: string[] = []
  const selected: boolean[] = []
  const channel = new Host({
    selectDesktopInputChannels(split) { selected.push(split) },
    async sendText(label, text) { assert.equal(label, input); replies.push(text) },
    async sendDesktopInput(text) { injected.push(text) },
    async setDesktopAudio() {},
    async setDesktopControl() {},
  }, () => {}, () => {}, undefined, profile)
  await channel.started(true)
  await channel.receive({ kind: "dataChannelOpen", label: input })
  assert.equal(packets.length, events.length)
  for (const [label, payload] of packets) {
    const isString = typeof payload === "string"
    assert.equal(isString, !binary)
    await channel.receive({ kind: "data", label, data: Buffer.from(payload), isString })
  }
  const expected = [...events]
  // A split-channel wheel carries the last button position as an ordered barrier.
  if (!single) expected.splice(3, 0, { type: "pointerMove", x: 0.5, y: 0.75 })
  if (host === "current") assert.deepEqual(selected, [!single])
  await channel.receive({ kind: "data", label: input, isString: true,
    data: Buffer.from(JSON.stringify({ type: "configure", requestId: 1, control: true, audio: true })) })
  await channel.receive({ kind: "stateChanged", state: "disconnected" })
  await channel.receive({ kind: "stateChanged", state: "connected" })
  assert.deepEqual(injected.map(text => JSON.parse(text)), [...expected, { type: "releaseAll" }])
  assert.equal(await channel.reportError("stream ended"), true)
  assert.deepEqual(replies.map(text => JSON.parse(text)), [
    { type: "ready" },
    { type: "configured", requestId: 1, control: true, audio: true },
    ...(single ? [] : [{ type: "resetInput" }]),
    { type: "error", error: "stream ended" },
  ])
  channel.close()
  for (const text of injected) injections.push([host, text])
  for (const text of replies) responses.push([viewer, text])
}

try {
  const event = stage("0.33.0", "33")
  assert.equal(stage("0.34.0", "34"), event, "the two releases must share the same native injection enum")
  writeFileSync(join(directory, "input_event.rs"), event)
  writeFileSync(join(directory, "current_event.rs"), inputEvent(readFileSync(join(root, "crates/input/src/lib.rs"), "utf8")))
  copyFileSync(join(root, "crates/desktop-viewer/src/input_reply.rs"), join(directory, "reply_current.rs"))
  copyFileSync(join(import.meta.dirname, "fixtures/desktop-input-compatibility.rs"), join(directory, "main.rs"))
  // Seed the isolated probe with the workspace's locked Rust dependency versions.
  copyFileSync(join(root, "Cargo.lock"), join(directory, "Cargo.lock"))
  writeFileSync(join(directory, "Cargo.toml"), `[workspace]
[package]
name = "desktop-input-compatibility"
version = "0.0.0"
edition = "2024"
[[bin]]
name = "probe"
path = "main.rs"
[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["rt", "macros"] }
`)
  const [single, split] = JSON.parse(native("encode", events)) as [Packet[], Packet[]]
  const pairs = [["0.33.0", "host33.ts", single], ["0.34.0", "host34.ts", split]] as const
  for (const [version, file, packets] of pairs) {
    const releasedHost = (await import(pathToFileURL(join(directory, file)).href)).DesktopInputChannel
    await exercise(version, version, releasedHost, packets)
    await exercise("current", version, releasedHost)
  }
  for (const [version, , packets] of pairs) await exercise(version, "current", DesktopInputChannel, packets)
  await exercise("current", "current", DesktopInputChannel)
  native("validate", [injections, responses])
  console.log("All seven input paths passed native event and viewer reply parsing.")
} finally {
  rmSync(directory, { recursive: true, force: true })
}
