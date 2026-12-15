import assert from "node:assert/strict"
import test from "node:test"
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
  const packet = JSON.parse(encoder.encode({ type: "releaseAll" }).text)
  assert.equal(packet.epoch, 1)
})

test("reliable input fails closed before exceeding its buffered byte budget", () => {
  const { input, sender } = fixture()
  input.bufferedAmount = 65_535
  assert.throws(() => sender.send({ type: "releaseAll" }), /could not keep up/)
  assert.deepEqual(input.sent, [])
})
