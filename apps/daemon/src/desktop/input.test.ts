import assert from "node:assert/strict"
import test from "node:test"
import { DesktopInputChannel, DESKTOP_INPUT_CHANNEL } from "./input.ts"
import { encodeDesktopInput, type DesktopInputProtocol } from "@deskfleet/protocol/desktop-input"

function fixture(protocol: DesktopInputProtocol | "auto" = "json-split") {
  const input: string[] = [], output: string[] = []
  const settings: { audio?: boolean; control?: boolean }[] = []
  let allowed = true, controlAllowed = true
  const peer = {
    sendText: async (label, text) => { assert.equal(label, DESKTOP_INPUT_CHANNEL); output.push(text) },
    sendDesktopInput: async text => { input.push(text) },
    selectDesktopInputChannels: (_split: boolean) => {},
    setDesktopAudio: async (audio: boolean) => { settings.push({ audio }) },
    setDesktopControl: async (control: boolean) => { settings.push({ control }) },
  } satisfies ConstructorParameters<typeof DesktopInputChannel>[0]
  const authorize = () => { if (!allowed) throw new Error("revoked") }
  const channel = new DesktopInputChannel(peer, authorize, () => {
    authorize()
    if (!controlAllowed) throw new Error("control denied")
  }, undefined, protocol === "auto" ? undefined : protocol)
  let epoch = 0, clipboardSequence = 0
  const data = (text: string, isString = true) => {
    let label = DESKTOP_INPUT_CHANNEL
    try {
      const event = JSON.parse(text) as { type?: string }
      if (event.type === "clipboard") { label = "deskfleet-clipboard"; text = JSON.stringify({ ...event, epoch, sequence: ++clipboardSequence }) }
      else if (event.type && event.type !== "configure") text = JSON.stringify({ type: "input", epoch: ++epoch, event })
    } catch { /* Keep malformed payloads for the validation tests. */ }
    return channel.receive({ kind: "data", label, data: Buffer.from(text), isString })
  }
  const configure = (requestId: number, audio: boolean, control: boolean) => data(JSON.stringify({ type: "configure", requestId, audio, control }))
  return { channel, peer, input, output, settings, data, configure, revoke() { allowed = false }, denyControl() { controlAllowed = false } }
}

test("input is ready only after both capture control and its channel are ready", async () => {
  for (const first of ["channel", "capture"]) {
    const f = fixture()
    const open = () => f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
    await (first === "channel" ? open() : f.channel.started(true))
    assert.deepEqual(f.output, [])
    await (first === "channel" ? f.channel.started(true) : open())
    assert.deepEqual(f.output, ['{"type":"ready"}'])
    await f.data('{"type":"key","code":"KeyA","pressed":true,"repeat":false}')
    await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
    assert.deepEqual(f.input, ['{"type":"key","code":"KeyA","pressed":true,"repeat":false}', '{"type":"releaseAll"}'])
  }
})

test("view-only, revoked, malformed and closed channels cannot inject input", async () => {
  const f = fixture()
  await assert.rejects(f.data('{}'), /not enabled/)
  await f.channel.started(true)
  await assert.rejects(f.data('{}', false), /Invalid/)
  await assert.rejects(f.data(' '.repeat(4097)), /Invalid/)
  await f.data(JSON.stringify({ type: "key", code: "x".repeat(4100), pressed: true }))
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "inputError", error: "Invalid desktop input message" })
  const largeClipboard = JSON.stringify({ type: "clipboard", text: "a".repeat(8192) })
  await f.data(largeClipboard)
  assert.deepEqual(f.input, [largeClipboard])
  f.input.length = 0
  await assert.rejects(f.data(JSON.stringify({ type: "clipboard", text: "a".repeat(66_000) })), /Invalid/)
  f.revoke()
  await assert.rejects(f.data('{}'), /revoked/)
  f.channel.close()
  await f.data('{}')
  assert.deepEqual(f.input, [])
})

for (const split of [false, true]) {
  test(`released ${split ? "split" : "single"} JSON viewers release before first enabling control`, async () => {
    const f = fixture("auto")
    const modes: boolean[] = []
    f.peer.selectDesktopInputChannels = (value: boolean) => { modes.push(value) }
    const packet = (epoch: number, event: object) => receive(f.channel, DESKTOP_INPUT_CHANNEL,
      split ? { type: "input", epoch, event } : event)
    await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
    await f.channel.started(false)
    await packet(1, { type: "releaseAll" })
    const key = { type: "key", code: "KeyA", pressed: true }
    await assert.rejects(packet(2, key), /not enabled/)
    assert.deepEqual(f.input, [])
    await f.configure(1, false, true)
    await packet(2, key)
    assert.deepEqual(f.input.map(text => JSON.parse(text)), [key])
    assert.deepEqual(modes, [split])
    f.denyControl()
    await assert.rejects(packet(3, key), /control denied/)
  })
}

test("binary actions keep the negotiated lane, epoch and permission checks", async () => {
  const f = fixture("protobuf-v1")
  const move = encodeDesktopInput({ type: "pointerMove", epoch: 0, sequence: 1, x: 0.25, y: 0.75 })
  const packet = (label: string, data: Uint8Array) => f.channel.receive({ kind: "data", label, data: Buffer.from(data), isString: false })
  await f.channel.started(true)
  await assert.rejects(packet(DESKTOP_INPUT_CHANNEL, move), /envelope/)
  await assert.rejects(packet(DESKTOP_INPUT_CHANNEL, encodeDesktopInput({
    type: "input", epoch: 2, event: { type: "releaseAll" },
  })), /epoch/)
  await packet("deskfleet-pointer", move)
  f.denyControl()
  await assert.rejects(packet("deskfleet-pointer", move), /control denied/)
  assert.equal(f.input.length, 1)
})

for (const protocol of ["protobuf-v1", "json-split"] as const) {
  test(`${protocol} keeps late updates fenced across a key release drained while control is off`, async () => {
    const f = fixture(protocol)
    const packet = (label: string, message: Parameters<typeof encodeDesktopInput>[0]) => protocol === "json-split"
      ? receive(f.channel, label, message)
      : f.channel.receive({ kind: "data", label, isString: false, data: Buffer.from(encodeDesktopInput(message)) })
    await f.channel.started(true)
    await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
    await f.configure(1, false, false)
    await packet(DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "key", code: "KeyA", pressed: false, repeat: false } })
    await f.configure(2, false, true)
    assert.equal(JSON.parse(f.output.at(-1)!).type, "resetInput")
    await packet("deskfleet-pointer", { type: "pointerMove", epoch: 1, sequence: 1, x: 0.3, y: 0.6 })
    await packet("deskfleet-clipboard", { type: "clipboard", epoch: 1, sequence: 1, text: "stale" })
    assert.deepEqual(f.input, [])
    await packet(DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } })
    await packet("deskfleet-clipboard", { type: "clipboard", epoch: 2, sequence: 2, text: "fresh" })
    assert.deepEqual(f.input.map(text => JSON.parse(text)), [{ type: "releaseAll" }, { type: "clipboard", text: "fresh" }])
  })
}

test("a drained key queued behind re-enable still requests the next release", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.configure(1, false, false)
  await f.data('{"type":"releaseAll"}')
  const enabling = f.configure(2, false, true)
  const lateKey = f.data('{"type":"key","code":"KeyA","pressed":false}')
  await Promise.all([enabling, lateKey])
  assert.deepEqual(f.input, [])
  assert.deepEqual(f.output.map(message => JSON.parse(message).type), ["ready", "configured", "configured", "resetInput"])
})

test("live configuration disables and reenables control on the same channel", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.data('{"type":"key","code":"KeyA","pressed":true,"repeat":false}')
  await f.configure(1, false, false)
  await f.data('{"type":"key","code":"KeyA","pressed":false,"repeat":false}')
  await f.data('{"type":"releaseAll"}')
  assert.equal(f.input.length, 1)
  assert.deepEqual(f.settings, [{ audio: false }, { control: false }])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 1, control: false, audio: false })
  await f.configure(2, true, true)
  await f.data('{"type":"key","code":"KeyB","pressed":true,"repeat":false}')
  assert.equal(f.input.length, 2)
  assert.deepEqual(f.settings.slice(2), [{ audio: true }, { control: true }])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 2, control: true, audio: true })
})

test("audio-only configuration updates audio without touching control or interrupting input", async () => {
  const f = fixture()
  await f.channel.started(true, true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.configure(1, false, true)
  assert.deepEqual(f.settings, [{ audio: false }])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 1, control: true, audio: false })
  await f.data('{"type":"key","code":"KeyA","pressed":true,"repeat":false}')
  assert.equal(f.input.length, 1)
  await f.configure(2, true, true)
  assert.deepEqual(f.settings, [{ audio: false }, { audio: true }])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 2, control: true, audio: true })
})

test("a view-only stream can enable control after capture starts", async () => {
  const f = fixture()
  await f.channel.started(false)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  assert.deepEqual(f.output, [])
  await f.configure(1, true, true)
  await f.data('{"type":"releaseAll"}')
  assert.deepEqual(f.input, ['{"type":"releaseAll"}'])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 1, control: true, audio: true })
})

test("disabling control waits for native held-input cleanup before acknowledging", async () => {
  const f = fixture()
  await f.channel.started(true)
  let release!: () => void
  const stopped = new Promise<void>(resolve => { release = resolve })
  f.peer.setDesktopControl = async control => { assert.equal(control, false); await stopped }
  const configuring = f.configure(1, false, false)
  await Promise.resolve()
  assert.deepEqual(f.output, [])
  release()
  await configuring
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 1, control: false, audio: false })
})

test("audio and disabling control need a live stream grant; enabling also needs control", async () => {
  const f = fixture()
  await f.channel.started(true)
  f.denyControl()
  await f.configure(1, false, false)
  assert.deepEqual(f.settings, [{ audio: false }, { control: false }])
  await f.configure(2, true, true)
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configurationError", requestId: 2, control: false, audio: false, error: "control denied" })
  assert.equal(f.settings.length, 2)
  f.revoke()
  await f.configure(3, true, false)
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configurationError", requestId: 3, control: false, audio: false, error: "revoked" })
  assert.equal(f.settings.length, 2)
})

test("configuration requires capture startup and valid settings without injecting them as input", async () => {
  const f = fixture()
  await f.configure(1, true, true)
  assert.match(f.output.at(-1)!, /has not started/)
  await f.channel.started(false)
  await f.data('{"type":"configure","requestId":2,"audio":true,"control":1}')
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configurationError", requestId: 2, control: false, audio: false, error: "Invalid desktop configuration" })
  await assert.rejects(f.data('{"type":"configure","requestId":-1,"audio":true,"control":true}'), /request ID/)
  assert.deepEqual(f.settings, [])
  assert.deepEqual(f.input, [])
})

test("revocation during audio configuration prevents acquiring input", async () => {
  const f = fixture()
  await f.channel.started(false)
  f.peer.setDesktopAudio = async () => { f.revoke() }
  await f.configure(1, true, true)
  assert.deepEqual(f.settings, [])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configurationError", requestId: 1, control: false, audio: true, error: "revoked" })
})

test("native configuration failures preserve control state and allow another settings request", async () => {
  const f = fixture()
  await f.channel.started(false)
  const setControl = f.peer.setDesktopControl
  f.peer.setDesktopControl = async () => { throw new Error("desktop control needs Accessibility permission on the remote Mac") }
  await f.configure(1, true, true)
  assert.deepEqual(JSON.parse(f.output.at(-1)!), {
    type: "configurationError", requestId: 1, control: false, audio: true, reason: "accessibility",
    error: "desktop control needs Accessibility permission on the remote Mac",
  })
  f.peer.setDesktopControl = setControl
  await f.configure(2, false, true)
  await f.data('{"type":"releaseAll"}')
  assert.deepEqual(f.input, ['{"type":"releaseAll"}'])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), { type: "configured", requestId: 2, control: true, audio: false })
})

test("failed native disable cleanup still acknowledges disabled control and drains queued input", async () => {
  const f = fixture()
  await f.channel.started(true)
  f.peer.setDesktopControl = async () => { throw new Error("held-input cleanup failed") }
  await f.configure(1, false, false)
  await f.data('{"type":"releaseAll"}')
  assert.deepEqual(f.input, [])
  assert.deepEqual(JSON.parse(f.output.at(-1)!), {
    type: "configurationError", requestId: 1, control: false, audio: false, error: "held-input cleanup failed",
  })
})

test("reportError delivers classified terminal errors only while the input channel is open", async () => {
  const f = fixture()
  assert.equal(await f.channel.reportError("before open", "encoder"), false)
  assert.deepEqual(f.output, [])
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  assert.equal(await f.channel.reportError("bandwidth dropped", "lowBandwidth"), true)
  assert.deepEqual(JSON.parse(f.output.at(-1)!), {
    type: "error", error: "bandwidth dropped", reason: "lowBandwidth",
  })
  f.channel.close()
  assert.equal(await f.channel.reportError("after close"), false)
  assert.equal(f.output.length, 1)
})

const receive = (channel: DesktopInputChannel, label: string, message: unknown) => channel.receive({ kind: "data", label, isString: true, data: Buffer.from(JSON.stringify(message)) })

test("disposable motion is newest-only and cannot overtake or rewind reliable click/release barriers", async () => {
  const f = fixture()
  await f.channel.started(true)
  const move = (epoch: number, sequence: number, x: number) => receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch, sequence, x, y: 0.5 })
  await move(1, 2, 0.8)
  await move(1, 1, 0.2)
  assert.deepEqual(f.input, [])
  await receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "pointerButton", button: 0, pressed: true, x: 0.4, y: 0.5 } })
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["pointerButton", "pointerMove"])
  assert.equal(JSON.parse(f.input[1]!).x, 0.8)
  await receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } })
  await move(1, 3, 0.1)
  assert.equal(f.input.length, 3)
})

test("movement and clipboard are independently authorized and reject wrong-channel actions and epoch jumps", async () => {
  const f = fixture()
  await f.channel.started(true)
  await assert.rejects(receive(f.channel, "deskfleet-pointer", { type: "key", epoch: 0, sequence: 1, x: 0, y: 0 }), /Invalid desktop pointer/)
  await assert.rejects(receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch: 10_000, sequence: 1, x: 0, y: 0 }), /Invalid desktop pointer/)
  await assert.rejects(receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } }), /epoch/)
  f.denyControl()
  await assert.rejects(receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch: 0, sequence: 2, x: 0, y: 0 }), /control denied/)
  await assert.rejects(receive(f.channel, "deskfleet-clipboard", { type: "clipboard", epoch: 0, sequence: 1, text: "secret" }), /control denied/)
  assert.deepEqual(f.input, [])
})

test("a paste barrier accepts its independent clipboard while preserving ordered keys and releases", async () => {
  const f = fixture()
  await f.channel.started(true)
  const key = (code: string, pressed: boolean) => ({ type: "key", code, pressed, repeat: false })
  const paste = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: key("KeyV", true), clipboard: 1 })
  const release = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } })
  await Promise.resolve()
  assert.deepEqual(f.input, [])
  await receive(f.channel, "deskfleet-clipboard", { type: "clipboard", epoch: 0, sequence: 1, text: "latest" })
  await Promise.all([paste, release])
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["clipboard", "key", "releaseAll"])
})

test("closing a pending paste discards queued keys and revocation prevents a deferred motion injection", async () => {
  const f = fixture()
  await f.channel.started(true)
  const paste = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "key", code: "KeyV", pressed: true }, clipboard: 1 })
  await Promise.resolve()
  f.channel.close()
  await paste
  assert.deepEqual(f.input, [])
  const g = fixture()
  await g.channel.started(true)
  const pending = receive(g.channel, "deskfleet-pointer", { type: "pointerMove", epoch: 0, sequence: 1, x: 0.5, y: 0.5 })
  g.revoke()
  await assert.rejects(pending, /revoked/)
  assert.deepEqual(g.input, [])
})

test("a missing clipboard times out the paste without injecting KeyV or stranding the following release", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture()
  await f.channel.started(true)
  const paste = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "key", code: "KeyV", pressed: true }, clipboard: 1 })
  const release = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } })
  await Promise.resolve()
  context.mock.timers.tick(3_000)
  await Promise.all([paste, release])
  assert.deepEqual(f.input, ['{"type":"releaseAll"}'])
  assert.match(f.output[0]!, /did not arrive before paste/)
})

test("host movement backlog retains only the latest while native input is busy", async () => {
  const f = fixture()
  await f.channel.started(true)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  f.peer.sendDesktopInput = async text => {
    if (JSON.parse(text).type === "key") await gate
    f.input.push(text)
  }
  const key = receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "key", code: "KeyA", pressed: true } })
  await Promise.resolve()
  const motion = Array.from({ length: 10_000 }, (_, n) => receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch: 1, sequence: n + 1, x: n / 10_000, y: 0.5 }))
  finish()
  await Promise.all([key, ...motion])
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["key", "pointerMove"])
  assert.equal(JSON.parse(f.input[1]!).x, 0.9999)
})

test("release rejects delayed old clipboard and a superseded paste never injects KeyV", async () => {
  const f = fixture()
  await f.channel.started(true)
  await receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 1, event: { type: "releaseAll" } })
  await receive(f.channel, "deskfleet-clipboard", { type: "clipboard", epoch: 0, sequence: 1, text: "stale" })
  assert.deepEqual(f.input, ['{"type":"releaseAll"}'])
  await receive(f.channel, "deskfleet-clipboard", { type: "clipboard", epoch: 1, sequence: 2, text: "newer" })
  await receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "key", code: "KeyV", pressed: true }, clipboard: 1 })
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["releaseAll", "clipboard"])
  assert.match(f.output.at(-1)!, /did not arrive before paste/)
})

const copy = (channel: DesktopInputChannel, epoch: number, sequence: number, text: string) =>
  receive(channel, "deskfleet-clipboard", { type: "clipboard", epoch, sequence, text })
const pasteAt = (channel: DesktopInputChannel, epoch: number, clipboard: number) =>
  receive(channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch, clipboard, event: { type: "key", code: "KeyV", pressed: true } })

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

test("a slow clipboard write coalesces a burst without blocking keys or closing the peer", async () => {
  const f = fixture()
  await f.channel.started(true)
  const writing = gate(), finish = gate()
  f.peer.sendDesktopInput = async text => {
    f.input.push(text)
    if (JSON.parse(text).text === "first") {
      writing.open()
      await finish.wait
    }
  }
  const first = copy(f.channel, 0, 1, "first")
  await writing.wait
  const burst = Array.from({ length: 100 }, (_, i) => copy(f.channel, 0, i + 2, String(i)))
  const drained = Promise.all([first, ...burst])
  await f.data('{"type":"key","code":"KeyA","pressed":true}')
  assert.equal(JSON.parse(f.input[1]!).code, "KeyA")
  finish.open()
  await drained
  assert.deepEqual(f.input.map(text => JSON.parse(text).text), ["first", undefined, "99"])
  assert.deepEqual(f.output, [])
})

test("a newer clipboard arriving before its preceding paste cannot overtake that paste", async () => {
  const f = fixture()
  await f.channel.started(true)
  await copy(f.channel, 0, 1, "one")
  await copy(f.channel, 1, 2, "two")
  await copy(f.channel, 2, 3, "three")
  await copy(f.channel, 2, 4, "last")
  assert.equal(f.input.length, 1)
  await pasteAt(f.channel, 1, 1)
  await pasteAt(f.channel, 2, 2)
  assert.deepEqual(f.input.map(text => JSON.parse(text).text ?? JSON.parse(text).code), ["one", "KeyV", "two", "KeyV", "last"])
  assert.deepEqual(f.output, [])
})

test("clipboard updates cannot slip between selecting a paste and finishing native key injection", async () => {
  const f = fixture()
  await f.channel.started(true)
  const writing = gate(), finish = gate()
  f.peer.sendDesktopInput = async text => {
    if (JSON.parse(text).code === "KeyV") {
      writing.open()
      await finish.wait
    }
    f.input.push(text)
  }
  const paste = pasteAt(f.channel, 1, 1)
  await copy(f.channel, 0, 1, "pasted")
  await writing.wait
  await copy(f.channel, 1, 2, "after")
  finish.open()
  await paste
  assert.deepEqual(f.input.map(text => JSON.parse(text).text ?? JSON.parse(text).code), ["pasted", "KeyV", "after"])
})

test("disconnect fences same-epoch motion and clipboard while preserving the next reliable epoch", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  const move = (epoch: number, sequence: number) =>
    receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch, sequence, x: 0.2, y: 0.5 })
  await f.data('{"type":"key","code":"KeyA","pressed":true}')
  await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  await f.channel.receive({ kind: "stateChanged", state: "connected" })
  await move(1, 1)
  await copy(f.channel, 1, 1, "old")
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["key", "releaseAll"])
  assert.equal(JSON.parse(f.output.at(-1)!).type, "resetInput")
  await f.data('{"type":"releaseAll"}')
  await move(2, 2)
  await copy(f.channel, 2, 2, "new")
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["key", "releaseAll", "releaseAll", "pointerMove", "clipboard"])
})

test("disconnect cancels a waiting paste and discards updates buffered for later actions", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await copy(f.channel, 2, 2, "discarded")
  await receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch: 2, sequence: 1, x: 0.1, y: 0.5 })
  const paste = pasteAt(f.channel, 1, 1)
  await Promise.resolve()
  await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  await paste
  await f.channel.receive({ kind: "stateChanged", state: "connected" })
  await receive(f.channel, DESKTOP_INPUT_CHANNEL, { type: "input", epoch: 2, event: { type: "releaseAll" } })
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput"])
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["releaseAll", "releaseAll"])
})

test("a settings acknowledgement does not repeat the pending reconnect reset", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  await f.channel.receive({ kind: "stateChanged", state: "connected" })
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.configure(1, true, true)
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput", "configured"])
  await f.configure(2, false, false)
  await f.configure(3, false, true)
  assert.deepEqual(f.output.slice(3).map(text => JSON.parse(text).type), ["configured", "configured", "resetInput"])
  await f.data('{"type":"releaseAll"}')
  await copy(f.channel, 1, 1, "fresh")
  assert.equal(JSON.parse(f.input.at(-1)!).text, "fresh")
})

test("reenabling control acknowledges the setting before requesting a new input epoch", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.configure(1, false, false)
  await f.configure(2, false, true)
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "configured", "configured", "resetInput"])
  await copy(f.channel, 0, 1, "stale")
  await f.data('{"type":"releaseAll"}')
  await copy(f.channel, 1, 2, "fresh")
  assert.deepEqual(f.input.map(text => JSON.parse(text)), [{ type: "releaseAll" }, { type: "clipboard", text: "fresh" }])
})

test("reliable input in flight during a disconnect cannot reopen the motion and clipboard lanes", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  const delayed = f.data('{"type":"key","code":"KeyA","pressed":true}')
  const connected = f.channel.receive({ kind: "stateChanged", state: "connected" })
  await Promise.all([delayed, connected])
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput"])
  const move = (epoch: number) =>
    receive(f.channel, "deskfleet-pointer", { type: "pointerMove", epoch, sequence: epoch, x: 0.2, y: 0.5 })
  await move(1)
  await copy(f.channel, 1, 1, "stale")
  await f.data('{"type":"key","code":"KeyA","pressed":false}')
  await move(2)
  await copy(f.channel, 2, 2, "also stale")
  await f.data('{"type":"releaseAll"}')
  await move(3)
  await copy(f.channel, 3, 3, "fresh")
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["releaseAll", "key", "releaseAll", "pointerMove", "clipboard"])
  assert.equal(JSON.parse(f.input[1]!).pressed, false)
})

test("a reconnect before channel open requests the pending reset after ready", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  await f.channel.receive({ kind: "stateChanged", state: "connected" })
  assert.deepEqual(f.output, [])
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput"])
  await f.data('{"type":"releaseAll"}')
  await copy(f.channel, 1, 1, "fresh")
  assert.equal(JSON.parse(f.input.at(-1)!).text, "fresh")
})

test("a quick reconnect cannot apply a clipboard while the disconnect release is queued", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  const injecting = gate(), finish = gate()
  f.peer.sendDesktopInput = async text => {
    f.input.push(text)
    if (JSON.parse(text).type === "key") {
      injecting.open()
      await finish.wait
    }
  }
  const action = f.data('{"type":"key","code":"KeyA","pressed":true}')
  await injecting.wait
  const disconnect = f.channel.receive({ kind: "stateChanged", state: "disconnected" })
  const reconnect = f.channel.receive({ kind: "stateChanged", state: "connected" })
  const stale = copy(f.channel, 1, 1, "stale")
  finish.open()
  await Promise.all([action, disconnect, reconnect, stale])
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["key", "releaseAll"])
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput"])
  await f.data('{"type":"releaseAll"}')
  await copy(f.channel, 2, 2, "fresh")
  assert.equal(JSON.parse(f.input.at(-1)!).text, "fresh")
})

test("a second disconnect supersedes a queued reconnect without sending a stale reset", async () => {
  const f = fixture()
  await f.channel.started(true)
  await f.channel.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  const transitions = (["disconnected", "connected", "disconnected", "connected"] as const)
    .map(state => f.channel.receive({ kind: "stateChanged", state }))
  await Promise.all(transitions)
  assert.deepEqual(f.output.map(text => JSON.parse(text).type), ["ready", "resetInput"])
  assert.deepEqual(f.input.map(text => JSON.parse(text).type), ["releaseAll", "releaseAll"])
})
