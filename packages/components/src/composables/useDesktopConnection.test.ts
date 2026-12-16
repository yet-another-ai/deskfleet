import { flushPromises } from "@vue/test-utils"
import { effectScope } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { HttpError } from "@deskfleet/client/http-central"
import { DESKTOP_START_TIMEOUT_MS } from "@deskfleet/client/desktop-media"
import { encodeDesktopInput } from "@deskfleet/protocol/desktop-input"
import {
  ICE_CANDIDATE_UPLOAD_CONCURRENCY,
  PEER_DISCONNECT_GRACE_MS,
  PEER_SETUP_TIMEOUT_MS,
} from "@deskfleet/client/peer-lifecycle"
import { browserCodecs, deferred, mockDesktopApi, stubWebRtc, TestPeer } from "../test/desktop-media.ts"
import { browserCodecPreferences, commonDesktopCodecs, commonPreviewCodecs, useDesktopConnection } from "./useDesktopConnection.ts"

const scopes: ReturnType<typeof effectScope>[] = []
function setup(daemonVersion?: () => Promise<string>) {
  const mock = mockDesktopApi()
  if (daemonVersion) Object.assign(mock.api, { daemonVersion })
  const scope = effectScope()
  scopes.push(scope)
  const connection = scope.run(() => useDesktopConnection(mock.api))!
  return { ...mock, scope, connection }
}
const options = { codecs: ["av1", "h265", "h264"], displayId: 2, audio: false } as const
beforeEach(stubWebRtc)
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("matches native profiles in AV1, HEVC, H264 preference order", () => {
  expect(commonDesktopCodecs(["h264", "h265", "av1", "pyrowave"], browserCodecs)).toEqual(["av1", "h265", "h264"])
  expect(commonDesktopCodecs(["h264", "h265"], browserCodecs)).toEqual(["h265", "h264"])
  expect(commonDesktopCodecs(["h264", "h265", "av1"], browserCodecs.filter(codec => codec.mimeType === "video/H264"))).toEqual(["h264"])
  expect(browserCodecPreferences("h264", browserCodecs)).toEqual([browserCodecs[0]])
  expect(commonDesktopCodecs(["h265", "av1"], [
    { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "profile-id=2" },
    { mimeType: "video/AV1", clockRate: 90000, sdpFmtpLine: "profile=1" },
  ])).toEqual([])
})

test("previews negotiate only H.264 and ignore faster host codecs", () => {
  expect(commonPreviewCodecs(["av1", "h265", "h264"], browserCodecs)).toEqual(["h264"])
  expect(commonPreviewCodecs(["av1", "h265"], browserCodecs)).toEqual([])
  expect(commonPreviewCodecs(["h264"], browserCodecs.filter(codec => codec.mimeType === "video/H264"))).toEqual(["h264"])
})

test("negotiates receive-only media and starts capture only after the answer and connection", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  expect(peer.addTransceiver).toHaveBeenCalledExactlyOnceWith("video", { direction: "recvonly" })
  expect(peer.codecPreferences).toHaveBeenCalledWith([browserCodecs[4]])
  expect(api.offer).toHaveBeenCalledWith({ sessionId: expect.any(String), sdp: "browser-offer", codec: "av1", audio: false })
  expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "native-answer" })
  expect(api.start).not.toHaveBeenCalled()
  peer.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: api.offer.mock.calls[0]![0].sessionId, displayId: 2 })
  expect(connection.state.value).toBe("connected")
  peer.changeState("connected")
  expect(api.start).toHaveBeenCalledTimes(1)
})

test("queues early trickle candidates in both directions and translates m-line spelling", async () => {
  const { connection, api, emit } = setup()
  const answer = deferred<{ sdp: string }>()
  api.offer.mockReturnValue(answer.promise)
  const connecting = connection.connect(options)
  await flushPromises()
  const peer = TestPeer.instances[0]!
  const sessionId = api.offer.mock.calls[0]![0].sessionId
  peer.emitCandidate({ candidate: "browser-ice", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "browser" })
  emit({ sessionId, kind: "iceCandidate", candidate: { candidate: "native-ice", sdpMlineIndex: 0 } })
  emit({ sessionId: "other-session", kind: "error", error: "ignore" })
  expect(api.candidate).not.toHaveBeenCalled()
  expect(peer.addIceCandidate).not.toHaveBeenCalled()
  answer.resolve({ sdp: "answer" })
  await connecting
  await flushPromises()
  expect(api.candidate).toHaveBeenCalledWith(sessionId, {
    candidate: "browser-ice", sdpMid: "0", sdpMlineIndex: 0, usernameFragment: "browser",
  })
  expect(peer.addIceCandidate).toHaveBeenCalledWith({ candidate: "native-ice", sdpMLineIndex: 0 })
  expect(peer.setRemoteDescription.mock.invocationCallOrder[0]).toBeLessThan(peer.addIceCandidate.mock.invocationCallOrder[0]!)
})

test("a stalled candidate upload leaves the viewer free to apply a late relay candidate", async () => {
  const { connection, api, emit } = setup()
  const answer = deferred<{ sdp: string }>()
  const description = deferred<void>()
  const upload = deferred<void>()
  api.offer.mockReturnValueOnce(answer.promise)
  api.candidate.mockReturnValueOnce(upload.promise)
  const connecting = connection.connect(options)
  await flushPromises()
  const peer = TestPeer.instances[0]!
  const sessionId = api.offer.mock.calls[0]![0].sessionId
  peer.setRemoteDescription.mockReturnValueOnce(description.promise)
  const localHost = { candidate: "candidate:1 1 udp 2130706431 10.0.0.2 5000 typ host", sdpMid: "0" }
  const localRelay = { candidate: "candidate:2 1 udp 16777215 192.0.2.1 6000 typ relay raddr 10.0.0.2 rport 5000", sdpMid: "0" }
  const remoteHost = { candidate: "candidate:3 1 udp 2130706431 10.1.0.2 5001 typ host", sdpMid: "0" }
  const remoteRelay = { candidate: "candidate:4 1 udp 16777215 192.0.2.2 6001 typ relay raddr 10.1.0.2 rport 5001", sdpMid: "0" }

  peer.emitCandidate(localHost)
  emit({ sessionId, kind: "iceCandidate", candidate: remoteHost })
  answer.resolve({ sdp: "answer" })
  await flushPromises()
  expect(api.candidate).toHaveBeenCalledExactlyOnceWith(sessionId, localHost)
  peer.emitCandidate(localRelay)
  emit({ sessionId, kind: "iceCandidate", candidate: remoteRelay })
  expect(peer.addIceCandidate).not.toHaveBeenCalled()

  description.resolve()
  await connecting
  await flushPromises()
  expect(peer.addIceCandidate.mock.calls).toEqual([[remoteHost], [remoteRelay]])
  // A stalled host upload must not block trickling the relay candidate concurrently.
  expect(api.candidate.mock.calls).toEqual([[sessionId, localHost], [sessionId, localRelay]])
  expect(api.start).not.toHaveBeenCalled()

  upload.resolve()
  await flushPromises()
  peer.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId, displayId: 2 })
  expect(connection.state.value).toBe("connected")
})

test("reconnecting during candidate upload discards the old queue and its late failure", async () => {
  const { connection, api } = setup()
  const uploads = Array.from({ length: ICE_CANDIDATE_UPLOAD_CONCURRENCY }, () => deferred<void>())
  for (const upload of uploads) api.candidate.mockReturnValueOnce(upload.promise)
  await connection.connect(options)
  const old = TestPeer.instances[0]!
  const oldId = api.offer.mock.calls[0]![0].sessionId
  for (let i = 0; i < ICE_CANDIDATE_UPLOAD_CONCURRENCY; i++) {
    old.emitCandidate({ candidate: `in-flight-${i}`, sdpMid: "0" })
  }
  old.emitCandidate({ candidate: "queued", sdpMid: "0" })
  await flushPromises()
  expect(api.candidate).toHaveBeenCalledTimes(ICE_CANDIDATE_UPLOAD_CONCURRENCY)
  expect(api.candidate).not.toHaveBeenCalledWith(oldId, { candidate: "queued", sdpMid: "0" })

  await connection.disconnect()
  await connection.connect(options)
  const current = TestPeer.instances[1]!
  const currentId = api.offer.mock.calls[1]![0].sessionId
  current.emitCandidate({ candidate: "replacement", sdpMid: "0" })
  current.changeState("connected")
  uploads[0]!.reject(new Error("network changed during upload"))
  for (const upload of uploads.slice(1)) upload.resolve()
  await flushPromises()
  expect(api.candidate).not.toHaveBeenCalledWith(oldId, { candidate: "queued", sdpMid: "0" })
  expect(api.candidate).toHaveBeenLastCalledWith(currentId, { candidate: "replacement", sdpMid: "0" })
  expect(api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: currentId, displayId: 2 })
  expect(api.close).toHaveBeenCalledExactlyOnceWith(oldId)
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
})

test("preview capture limits survive encoder fallback without creating audio or input channels", async () => {
  const { connection, api, emit } = setup()
  const limits = { fps: 1, bitrateBps: 150_000, maxWidth: 320, maxHeight: 180 }
  await connection.connect({ ...options, ...limits, control: false })
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder unavailable", reason: "encoder" })
  await flushPromises()
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenCalledTimes(2)
  for (const [start] of api.start.mock.calls) {
    expect(start).toEqual({ sessionId: expect.any(String), displayId: 2, ...limits })
  }
  for (const peer of TestPeer.instances) {
    expect(peer.addTransceiver).toHaveBeenCalledExactlyOnceWith("video", { direction: "recvonly" })
    expect(peer.createDataChannel).not.toHaveBeenCalled()
  }
})

test("collects audio/video tracks in one stream and releases all resources on scope disposal", async () => {
  const { connection, api, listeners, scope } = setup()
  await connection.connect({ ...options, audio: true })
  const peer = TestPeer.instances[0]!
  const media = connection.stream.value
  const video = { stop: vi.fn() } as unknown as MediaStreamTrack
  const audio = { stop: vi.fn() } as unknown as MediaStreamTrack
  peer.ontrack?.({ track: video })
  peer.ontrack?.({ track: audio })
  expect(peer.addTransceiver).toHaveBeenCalledWith("audio", { direction: "recvonly" })
  expect(connection.stream.value).toBe(media)
  expect(media?.getTracks()).toEqual([video, audio])
  scope.stop()
  await flushPromises()
  expect(peer.close).toHaveBeenCalledTimes(1)
  expect(video.stop).toHaveBeenCalledTimes(1)
  expect(audio.stop).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)
  expect(connection.stream.value).toBeNull()
  expect(api.close).toHaveBeenCalledWith(api.offer.mock.calls[0]![0].sessionId)
})

test("disconnect during an offer closes the eventual native session without starting capture", async () => {
  const { connection, api } = setup()
  const answer = deferred<{ sdp: string }>()
  api.offer.mockReturnValue(answer.promise)
  const connecting = connection.connect(options)
  await flushPromises()
  const sessionId = api.offer.mock.calls[0]![0].sessionId
  await connection.disconnect()
  expect(api.close).toHaveBeenCalledWith(sessionId)
  answer.resolve({ sdp: "late-answer" })
  await connecting
  expect(api.close).toHaveBeenCalledTimes(2)
  expect(api.start).not.toHaveBeenCalled()
  expect(TestPeer.instances[0]!.setRemoteDescription).not.toHaveBeenCalled()
  expect(connection.state.value).toBe("idle")
})

test("disconnect during capture startup closes again after startup completes", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValue(started.promise)
  await connection.connect(options)
  TestPeer.instances[0]!.changeState("connected")
  expect(connection.state.value).toBe("starting")
  await connection.disconnect()
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS)
  expect(connection.failure.value).toBeNull()
  started.resolve()
  await flushPromises()
  expect(api.close).toHaveBeenCalledTimes(2)
  expect(connection.state.value).toBe("idle")
})

test("duplicate connect is ignored and late failures cannot tear down a replacement session", async () => {
  const { connection, api } = setup()
  const firstAnswer = deferred<{ sdp: string }>()
  api.offer.mockReturnValueOnce(firstAnswer.promise)
  const first = connection.connect(options)
  await flushPromises()
  await connection.connect(options)
  expect(TestPeer.instances).toHaveLength(1)
  await connection.disconnect()
  await connection.connect(options)
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  firstAnswer.reject(new Error("old offer failed"))
  await first
  expect(connection.state.value).toBe("connected")
  expect(TestPeer.instances[1]!.close).not.toHaveBeenCalled()
})

test("live settings replace the peer after releasing input and native ownership", async () => {
  const { connection, api } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  const updating = connection.reconfigure({ ...options, displayId: 1, audio: true, control: false })
  expect(connection.state.value).toBe("connecting")
  expect(connection.inputReady.value).toBe(false)
  expect(connection.stream.value).toBeNull()
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toMatchObject({ type: "input", event: { type: "releaseAll" } })
  await flushPromises()
  expect(api.offer).toHaveBeenCalledTimes(1)
  closed.resolve()
  await updating
  const replacement = TestPeer.instances[1]!
  expect(replacement.addTransceiver).toHaveBeenCalledWith("audio", { direction: "recvonly" })
  expect(replacement.createDataChannel).not.toHaveBeenCalled()
  expect(api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: true }))
  replacement.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenLastCalledWith({ sessionId: expect.any(String), displayId: 1 })
  expect(connection.state.value).toBe("connected")

  await connection.reconfigure({ ...options, displayId: 1, audio: false, control: true })
  const controlled = TestPeer.instances[2]!
  expect(controlled.addTransceiver).toHaveBeenCalledExactlyOnceWith("video", { direction: "recvonly" })
  controlled.changeState("connected")
  controlled.input.ready()
  await flushPromises()
  expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ displayId: 1, control: true }))
  expect(connection.inputReady.value).toBe(true)
})

test("rapid setting changes keep only the latest parameters while native close is pending", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  const first = connection.reconfigure({ ...options, audio: true })
  const latest = connection.reconfigure({ ...options, displayId: 1, audio: false, control: true })
  await flushPromises()
  expect(api.offer).toHaveBeenCalledTimes(1)
  closed.resolve()
  await Promise.all([first, latest])
  expect(api.offer).toHaveBeenCalledTimes(2)
  expect(api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: false }))
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ displayId: 1, control: true }))
})

test("rapid settings changes retain native cleanup failure and do not claim input again", async () => {
  const { connection, api } = setup()
  await connection.connect({ ...options, control: true })
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  const first = connection.reconfigure({ ...options, audio: true, control: true })
  const latest = connection.reconfigure({ ...options, displayId: 1, control: true })
  const error = new Error("Native input cleanup failed")
  closed.reject(error)
  await Promise.all([first, latest])
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(connection.state.value).toBe("error")
  expect(connection.failure.value).toEqual({ kind: "operation", detail: error.message, error })
  expect(connection.inputReady.value).toBe(false)
})

test.each(["disconnect", "dispose"] as const)("%s cancels pending settings replacement", async action => {
  const { connection, api, scope } = setup()
  await connection.connect(options)
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  const updating = connection.reconfigure({ ...options, audio: true })
  if (action === "dispose") scope.stop()
  else await connection.disconnect()
  closed.resolve()
  await updating
  await connection.reconfigure({ ...options, control: true })
  expect(connection.state.value).toBe("idle")
  expect(api.offer).toHaveBeenCalledTimes(1)
})

test("settings supersede pending encoder fallback and unchanged settings do not restart it", async () => {
  const { connection, api, emit } = setup()
  await connection.connect(options)
  await connection.reconfigure({ ...options, control: false })
  expect(api.offer).toHaveBeenCalledTimes(1)
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder failed", reason: "encoder" })
  const updating = connection.reconfigure({ ...options, codecs: ["h264"], displayId: 1 })
  closed.resolve()
  await updating
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h264"])
})

test("a late preparation failure cannot replace the state of updated settings", async () => {
  const { connection, api } = setup()
  const preparing = deferred<RTCIceServer[]>()
  const prepare = vi.fn().mockReturnValueOnce(preparing.promise).mockResolvedValue([])
  Object.assign(api, { prepare })
  const first = connection.connect(options)
  await flushPromises()
  expect(connection.state.value).toBe("connecting")
  await connection.reconfigure({ ...options, audio: true })
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  preparing.reject(new Error("old preparation failed"))
  await first
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
  expect(api.offer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ audio: true }))
})

test.each(["offer", "start"] as const)("settings replace an in-flight %s and ignore its late failure", async operation => {
  const { connection, api } = setup()
  const answer = deferred<{ sdp: string }>()
  const started = deferred<void>()
  if (operation === "offer") api.offer.mockReturnValueOnce(answer.promise)
  else api.start.mockReturnValueOnce(started.promise)
  const first = connection.connect(options)
  await flushPromises()
  if (operation === "start") TestPeer.instances[0]!.changeState("connected")
  await connection.reconfigure({ ...options, audio: true })
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  if (operation === "offer") answer.reject(new Error("old offer failed"))
  else started.reject(new Error("old capture failed"))
  await first
  await flushPromises()
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
  expect(TestPeer.instances[1]!.close).not.toHaveBeenCalled()
  expect(api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: true }))
})

test("native errors and browser connection failures close the peer and surface errors", async () => {
  const { connection, api, emit, listeners } = setup()
  await connection.connect(options)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "Screen recording permission denied" })
  await flushPromises()
  expect(connection.failure.value).toMatchObject({ kind: "operation", detail: "Screen recording permission denied" })
  expect(connection.state.value).toBe("error")
  expect(listeners.size).toBe(0)
  expect(api.offer).toHaveBeenCalledTimes(1)
  await connection.connect(options)
  TestPeer.instances[1]!.changeState("failed")
  expect(connection.failure.value).toEqual({ kind: "connection" })
  expect(TestPeer.instances[1]!.close).toHaveBeenCalled()
  expect(api.offer).toHaveBeenCalledTimes(2)
})

test("an encoder failure opens a new peer for the next codec at startup and mid-session", async () => {
  const { connection, api, emit } = setup()
  let starts = 0
  api.start.mockImplementation(async () => {
    starts += 1
    if (starts === 1) {
      const sessionId = api.offer.mock.calls.at(-1)![0].sessionId
      emit({ sessionId, kind: "error", error: "NVENC session open failed", reason: "encoder" })
      throw Object.assign(new Error("NVENC session open failed"), { reason: "encoder" })
    }
  })
  const connecting = connection.connect(options)
  await flushPromises()
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  TestPeer.instances[1]!.changeState("connected")
  await connecting
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265"])
  expect(connection.codec.value).toBe("h265")
  expect(connection.state.value).toBe("connected")

  const sessionId = api.offer.mock.calls[1]![0].sessionId
  emit({ sessionId, kind: "error", error: "encoder reset", reason: "encoder" })
  await flushPromises()
  TestPeer.instances[2]!.changeState("connected")
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265", "h264"])
  expect(connection.codec.value).toBe("h264")
  expect(connection.state.value).toBe("connected")
})

test("encoder fallback stops at the end of the common list and ignores unclassified failures", async () => {
  const { connection, api, emit } = setup()
  api.start.mockImplementation(async () => {
    const sessionId = api.offer.mock.calls.at(-1)![0].sessionId
    emit({ sessionId, kind: "error", error: "encoder produced no packet", reason: "encoder" })
    throw Object.assign(new Error("encoder produced no packet"), { reason: "encoder" })
  })
  const connecting = connection.connect(options)
  await flushPromises()
  for (const peer of [0, 1, 2]) {
    TestPeer.instances[peer]!.changeState("connected")
    await flushPromises()
  }
  await connecting
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265", "h264"])
  expect(connection.state.value).toBe("error")
  expect(connection.failure.value).toEqual({ kind: "operation", detail: "encoder produced no packet" })
  expect(connection.codec.value).toBeNull()

  api.start.mockReset()
  api.start.mockResolvedValue(undefined)
  await connection.connect({ codecs: ["h265", "h264"], displayId: 2, audio: false })
  TestPeer.instances[3]!.changeState("connected")
  await flushPromises()
  emit({ sessionId: api.offer.mock.calls.at(-1)![0].sessionId, kind: "error", error: "media transport failed" })
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265", "h264", "h265"])
  expect(connection.failure.value).toEqual({ kind: "operation", detail: "media transport failed" })
})

test("times out stalled connection attempts and closes both ends", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  await connection.connect(options)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  expect(connection.failure.value).toEqual({ kind: "timeout" })
  expect(connection.state.value).toBe("error")
  expect(TestPeer.instances[0]!.close).toHaveBeenCalled()
  expect(api.close).toHaveBeenCalledTimes(1)
})

test("slow ICE setup leaves the full capture startup window and clears it on success", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect(options)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await vi.advanceTimersByTimeAsync(90_000)
  expect(connection.state.value).toBe("starting")
  expect(connection.failure.value).toBeNull()
  expect(api.close).not.toHaveBeenCalled()
  started.resolve()
  await flushPromises()
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS)
  expect(connection.state.value).toBe("connected")
  expect(connection.failure.value).toBeNull()
  expect(peer.close).not.toHaveBeenCalled()
})

test("an encoder stall after slow ICE setup still falls back to the next codec", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect(options)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1)
  TestPeer.instances[0]!.changeState("connected")
  await vi.advanceTimersByTimeAsync(30_000)
  started.reject(Object.assign(new Error("encoder produced no first packet within 30 seconds"), { reason: "encoder" }))
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265"])
  expect(api.close).toHaveBeenCalledWith(api.offer.mock.calls[0]![0].sessionId)
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(connection.state.value).toBe("connected")
  expect(connection.codec.value).toBe("h265")
  expect(connection.failure.value).toBeNull()
})

test("capture startup remains bounded and repeated connection events do not extend it", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  const started = deferred<void>()
  api.start.mockReturnValueOnce(started.promise)
  await connection.connect(options)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS - 1)
  expect(connection.state.value).toBe("starting")
  peer.changeState("connected")
  expect(api.start).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(connection.failure.value).toEqual({ kind: "timeout" })
  expect(connection.state.value).toBe("error")
  expect(peer.close).toHaveBeenCalledTimes(1)
  expect(api.close).toHaveBeenCalledTimes(1)
  started.resolve()
  await flushPromises()
  expect(api.close).toHaveBeenCalledTimes(2)
  expect(connection.state.value).toBe("error")
})

test("a transient disconnected state does not tear down a recoverable desktop peer", async () => {
  vi.useFakeTimers()
  const { connection } = setup()
  await connection.connect(options)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await flushPromises()
  peer.changeState("disconnected")
  await vi.advanceTimersByTimeAsync(20_000)
  expect(connection.failure.value).toBeNull()
  expect(connection.state.value).toBe("connected")
  peer.changeState("connected")
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(connection.failure.value).toBeNull()
  expect(peer.close).not.toHaveBeenCalled()
})

test("late input readiness cannot cancel the desktop disconnect grace", async () => {
  vi.useFakeTimers()
  const { connection } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  peer.changeState("disconnected")
  peer.input.ready()
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(connection.failure.value).toEqual({ kind: "connection", detail: "Desktop connection lost" })
  expect(peer.close).toHaveBeenCalled()
})

test("a 0.33 host gets bare events and replies with clipboard text on the one reliable channel", async () => {
  const daemonVersion = vi.fn(async () => "0.33.0")
  const { connection } = setup(daemonVersion)
  await connection.connect(options)
  expect(daemonVersion).not.toHaveBeenCalled()
  await connection.disconnect()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[1]!
  expect(daemonVersion).toHaveBeenCalledOnce()
  expect(peer.createDataChannel).toHaveBeenCalledExactlyOnceWith("deskfleet-input", { ordered: true })
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const events = [{ type: "pointerMove", x: 0.25, y: 0.75 }, { type: "clipboard", text: "你好" }, { type: "releaseAll" }] as const
  for (const event of events) expect(connection.sendInput(event)).toBe(true)
  expect(peer.input.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual(events)
  peer.input.onmessage?.({ data: JSON.stringify({ type: "clipboard", text: "remote" }) })
  expect(connection.remoteClipboard.value?.text).toBe("remote")
})

test("a declared protobuf peer uses binary input on three channels and JSON for settings and replies", async () => {
  const daemonVersion = vi.fn(async () => "0.33.0")
  const { connection, api } = setup(daemonVersion)
  const application = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
  vi.stubGlobal("RTCPeerConnection", class extends TestPeer {
    constructor() { super(); this.createOffer.mockResolvedValue({ type: "offer", sdp: "v=0\r\n" + application }) }
  })
  api.offer.mockResolvedValue({ sdp: "v=0\r\na=deskfleet-input:protobuf-v1\r\n" + application })
  const live = { ...options, control: false, liveSettings: true }
  await connection.connect(live)
  expect(api.offer.mock.calls[0]![0].sdp).toBe("v=0\r\na=deskfleet-input:protobuf-v1 json-split json-single\r\n" + application)
  expect(daemonVersion).not.toHaveBeenCalled()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  peer.pointer.open()
  peer.clipboard.open()
  await flushPromises()
  await connection.reconfigure({ ...live, control: true })
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toEqual({ type: "configure", requestId: 1, control: true, audio: false })
  peer.input.configured(1, true)
  const move = { type: "pointerMove", x: 0.25, y: 0.75 } as const
  const copy = { type: "clipboard", text: "你好" } as const
  const key = { type: "key", code: "KeyA", pressed: true, repeat: false } as const
  for (const event of [move, copy, key]) expect(connection.sendInput(event)).toBe(true)
  expect(peer.pointer.send).toHaveBeenCalledWith(encodeDesktopInput({ ...move, epoch: 0, sequence: 1 }))
  expect(peer.clipboard.send).toHaveBeenCalledWith(encodeDesktopInput({ ...copy, epoch: 0, sequence: 1 }))
  expect(peer.input.send).toHaveBeenCalledWith(encodeDesktopInput({ type: "input", epoch: 1, event: key }))
  const reply = { data: JSON.stringify({ type: "clipboard", text: "remote" }) }
  peer.clipboard.onmessage?.(reply)
  expect(connection.remoteClipboard.value?.text).toBe("remote")
  peer.input.onmessage?.(reply)
  expect(connection.failure.value?.detail).toContain("wrong channel")
})

test("no shared protocol preserves viewing and blocks control before sending any input", async () => {
  const { connection, api } = setup()
  api.offer.mockResolvedValue({ sdp: "v=0\r\na=deskfleet-input:none\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" })
  const live = { ...options, liveSettings: true, audioAvailable: true }
  await connection.connect(live)
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  await flushPromises()
  await connection.reconfigure({ ...live, control: true })
  expect(connection.settingsFailure.value?.detail).toContain("Update the remote machine")
  expect(connection.state.value).toBe("connected")
  expect(peer.input.send).not.toHaveBeenCalled()
  await connection.reconfigure({ ...live, audio: true })
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toMatchObject({ type: "configure", control: false, audio: true })
  await connection.disconnect()
  await connection.connect({ ...live, control: true })
  expect(connection.failure.value?.detail).toContain("Update the remote machine")
  expect(api.start).toHaveBeenCalledOnce()
})

test("a denied legacy version lookup fails without guessing a wire format", async () => {
  const { connection, api } = setup(async () => { throw new Error("Permission denied") })
  await connection.connect({ ...options, liveSettings: true })
  expect(connection.failure.value?.detail).toBe("Permission denied")
  expect(TestPeer.instances[0]!.setRemoteDescription).not.toHaveBeenCalled()
  expect(api.close).toHaveBeenCalledOnce()
})

test("a late legacy version cannot attach channels or apply an answer after disconnect", async () => {
  const version = deferred<string>()
  const daemonVersion = vi.fn(() => version.promise)
  const { connection } = setup(daemonVersion)
  const pending = connection.connect({ ...options, control: true })
  await flushPromises()
  expect(daemonVersion).toHaveBeenCalledOnce()
  await connection.disconnect()
  version.resolve("0.34.0")
  await pending
  const peer = TestPeer.instances[0]!
  expect(peer.createDataChannel).toHaveBeenCalledOnce()
  expect(peer.setRemoteDescription).not.toHaveBeenCalled()
  expect(connection.state.value).toBe("idle")
})

test("view-only sessions never create an input channel; control waits for native readiness", async () => {
  const { connection, api } = setup()
  await connection.connect(options)
  expect(TestPeer.instances[0]!.createDataChannel).not.toHaveBeenCalled()
  expect(connection.sendInput({ type: "pointerMove", x: 0.5, y: 0.5 })).toBe(false)
  await connection.disconnect()
  const starting = deferred<void>()
  api.start.mockReturnValue(starting.promise)
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[1]!
  expect(peer.createDataChannel).toHaveBeenCalledWith("deskfleet-input", { ordered: true })
  expect(peer.createDataChannel).toHaveBeenCalledWith("deskfleet-pointer", { ordered: false, maxRetransmits: 0 })
  expect(peer.createDataChannel).toHaveBeenCalledWith("deskfleet-clipboard", { ordered: true })
  peer.changeState("connected")
  peer.input.ready()
  expect(connection.inputReady.value).toBe(false)
  starting.resolve()
  await flushPromises()
  expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ control: true }))
  expect(connection.inputReady.value).toBe(true)
  expect(connection.sendInput({ type: "key", code: "KeyA", pressed: true, repeat: false })).toBe(true)
  expect(peer.input.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", epoch: 1, event: { type: "key", code: "KeyA", pressed: true, repeat: false } }))
  await connection.disconnect()
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toMatchObject({ type: "input", event: { type: "releaseAll" } })
  expect(peer.input.close).toHaveBeenCalledExactlyOnceWith()
  expect(connection.inputReady.value).toBe(false)
})

test("a host-only reconnect reset synchronously fences pending updates and fresh movement", async () => {
  const { connection } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  peer.pointer.open()
  peer.clipboard.open()
  await flushPromises()
  connection.sendInput({ type: "key", code: "ControlLeft", pressed: true, repeat: false })
  peer.pointer.bufferedAmount = peer.clipboard.bufferedAmount = 100
  connection.sendInput({ type: "pointerMove", x: 0.1, y: 0.2 })
  connection.sendInput({ type: "clipboard", text: "old pending copy" })

  // The host recovered; the browser's own connection state never changed.
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toEqual({ type: "input", epoch: 2, event: { type: "releaseAll" } })
  peer.pointer.bufferedAmount = peer.clipboard.bufferedAmount = 0
  peer.pointer.onbufferedamountlow?.()
  peer.clipboard.onbufferedamountlow?.()
  expect(peer.pointer.send).not.toHaveBeenCalled()
  expect(peer.clipboard.send).not.toHaveBeenCalled()
  expect(connection.sendInput({ type: "pointerMove", x: 0.8, y: 0.9 })).toBe(true)
  expect(JSON.parse(peer.pointer.send.mock.lastCall![0])).toEqual({ type: "pointerMove", x: 0.8, y: 0.9, epoch: 2, sequence: 2 })
  expect(connection.state.value).toBe("connected")
  expect(connection.inputReady.value).toBe(true)
  expect(connection.inputFailure.value).toBeNull()
  expect(peer.close).not.toHaveBeenCalled()
})

test.each([false, true])("a host reset cannot inject input before authorized control readiness (control=%s)", async control => {
  const { connection } = setup()
  await connection.connect({ ...options, control, liveSettings: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.open()
  if (!control) peer.input.ready()
  await flushPromises()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "resetInput" }) })
  expect(peer.input.send).not.toHaveBeenCalled()
  expect(connection.inputReady.value).toBe(false)
  expect(connection.failure.value).toBeNull()
  expect(peer.close).not.toHaveBeenCalled()
})

test("a startup channel error does not mask the remote Accessibility failure", async () => {
  const { connection, api } = setup()
  const starting = deferred<void>()
  api.start.mockReturnValue(starting.promise)
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.onerror?.()
  expect(connection.state.value).toBe("starting")
  expect(connection.failure.value).toBeNull()

  const error = Object.assign(new Error("desktop control needs Accessibility permission on the remote Mac"), { reason: "accessibility" as const })
  starting.reject(error)
  await flushPromises()
  expect(connection.failure.value).toEqual({ kind: "operation", detail: error.message, error, reason: "accessibility" })
  expect(connection.failure.value?.detail).not.toContain("input channel")
})

test("fatal input replies and send backpressure close the peer so held input cannot remain active", async () => {
  const { connection } = setup()
  await connection.connect({ ...options, control: true })
  let peer = TestPeer.instances.at(-1)!
  peer.changeState("connected")
  await flushPromises()
  peer.input.ready()
  peer.input.bufferedAmount = 65_537
  expect(connection.sendInput({ type: "key", code: "ShiftLeft", pressed: false, repeat: false })).toBe(false)
  expect(peer.close).toHaveBeenCalled()
  expect(connection.failure.value?.detail).toContain("could not keep up")
  await connection.connect({ ...options, control: true })
  peer = TestPeer.instances.at(-1)!
  peer.input.onmessage?.({ data: JSON.stringify({ type: "error", error: "Accessibility permission is required" }) })
  expect(peer.close).toHaveBeenCalled()
  expect(connection.failure.value?.detail).toBe("Accessibility permission is required")
})

test("a rejected input preserves media and accepts the next mouse action", async () => {
  const { connection, api } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  const track = { stop: vi.fn() } as unknown as MediaStreamTrack
  peer.ontrack?.({ track })
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const stream = connection.stream.value

  expect(connection.sendInput({ type: "secureAttention" })).toBe(true)
  peer.input.onmessage?.({ data: JSON.stringify({ type: "inputError", error: "Secure attention is unsupported" }) })

  expect(connection.inputFailure.value).toEqual({ kind: "operation", detail: "Secure attention is unsupported" })
  expect(connection.failure.value).toBeNull()
  expect(connection.settingsFailure.value).toBeNull()
  expect(connection.state.value).toBe("connected")
  expect(connection.inputReady.value).toBe(true)
  expect(connection.stream.value).toBe(stream)
  expect(track.stop).not.toHaveBeenCalled()
  expect(peer.close).not.toHaveBeenCalled()
  expect(api.close).not.toHaveBeenCalled()
  const button = { type: "pointerButton", button: 2, pressed: true, x: 0.5, y: 0.5 } as const
  expect(connection.sendInput(button)).toBe(true)
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toMatchObject({ type: "input", event: button })

  await connection.disconnect()
  expect(connection.inputFailure.value).toBeNull()
})

test("control startup times out when the native side never acknowledges input readiness", async () => {
  vi.useFakeTimers()
  const { connection } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await flushPromises()
  expect(connection.inputReady.value).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(connection.failure.value).toEqual({ kind: "timeout" })
  expect(peer.close).toHaveBeenCalled()
})

test("encoder fallback releases control and waits for the old native peer to close", async () => {
  const { connection, api, emit } = setup()
  await connection.connect({ ...options, control: true })
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder reset", reason: "encoder" })
  await flushPromises()
  expect(JSON.parse(peer.input.send.mock.lastCall![0])).toMatchObject({ type: "input", event: { type: "releaseAll" } })
  expect(connection.inputReady.value).toBe(false)
  expect(api.offer).toHaveBeenCalledTimes(1)
  closed.resolve()
  await flushPromises()
  expect(api.offer.mock.calls.map(call => call[0].codec)).toEqual(["av1", "h265"])
  expect(TestPeer.instances[1]!.createDataChannel).toHaveBeenCalledWith("deskfleet-input", { ordered: true })
})

test("disconnect cancels codec fallback while waiting for native input ownership to release", async () => {
  const { connection, api, emit } = setup()
  await connection.connect({ ...options, control: true })
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder failed", reason: "encoder" })
  await connection.disconnect()
  closed.resolve()
  await flushPromises()
  expect(api.offer).toHaveBeenCalledTimes(1)
  expect(connection.state.value).toBe("idle")
})

test("a fast manual reconnect waits for the failed peer's pending close", async () => {
  const { connection, api, emit } = setup()
  await connection.connect({ ...options, control: true })
  const closed = deferred<void>()
  api.close.mockReturnValueOnce(closed.promise)
  emit({ sessionId: api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "connection lost" })
  const reconnecting = connection.connect({ ...options, control: true })
  await flushPromises()
  expect(api.offer).toHaveBeenCalledTimes(1)
  closed.resolve()
  await reconnecting
  expect(api.offer).toHaveBeenCalledTimes(2)
  expect(connection.state.value).toBe("connecting")
})

test("reconnect also waits for a late abandoned offer's close added during the barrier", async () => {
  const { connection, api } = setup()
  const answer = deferred<{ sdp: string }>()
  const firstClose = deferred<void>()
  const lateClose = deferred<void>()
  api.offer.mockReturnValueOnce(answer.promise)
  api.close.mockReturnValueOnce(firstClose.promise).mockReturnValueOnce(lateClose.promise)
  const first = connection.connect({ ...options, control: true })
  await flushPromises()
  const disconnecting = connection.disconnect()
  const reconnecting = connection.connect({ ...options, control: true })
  answer.resolve({ sdp: "abandoned answer" })
  await flushPromises()
  expect(api.close).toHaveBeenCalledTimes(2)
  firstClose.resolve()
  await flushPromises()
  expect(api.offer).toHaveBeenCalledTimes(1)
  lateClose.resolve()
  await Promise.all([first, disconnecting, reconnecting])
  expect(api.offer).toHaveBeenCalledTimes(2)
})

test("shows the relay denial as desktop connection failure detail", async () => {
  const { connection, api } = setup()
  const detail = "Direct connection failed. This Team has used its monthly TURN relay allowance."
  Object.assign(api, { connectionFailure: () => detail })
  await connection.connect(options)
  TestPeer.instances.at(-1)!.changeState("failed")
  expect(connection.failure.value).toEqual({ kind: "connection", detail })
  expect(connection.state.value).toBe("error")
})

test.each(["free_plan", "turn_quota_exhausted", "metering_unavailable"] as const)("keeps structured desktop relay denial through failure and clears it on reconnect: %s", async relayDeniedReason => {
  const { connection, api } = setup()
  Object.assign(api, { connectionFailureReason: () => relayDeniedReason })
  await connection.connect(options)
  TestPeer.instances.at(-1)!.changeState("failed")
  expect(connection.failure.value).toEqual({ kind: "connection", relayDeniedReason })
  await connection.connect(options)
  expect(connection.failure.value).toBeNull()
})

test("desktop timeout retains the relay reason but capture errors do not inherit it", async () => {
  vi.useFakeTimers()
  const { connection, api } = setup()
  Object.assign(api, { connectionFailureReason: () => "turn_quota_exhausted" })
  await connection.connect(options)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  expect(connection.failure.value).toEqual({ kind: "connection", relayDeniedReason: "turn_quota_exhausted" })
  await connection.connect(options)
  api.start.mockRejectedValue(new Error("Screen recording permission denied"))
  TestPeer.instances.at(-1)!.changeState("connected")
  await vi.advanceTimersByTimeAsync(0)
  expect(connection.failure.value).toMatchObject({ kind: "operation", detail: "Screen recording permission denied" })
})

test.each(["prepare", "start"] as const)("preserves structured HTTP errors from desktop %s", async operation => {
  const { connection, api } = setup()
  const error = new HttpError(401, "Your session expired", undefined, "unauthorized")
  if (operation === "prepare") Object.assign(api, { prepare: vi.fn().mockRejectedValue(error) })
  else api.start.mockRejectedValue(error)
  await connection.connect(options)
  if (operation === "start") {
    TestPeer.instances.at(-1)!.changeState("connected")
    await flushPromises()
  }
  expect(connection.failure.value).toEqual({ kind: "operation", detail: error.message, error })
  expect(connection.failure.value?.error).toBe(error)
  expect(connection.failure.value?.error).toMatchObject({ status: 401, code: "unauthorized" })
  expect(connection.state.value).toBe("error")
})
