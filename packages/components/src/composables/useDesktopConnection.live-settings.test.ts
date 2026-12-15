import { flushPromises } from "@vue/test-utils"
import { effectScope } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { deferred, mockDesktopApi, stubWebRtc, TestPeer } from "../test/desktop-media.ts"
import { useDesktopConnection } from "./useDesktopConnection.ts"

const scopes: ReturnType<typeof effectScope>[] = []
function setup() {
  const mock = mockDesktopApi()
  const scope = effectScope()
  scopes.push(scope)
  const connection = scope.run(() => useDesktopConnection(mock.api))!
  return { ...mock, scope, connection }
}
const options = { codecs: ["av1", "h265", "h264"], displayId: 2, audio: true, audioAvailable: true, control: true, liveSettings: true } as const
beforeEach(stubWebRtc)
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function configurations(peer: TestPeer): { type: "configure"; requestId: number; audio: boolean; control: boolean }[] {
  return peer.input.send.mock.calls.map(([message]) => JSON.parse(message)).filter(message => message.type === "configure")
}

function releases(peer: TestPeer): unknown[] {
  return peer.input.send.mock.calls.map(([message]) => JSON.parse(message))
    .filter(message => message.type === "input" && message.event.type === "releaseAll")
}

test("ready and reconnect reset during pending settings release once after control acknowledgement", async () => {
  const { connection } = setup()
  await connection.connect({ ...options, control: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  peer.pointer.open()
  await flushPromises()
  await connection.reconfigure(options)
  peer.input.ready()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  expect(connection.inputReady.value).toBe(false)
  expect(releases(peer)).toEqual([])

  peer.input.configured(1, true)
  expect(releases(peer)).toEqual([{ type: "input", epoch: 1, event: { type: "releaseAll" } }])
  expect(connection.sendInput({ type: "pointerMove", x: 0.8, y: 0.9 })).toBe(true)
  expect(JSON.parse(peer.pointer.send.mock.lastCall![0])).toMatchObject({ type: "pointerMove", epoch: 1 })
  peer.input.ready()
  peer.input.configured(1, true)
  expect(releases(peer)).toHaveLength(1)
  expect(connection.failure.value).toBeNull()
})

test("a rejected settings update that retains control still completes the deferred reset", async () => {
  const { connection } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure({ ...options, audio: false })
  peer.input.ready()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  expect(releases(peer)).toEqual([])
  peer.input.configurationError(1, true, "Audio update failed")
  expect(releases(peer)).toHaveLength(1)
  expect(connection.inputReady.value).toBe(true)
  expect(connection.settingsFailure.value?.detail).toBe("Audio update failed")
  expect(peer.close).not.toHaveBeenCalled()
})

test.each(["rejection", "timeout"] as const)("an unconfirmed control %s retains the reset until an authorized retry without another reset reply", async outcome => {
  vi.useFakeTimers()
  const { connection } = setup()
  await connection.connect({ ...options, control: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure(options)
  peer.input.ready()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  if (outcome === "rejection") peer.input.configurationError(1, false, "Control is occupied")
  else await vi.advanceTimersByTimeAsync(10_000)
  expect(releases(peer)).toEqual([])
  expect(connection.inputReady.value).toBe(false)
  await connection.reconfigure(options)
  peer.input.configured(2, true)
  expect(releases(peer)).toEqual([{ type: "input", epoch: 1, event: { type: "releaseAll" } }])
  expect(connection.inputReady.value).toBe(true)
  expect(peer.close).not.toHaveBeenCalled()
})

test("explicitly disabling control discards a deferred reset and never injects it while disabled", async () => {
  const { connection } = setup()
  const disabled = { ...options, control: false }
  await connection.connect(disabled)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure(options)
  peer.input.ready()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  await connection.reconfigure(disabled)
  peer.input.configured(1, true)
  peer.input.configured(2, false)
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  expect(releases(peer)).toEqual([])
  expect(connection.inputReady.value).toBe(false)
  await connection.reconfigure(options)
  peer.input.configured(3, true)
  expect(releases(peer)).toEqual([])
})

test("a reset before ready is not retained through a later settings acknowledgement", async () => {
  const { connection } = setup()
  await connection.connect({ ...options, control: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure(options)
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  peer.input.ready()
  peer.input.configured(1, true)
  expect(releases(peer)).toEqual([])
  expect(connection.inputReady.value).toBe(true)
})

test("live audio and control toggles retain the peer, stream, codec, and capture", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const stream = connection.stream.value
  expect(configurations(peer)).toEqual([])
  expect(connection.inputReady.value).toBe(true)

  await connection.reconfigure({ ...options, audio: false, control: false })
  expect(connection.state.value).toBe("connected")
  expect(connection.stream.value).toBe(stream)
  expect(connection.inputReady.value).toBe(false)
  expect(connection.sendInput({ type: "key", code: "KeyA", pressed: true, repeat: false })).toBe(false)
  expect(peer.input.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", epoch: 1, event: { type: "releaseAll" } }))
  expect(configurations(peer)).toEqual([{ type: "configure", requestId: 1, audio: false, control: false }])
  peer.input.configured(1, false)

  await connection.reconfigure(options)
  expect(connection.inputReady.value).toBe(false)
  peer.input.ready() // Enabling control waits for this request's acknowledgement.
  expect(connection.inputReady.value).toBe(false)
  peer.input.configured(2, true)
  expect(connection.inputReady.value).toBe(true)
  expect(configurations(peer)).toHaveLength(2)
  expect(connection.codec.value).toBe("av1")
  expect(TestPeer.instances).toHaveLength(1)
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(api.start).toHaveBeenCalledTimes(1)
  expect(api.close).not.toHaveBeenCalled()
  expect(peer.close).not.toHaveBeenCalled()
})

test("a muted view-only start negotiates audio and input for later use", async () => {
  const { connection, api } = setup()
  await connection.connect({ ...options, audio: false, control: false })
  const peer = TestPeer.instances[0]!
  expect(api.offer).toHaveBeenCalledWith(expect.objectContaining({ audio: true }))
  expect(peer.addTransceiver).toHaveBeenCalledWith("audio", { direction: "recvonly" })
  expect(peer.createDataChannel).toHaveBeenCalledWith("deskfleet-input", { ordered: true })
  peer.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenCalledWith({ sessionId: expect.any(String), displayId: 2, audio: false })
  expect(configurations(peer)).toEqual([])
  peer.input.open()
  expect(configurations(peer)).toEqual([])
  await connection.reconfigure(options)
  expect(configurations(peer)).toEqual([{ type: "configure", requestId: 1, audio: true, control: true }])
  peer.input.configured(1, true)
  expect(connection.inputReady.value).toBe(true)
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(api.start).toHaveBeenCalledTimes(1)
})

test("changes during startup coalesce into the latest live settings", async () => {
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await connection.reconfigure({ ...options, audio: false })
  await connection.reconfigure({ ...options, control: false })
  expect(configurations(peer)).toEqual([])
  started.resolve()
  await flushPromises()
  expect(configurations(peer)).toEqual([{ type: "configure", requestId: 1, audio: true, control: false }])
  expect(connection.inputReady.value).toBe(false)
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(api.start).toHaveBeenCalledTimes(1)
})

test.each([false, true])("capture starts with the latest control setting (%s) selected during negotiation", async control => {
  const { connection, api } = setup()
  api.start.mockImplementation(async start => {
    if (!!start.control !== control) throw new Error("Unexpected desktop control grant request")
  })
  await connection.connect({ ...options, control: !control })
  const peer = TestPeer.instances[0]!
  await connection.reconfigure({ ...options, control })
  expect(api.start).not.toHaveBeenCalled()
  peer.changeState("connected")
  if (control) peer.input.ready()
  else peer.input.open()
  await flushPromises()
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: expect.any(String), displayId: 2, audio: true, ...(control ? { control: true } : {}) })
  expect(connection.state.value).toBe("connected")
  expect(connection.inputReady.value).toBe(control)
  expect(connection.failure.value).toBeNull()
  expect(configurations(peer)).toEqual([])
  expect(api.close).not.toHaveBeenCalled()
})

test("muting during negotiation reaches capture startup before the settings channel opens", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  await connection.reconfigure({ ...options, audio: false })
  peer.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: expect.any(String), displayId: 2, audio: false, control: true })
  expect(peer.input.readyState).toBe("connecting")
  expect(configurations(peer)).toEqual([])
  peer.input.ready()
  expect(configurations(peer)).toEqual([])
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
})

test("audio changes after capture was requested are applied against the startup snapshot", async () => {
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect({ ...options, audio: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await connection.reconfigure(options)
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: expect.any(String), displayId: 2, audio: false, control: true })
  expect(configurations(peer)).toEqual([])
  started.resolve()
  await flushPromises()
  expect(configurations(peer)).toEqual([{ type: "configure", requestId: 1, audio: true, control: true }])
  peer.input.configured(1, true)
  expect(connection.state.value).toBe("connected")
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(api.start).toHaveBeenCalledTimes(1)
})

test("startup readiness survives toggling control off and back on while capture starts", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await connection.reconfigure({ ...options, control: false })
  peer.input.ready()
  expect(connection.inputReady.value).toBe(false)
  await connection.reconfigure(options)
  expect(connection.inputReady.value).toBe(false)
  started.resolve()
  await flushPromises()
  expect(connection.inputReady.value).toBe(true)
  expect(configurations(peer)).toEqual([])
  await vi.advanceTimersByTimeAsync(10_000)
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
  expect(api.close).not.toHaveBeenCalled()
})

test("changes while an acknowledgement is pending send only the newest settings next", async () => {
  const { connection } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  await connection.reconfigure({ ...options, audio: false })
  await connection.reconfigure({ ...options, audio: false, control: false })
  await connection.reconfigure({ ...options, control: false })
  expect(configurations(peer)).toHaveLength(1)
  peer.input.configured(1, true)
  expect(connection.inputReady.value).toBe(false)
  expect(configurations(peer)).toEqual([
    { type: "configure", requestId: 1, audio: false, control: true },
    { type: "configure", requestId: 2, audio: true, control: false },
  ])
  peer.input.configured(1, true) // Ignore stale acknowledgements.
  expect(configurations(peer)).toHaveLength(2)
  peer.input.configured(2, false)
  expect(connection.inputReady.value).toBe(false)
})

test("a denied live control change preserves video and can retry identical settings", async () => {
  const { connection, api } = setup()
  await connection.connect({ ...options, control: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  const stream = connection.stream.value
  await connection.reconfigure(options)
  peer.input.configurationError(1, false, "Accessibility permission is required", "accessibility")
  expect(connection.settingsFailure.value).toEqual({ kind: "operation", detail: "Accessibility permission is required", reason: "accessibility" })
  expect(connection.failure.value).toBeNull()
  expect(connection.state.value).toBe("connected")
  expect(connection.stream.value).toBe(stream)
  expect(connection.inputReady.value).toBe(false)
  await connection.reconfigure(options)
  expect(configurations(peer)).toHaveLength(2)
  peer.input.configured(2, true)
  expect(connection.settingsFailure.value).toBeNull()
  expect(connection.inputReady.value).toBe(true)
  expect(api.close).not.toHaveBeenCalled()
})

test("settings errors still apply a newer request without retrying the failed one", async () => {
  const { connection } = setup()
  await connection.connect({ ...options, control: false })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure(options)
  await connection.reconfigure({ ...options, audio: false, control: false })
  peer.input.configurationError(1, false, "Control is occupied")
  expect(configurations(peer)).toEqual([
    { type: "configure", requestId: 1, audio: true, control: true },
    { type: "configure", requestId: 2, audio: false, control: false },
  ])
  peer.input.configured(2, false)
  expect(connection.settingsFailure.value).toBeNull()
})

test("a settings timeout retains video, allows retry, and ignores its late acknowledgement", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  await connection.reconfigure({ ...options, audio: false })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(connection.settingsFailure.value).toEqual({ kind: "timeout" })
  expect(connection.state.value).toBe("connected")
  await connection.reconfigure({ ...options, audio: false })
  peer.input.configured(1, true)
  expect(configurations(peer)).toHaveLength(2)
  peer.input.configured(2, true)
  expect(connection.settingsFailure.value).toBeNull()
  expect(api.close).not.toHaveBeenCalled()
})

test("live changes made during authorization are used by the first peer", async () => {
  const { connection, api } = setup()
  const preparing = deferred<RTCIceServer[]>()
  Object.assign(api, { prepare: vi.fn().mockReturnValue(preparing.promise) })
  const connecting = connection.connect(options)
  await flushPromises()
  await connection.reconfigure({ ...options, control: false })
  preparing.resolve([])
  await connecting
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  expect(api.start).toHaveBeenCalledWith({ sessionId: expect.any(String), displayId: 2, audio: true })
  expect(configurations(peer)).toEqual([])
  expect(api.offer).toHaveBeenCalledTimes(1)
  await connection.disconnect()
  expect(peer.input.send).not.toHaveBeenCalled()
})

test("live changes during encoder fallback carry over without restarting the codec chain", async () => {
  const { connection, api, emit } = setup()
  await connection.connect(options)
  const first = TestPeer.instances[0]!
  first.changeState("connected")
  first.input.ready()
  await flushPromises()
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "Encoder failed", reason: "encoder" })
  await connection.reconfigure({ ...options, audio: false, control: false })
  closed.resolve()
  await flushPromises()
  const replacement = TestPeer.instances[1]!
  replacement.changeState("connected")
  replacement.input.open()
  await flushPromises()
  expect(api.offer.mock.calls.map(([offer]) => offer.codec)).toEqual(["av1", "h265"])
  expect(api.start).toHaveBeenLastCalledWith({ sessionId: expect.any(String), displayId: 2, audio: false })
  expect(configurations(replacement)).toEqual([])
})

test("display changes still replace the peer and ignore the old settings reply", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  await connection.reconfigure({ ...options, audio: false })
  const oldReply = peer.input.onmessage
  await connection.reconfigure({ ...options, displayId: 1 })
  oldReply?.({ data: JSON.stringify({ type: "configured", requestId: 1, control: false }) })
  expect(TestPeer.instances).toHaveLength(2)
  expect(api.offer).toHaveBeenCalledTimes(2)
  expect(api.close).toHaveBeenCalledTimes(1)
  expect(connection.state.value).toBe("connecting")
  expect(connection.inputReady.value).toBe(false)
})

test("an incompatible display preserves the active peer and permits a later compatible display change", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const stream = connection.stream.value
  await connection.reconfigure({ ...options, displayId: 3, codecs: [] })
  expect(connection.settingsFailure.value).toEqual({ kind: "operation", detail: "The selected video codec is unavailable." })
  expect(connection.state.value).toBe("connected")
  expect(connection.stream.value).toBe(stream)
  expect(connection.inputReady.value).toBe(true)
  expect(connection.failure.value).toBeNull()
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(api.close).not.toHaveBeenCalled()
  expect(peer.close).not.toHaveBeenCalled()

  await connection.reconfigure({ ...options, displayId: 1 })
  expect(connection.settingsFailure.value).toBeNull()
  expect(connection.state.value).toBe("connecting")
  expect(api.offer).toHaveBeenCalledTimes(2)
  expect(api.close).toHaveBeenCalledTimes(1)
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ displayId: 1 }))
})

test.each(["configured", "configurationError", "timeout"] as const)("a pending settings %s cannot replace an incompatible-display error", async reply => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const accepted = { ...options, audio: false }
  await connection.reconfigure(accepted)
  await connection.reconfigure({ ...accepted, displayId: 3, codecs: [] })
  const selectionFailure = connection.settingsFailure.value
  expect(selectionFailure?.detail).toBe("The selected video codec is unavailable.")

  if (reply === "configured") peer.input.configured(1, true)
  else if (reply === "configurationError") peer.input.configurationError(1, true, "Audio update failed")
  else await vi.advanceTimersByTimeAsync(10_000)
  expect(connection.settingsFailure.value).toBe(selectionFailure)
  expect(connection.state.value).toBe("connected")
  expect(api.close).not.toHaveBeenCalled()

  await connection.reconfigure(accepted)
  expect(connection.settingsFailure.value).toBeNull()
  expect(api.offer).toHaveBeenCalledTimes(1)
})

test("a queued initial connection cannot clear a newer incompatible-display error", async () => {
  const { connection, api } = setup()
  const connecting = connection.connect(options)
  await connection.reconfigure({ ...options, displayId: 3, codecs: [] })
  const selectionFailure = connection.settingsFailure.value
  expect(selectionFailure?.detail).toBe("The selected video codec is unavailable.")
  await connecting
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  expect(connection.settingsFailure.value).toBe(selectionFailure)
  expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ displayId: 2 }))
  await connection.disconnect()
  expect(connection.settingsFailure.value).toBeNull()
})

test("encoder fallback cannot clear a newer incompatible-display error", async () => {
  const { connection, api, emit } = setup()
  await connection.connect(options)
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "Encoder failed", reason: "encoder" })
  await connection.reconfigure({ ...options, displayId: 3, codecs: [] })
  const selectionFailure = connection.settingsFailure.value
  expect(selectionFailure?.detail).toBe("The selected video codec is unavailable.")
  closed.resolve()
  await flushPromises()
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(connection.settingsFailure.value).toBe(selectionFailure)
  expect(connection.codec.value).toBe("h265")
  expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ displayId: 2 }))
})

test("in-band desktop input error preserves encoder fallback reason", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "error", error: "Encoder failed", reason: "encoder" }) })
  await flushPromises()
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(connection.codec.value).toBe("h265")
  expect(api.offer).toHaveBeenCalledTimes(2)
})
