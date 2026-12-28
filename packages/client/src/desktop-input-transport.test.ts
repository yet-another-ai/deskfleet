import assert from "node:assert/strict"
import { test } from "vitest"
import { decodeDesktopInput } from "@deskfleet/protocol/desktop-input"
import { DesktopInputEncoder, DesktopInputSender } from "./desktop-input-transport.ts"
import { DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL } from "./desktop-input.ts"

function fixture() {
  const lane = () => ({ readyState: "open" as RTCDataChannelState, bufferedAmount: 0, sent: [] as string[], send(text: string) { this.sent.push(text) } })
  const input = lane(), pointer = lane(), clipboard = lane()
  const sender = new DesktopInputSender(new Map([[DESKTOP_INPUT_CHANNEL, input], [DESKTOP_POINTER_CHANNEL, pointer], [DESKTOP_CLIPBOARD_CHANNEL, clipboard]]))
  return { input, pointer, clipboard, sender }
}

test("movement saturation retains one latest position without blocking buttons or clipboard", () => {
  const { input, pointer, clipboard, sender } = fixture()
  pointer.bufferedAmount = 200
  for (let n = 0; n < 10_000; n++) sender.send({ type: "pointerMove", x: n / 10_000, y: 0.5 })
  sender.send({ type: "clipboard", text: "你好" })
  assert.equal(pointer.sent.length, 0)
  assert.equal(clipboard.sent.length, 1)
  pointer.bufferedAmount = 0
  sender.flush(DESKTOP_POINTER_CHANNEL)
  assert.equal(pointer.sent.length, 1)
  assert.equal(JSON.parse(pointer.sent[0]!).x, 0.9999)
  pointer.bufferedAmount = 200
  sender.send({ type: "pointerMove", x: 0.2, y: 0.5 })
  sender.send({ type: "pointerButton", x: 0.8, y: 0.5, button: 0, pressed: true })
  pointer.bufferedAmount = 0
  sender.flush(DESKTOP_POINTER_CHANNEL)
  assert.equal(pointer.sent.length, 1, "a pre-click pending movement cannot escape after the click")
  assert.equal(JSON.parse(input.sent[0]!).event.type, "pointerButton")
})

test("wheel retains its target and release fences motion even if disposable packets are lost", () => {
  const { input, pointer, sender } = fixture()
  pointer.bufferedAmount = 200
  sender.send({ type: "pointerMove", x: 0.2, y: 0.3 })
  sender.send({ type: "wheel", deltaX: 0, deltaY: 40 })
  assert.deepEqual(JSON.parse(input.sent[0]!).pointer, { x: 0.2, y: 0.3 })
  sender.send({ type: "releaseAll" })
  sender.send({ type: "pointerMove", x: 0.9, y: 0.8 })
  pointer.bufferedAmount = 0
  sender.flush(DESKTOP_POINTER_CHANNEL)
  assert.equal(JSON.parse(pointer.sent[0]!).epoch, 2)
})

test("only a paste chord waits for clipboard and clipboard pressure leaves ordinary keys writable", () => {
  const { input, clipboard, sender } = fixture()
  clipboard.bufferedAmount = 32_768
  sender.send({ type: "clipboard", text: "old" })
  sender.send({ type: "clipboard", text: "latest" })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  assert.equal(JSON.parse(input.sent[0]!).clipboard, undefined)
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  assert.equal(JSON.parse(input.sent[2]!).clipboard, 2)
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.deepEqual(JSON.parse(clipboard.sent[0]!), { type: "clipboard", text: "latest", epoch: 0, sequence: 2 })
})

test("release discards pending updates and a fresh paste does not wait for discarded clipboard", () => {
  const { input, pointer, clipboard, sender } = fixture()
  pointer.bufferedAmount = clipboard.bufferedAmount = 100
  sender.send({ type: "pointerMove", x: 0.2, y: 0.3 })
  sender.send({ type: "clipboard", text: "discard" })
  sender.send({ type: "releaseAll" })
  pointer.bufferedAmount = clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_POINTER_CHANNEL)
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.deepEqual([pointer.sent, clipboard.sent], [[], []])
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  assert.equal(JSON.parse(input.sent.at(-1)!).clipboard, undefined)
  sender.send({ type: "clipboard", text: "fresh" })
  assert.deepEqual(JSON.parse(clipboard.sent[0]!), { type: "clipboard", text: "fresh", epoch: 3, sequence: 2 })
})

test("rejecting escaped clipboard text does not consume a reliable input epoch", () => {
  const encoder = new DesktopInputEncoder()
  assert.throws(() => encoder.encode({ type: "clipboard", text: "\u0001".repeat(32_768) }), /size limit/)
  const packet = JSON.parse(String(encoder.encode({ type: "releaseAll" }).data))
  assert.equal(packet.epoch, 1)
})

test("binary clipboard accepts 32 KiB of escaped text and rejects larger UTF-8 before allocating a sequence", () => {
  const encoder = new DesktopInputEncoder()
  assert.throws(() => encoder.encode({ type: "clipboard", text: "€".repeat(11_000) }, "protobuf-v1"), /size limit/)
  const text = "\u0001".repeat(32_768)
  const { data } = encoder.encode({ type: "clipboard", text }, "protobuf-v1")
  assert(data instanceof Uint8Array)
  assert.deepEqual(decodeDesktopInput(data), { type: "clipboard", epoch: 0, sequence: 1, text })
})

test("reliable input fails closed before exceeding its buffered byte budget", () => {
  const { input, sender } = fixture()
  input.bufferedAmount = 65_535
  assert.throws(() => sender.send({ type: "releaseAll" }), /could not keep up/)
  assert.deepEqual(input.sent, [])
})

test("protobuf preserves a queued paste reference and charges the encoded byte length", () => {
  function lane() {
    return { readyState: "open" as const, bufferedAmount: 0, sent: [] as Uint8Array[],
      send(data: string | Uint8Array) { assert(data instanceof Uint8Array); this.sent.push(data) } }
  }
  const input = lane(), clipboard = lane()
  const sender = new DesktopInputSender(new Map([[DESKTOP_INPUT_CHANNEL, input], [DESKTOP_CLIPBOARD_CHANNEL, clipboard]]), "protobuf-v1")
  clipboard.bufferedAmount = 1
  sender.send({ type: "clipboard", text: "paste" })
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  sender.send({ type: "clipboard", text: "latest" })
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.equal(decodeDesktopInput(input.sent[1]!).clipboard, 1)
  assert.deepEqual(clipboard.sent.map(data => decodeDesktopInput(data).text), ["paste", "latest"])
  sender.send({ type: "releaseAll" })
  input.bufferedAmount = 65_536 - input.sent.at(-1)!.byteLength
  assert(sender.send({ type: "releaseAll" }))
  input.bufferedAmount++
  assert.throws(() => sender.send({ type: "releaseAll" }), /could not keep up/)
})

test("backpressured pastes pin their clipboard values across later copies and release", () => {
  const { input, clipboard, sender } = fixture()
  clipboard.bufferedAmount = 100
  clipboard.send = function (text) { this.sent.push(text); this.bufferedAmount += new TextEncoder().encode(text).byteLength }
  const paste = () => sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  sender.send({ type: "clipboard", text: "first paste" })
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  paste()
  sender.send({ type: "clipboard", text: "second paste" })
  paste()
  sender.send({ type: "clipboard", text: "unreferenced old" })
  sender.send({ type: "clipboard", text: "unreferenced latest" })
  sender.send({ type: "releaseAll" })
  assert.deepEqual(input.sent.map(text => JSON.parse(text).clipboard).filter(Boolean), [1, 2])

  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.deepEqual(clipboard.sent.map(text => JSON.parse(text).text), ["first paste"])
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.equal(clipboard.sent.length, 1, "the next pinned value waits for the current send to drain")
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.deepEqual(clipboard.sent.map(text => JSON.parse(text).text), ["first paste", "second paste"])
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.equal(clipboard.sent.length, 2, "release discarded only the unreferenced copy")
})

test("later unreferenced copies coalesce behind pinned pastes and flush when writable", () => {
  const { clipboard, sender } = fixture()
  clipboard.bufferedAmount = 100
  sender.send({ type: "key", code: "MetaLeft", pressed: true, repeat: false })
  sender.send({ type: "clipboard", text: "pinned" })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  for (let n = 0; n < 1000; n++) sender.send({ type: "clipboard", text: `unreferenced ${n}` })
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.deepEqual(clipboard.sent.map(text => JSON.parse(text).text), ["pinned", "unreferenced 999"])
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.equal(clipboard.sent.length, 2)
})

test("clipboard pin overflow rejects one paste before consuming its epoch and leaves other input live", () => {
  const { input, clipboard, sender } = fixture()
  clipboard.bufferedAmount = 100
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  for (let n = 1; n <= 16; n++) {
    sender.send({ type: "clipboard", text: `paste ${n}` })
    sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  }
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: true })
  assert.equal(JSON.parse(input.sent.at(-1)!).epoch, 18, "repeated paste references do not consume another slot")
  sender.send({ type: "clipboard", text: "overflow" })
  assert.throws(() => sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false }), RangeError)
  assert.equal(input.sent.length, 18)
  sender.send({ type: "key", code: "KeyA", pressed: true, repeat: false })
  assert.equal(JSON.parse(input.sent.at(-1)!).epoch, 19)
  sender.send({ type: "pointerButton", x: 0.5, y: 0.5, button: 0, pressed: false })
  sender.send({ type: "clipboard", text: "latest after rejection" })
  clipboard.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  assert.equal(clipboard.sent.length, 17)
  assert.deepEqual(clipboard.sent.slice(0, 16).map(text => JSON.parse(text).text), Array.from({ length: 16 }, (_, n) => `paste ${n + 1}`))
  assert.equal(JSON.parse(clipboard.sent[16]!).text, "latest after rejection")
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  assert.equal(JSON.parse(input.sent.at(-1)!).epoch, 21)
})

test("teardown discards pinned clipboard, unreferenced updates and movement", () => {
  const { clipboard, pointer, sender } = fixture()
  clipboard.bufferedAmount = pointer.bufferedAmount = 100
  sender.send({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  sender.send({ type: "clipboard", text: "pinned" })
  sender.send({ type: "key", code: "KeyV", pressed: true, repeat: false })
  sender.send({ type: "clipboard", text: "latest" })
  sender.send({ type: "pointerMove", x: 0.2, y: 0.3 })
  sender.clear()
  clipboard.bufferedAmount = pointer.bufferedAmount = 0
  sender.flush(DESKTOP_CLIPBOARD_CHANNEL)
  sender.flush(DESKTOP_POINTER_CHANNEL)
  assert.deepEqual([clipboard.sent, pointer.sent], [[], []])
})

test("direct text injection uses protobuf-v1 and returns false without consuming epoch on legacy JSON profiles", () => {
  const binaryLane = {
    readyState: "open" as const, bufferedAmount: 0, sent: [] as Uint8Array[],
    send(data: string | Uint8Array) { assert(data instanceof Uint8Array); this.sent.push(data) },
  }
  const binarySender = new DesktopInputSender(new Map([[DESKTOP_INPUT_CHANNEL, binaryLane]]), "protobuf-v1")
  assert.equal(binarySender.send({ type: "text", text: "你好@-/zy" }), true)
  assert.deepEqual(decodeDesktopInput(binaryLane.sent[0]!), {
    type: "input", epoch: 1, event: { type: "text", text: "你好@-/zy" },
  })

  const { input, sender } = fixture()
  assert.equal(sender.send({ type: "text", text: "你好" }), false)
  assert.equal(input.sent.length, 0)
  assert.equal(sender.send({ type: "releaseAll" }), true)
  assert.equal(JSON.parse(input.sent[0]!).epoch, 1)
})
