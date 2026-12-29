import { afterEach, expect, test, vi } from "vitest"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import { DESKTOP_START_TIMEOUT_MS, type VideoCodec } from "@deskfleet/client/desktop-media"
import { PEER_DISCONNECT_GRACE_MS, PEER_SETUP_TIMEOUT_MS } from "@deskfleet/client/peer-lifecycle"
import { openNativeDesktopSession, type ViewerCommand, type ViewerEvent } from "./native-desktop-session.ts"

const closing: (() => Promise<void>)[] = []
afterEach(async () => { await Promise.all(closing.splice(0).map(close => close())); vi.useRealTimers() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fixture({ autoAnswerApplied = true, autoInputReady = true, autoVideoReady = true, autoStopped = true, autoConfigured = true, control = true, viewerCodecs = ["h264"] as VideoCodec[], grantLifetimeMs = 3_600_000 } = {}) {
  let receive!: (event: ViewerEvent) => void
  const listeners = new Set<(event: CentralEvent) => void>()
  const emit = (event: CentralEvent) => { for (const listener of [...listeners]) listener(event) }
  const hostClosed = (state: "closed" | "failed") => {
    const event = { kind: "stateChanged", state } as const
    emit({ type: "peerEvent", peerId: "peer", event })
    emit({ type: "peerRevoked", peerId: "peer", reason: "peer_closed" })
  }
  const unsubscribe = vi.fn()
  let grants = 0
  let requestedControl = control
  const central = {
    onEvent: vi.fn((listener: typeof emit) => { listeners.add(listener); return () => { listeners.delete(listener); unsubscribe() } }),
    machines: vi.fn(async () => [{ id: "machine", name: "Workstation", capabilities: { platform: "linux" } }]),
    rpc: vi.fn(async (_teamId: string, _machineId: string, method: string) => method === "systemStatus"
      ? { daemonVersion: "0.34.0" }
      : { displays: [{ id: 7, width: 1920, height: 1080, codecs: ["h264", "h265", "av1"] }, { id: 8, width: 2560, height: 1440, codecs: ["h264", "h265", "av1"] }], audio: true }),
    createPeer: vi.fn(async () => ({ peerId: ++grants === 1 ? "peer" : `peer-${grants}`, authorization: { expiresAt: new Date(Date.now() + grantLifetimeMs).toISOString() }, iceServers: [{ urls: "turn:example.test", username: "user", credential: "secret" }] })),
    offerPeer: vi.fn(async () => ({ sdp: "v=0\r\na=deskfleet-input:json-split\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n" })),
    candidatePeer: vi.fn<CentralApi["candidatePeer"]>(async () => {}), startPeer: vi.fn(async () => {}), closePeer: vi.fn(async () => {}),
  }
  const child = { send: vi.fn((command: ViewerCommand) => {
    if (command.type === "start") requestedControl = command.control
    if (command.type === "configure" && autoConfigured) queueMicrotask(() => receive({ type: "configured", control: command.control, audio: command.audio }))
    if (command.type === "stop" && autoStopped) queueMicrotask(() => receive({ type: "stopped" }))
    if (command.type === "answer") queueMicrotask(() => {
      if (autoAnswerApplied) receive({ type: "answerApplied" })
      if (autoInputReady && requestedControl) receive({ type: "inputReady" })
      if (autoVideoReady) receive({ type: "videoReady" })
    })
  }), close: vi.fn(async () => {}) }
  const spawn = vi.fn((listener: typeof receive) => { receive = listener; queueMicrotask(() => listener({ type: "capabilities", codecs: viewerCodecs })); return child })
  const failed = vi.fn(), ended = vi.fn()
  const open = (preferences: { locale?: string; theme?: "light" | "dark" } = {}) => {
    const session = openNativeDesktopSession(central as unknown as CentralApi,
      { target: { teamId: "team", machineId: "machine" }, displayId: 7, control, ...preferences }, spawn, failed, ended)
    closing.push(session.close)
    return session
  }
  return { central, child, spawn, failed, ended, unsubscribe, open,
    receive: (event: ViewerEvent) => receive(event), emit: (event: CentralEvent) => emit(event), hostClosed }
}

test("native signaling buffers early ICE and starts H264 capture only after answer and connection", async () => {
  const f = fixture()
  const answer = deferred<{ sdp: string }>()
  f.central.offerPeer.mockReturnValueOnce(answer.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith({
    type: "start", title: "Workstation", control: true, audio: true, audioMuted: false, relayOnly: false,
    codec: "h264", width: 1920, height: 1080,
    iceServers: [{ urls: ["turn:example.test"], username: "user", credential: "secret" }],
  }))
  const local = { candidate: "local", sdpMid: "0" }, remote = { candidate: "remote", sdpMid: "0" }
  f.receive({ type: "candidate", candidate: local })
  f.emit({ type: "peerEvent", peerId: "peer", event: { kind: "iceCandidate", candidate: remote } as never })
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  expect(f.central.startPeer).not.toHaveBeenCalled()
  expect(f.central.candidatePeer).not.toHaveBeenCalled()
  expect(f.child.send).not.toHaveBeenCalledWith({ type: "candidate", candidate: remote })
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer", "offer", { codec: "h264", audio: true })
  answer.resolve({ sdp: "answer" })
  await session.ready
  expect(f.central.rpc).toHaveBeenCalledWith("team", "machine", "systemStatus", {})
  expect(f.child.send.mock.calls.filter(([command]) => ["answer", "candidate"].includes(command.type))).toEqual([[{ type: "answer", sdp: "answer", inputProtocol: "json-split" }], [{ type: "candidate", candidate: remote }]])
  expect(f.central.candidatePeer).toHaveBeenCalledWith("peer", local)
  expect(f.central.startPeer).toHaveBeenCalledWith("peer", { displayId: 7, control: true, audio: true })
  f.receive({ type: "connected" })
  expect(f.central.startPeer).toHaveBeenCalledOnce()
  f.receive({ type: "closed" })
  await session.close()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.child.close).toHaveBeenCalledOnce()
  expect(f.unsubscribe).toHaveBeenCalledTimes(2)
  expect(f.ended).toHaveBeenCalledOnce()
  expect(f.failed).not.toHaveBeenCalled()
})

test("native signaling advertises supported input protocols and forwards the answer without a status probe", async () => {
  const f = fixture()
  const application = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
  const answer = "v=0\r\na=deskfleet-input:protobuf-v1\r\n" + application
  f.central.offerPeer.mockResolvedValueOnce({ sdp: answer })
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "v=0\r\n" + application })
  f.receive({ type: "connected" })
  await session.ready
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer", "v=0\r\na=deskfleet-input:protobuf-v1 json-split json-single\r\n" + application, expect.anything())
  expect(f.central.rpc).not.toHaveBeenCalledWith("team", "machine", "systemStatus", {})
  expect(f.child.send).toHaveBeenCalledWith({ type: "answer", sdp: answer, inputProtocol: "protobuf-v1" })
})

test("native view-only with no compatible input protocol keeps audio and rejects a later control request", async () => {
  const f = fixture({ control: false, autoInputReady: false })
  const sdp = "v=0\r\na=deskfleet-input:none\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
  f.central.offerPeer.mockResolvedValueOnce({ sdp })
  const session = f.open()
  await connect(f)
  await session.ready
  expect(f.child.send).toHaveBeenCalledWith({ type: "answer", sdp, inputProtocol: "none" })
  f.receive({ type: "setControl", control: true })
  expect(f.child.send.mock.lastCall![0]).toMatchObject({
    type: "ui", state: { status: "connected", control: false, settingsError: expect.stringContaining("Update the remote machine") },
  })
  expect(f.child.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "configure" }))
  f.receive({ type: "setAudioMuted", muted: true })
  expect(f.child.send).toHaveBeenCalledWith({ type: "configure", audio: false, control: false })
})

test("shutdown during grant creation closes the window and releases the late grant", async () => {
  const f = fixture()
  const grant = deferred<Awaited<ReturnType<typeof f.central.createPeer>>>()
  f.central.createPeer.mockReturnValueOnce(grant.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.central.createPeer).toHaveBeenCalled())
  await session.close()
  grant.resolve({ peerId: "late", authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() }, iceServers: [] })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("late"))
  expect(f.spawn).toHaveBeenCalledOnce()
  await expect(session.ready).rejects.toThrow("closed")
})

test("input rejection preserves connected video and subsequent control settings on the same peer", async () => {
  const f = fixture()
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await session.ready
  f.receive({ type: "inputError", error: "unsupported input" })
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "ui", state: expect.objectContaining({ status: "connected", control: true, inputReady: true, inputError: "unsupported input" }),
  }))
  f.receive({ type: "setControl", control: false })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "ui", state: expect.objectContaining({ status: "connected", control: false, inputReady: false }),
  })))
  f.receive({ type: "setControl", control: true })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "ui", state: expect.objectContaining({ status: "connected", control: true, inputReady: true }),
  })))
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.child.close).not.toHaveBeenCalled()
})

test("candidate send failure after connection preserves the viewer and remaining trickle candidates", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
  const f = fixture()
  const sending = deferred<void>()
  f.central.candidatePeer.mockReturnValueOnce(sending.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  const first = { candidate: "first", sdpMid: "0" }
  const second = { candidate: "second", sdpMid: "0" }
  const third = { candidate: "third", sdpMid: "0" }
  // Both candidates belong to one buffered batch; a failed send must not
  // discard its tail or poison the promise chain for later batches.
  f.receive({ type: "candidate", candidate: first })
  f.receive({ type: "candidate", candidate: second })
  f.receive({ type: "offer", sdp: "offer" })
  await vi.waitFor(() => expect(f.central.candidatePeer).toHaveBeenCalledWith("peer", first))
  f.receive({ type: "connected" })
  await session.ready
  sending.reject(new Error("Signaling unavailable"))
  await vi.waitFor(() => expect(f.central.candidatePeer).toHaveBeenCalledWith("peer", second))
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  f.receive({ type: "candidate", candidate: third })
  await vi.waitFor(() => expect(f.central.candidatePeer).toHaveBeenCalledWith("peer", third))
  // A signaling blip does not weaken the separate authorization lifecycle.
  f.emit({ type: "peerRevoked", peerId: "peer", reason: "Access revoked" } as CentralEvent)
  await session.close()
  expect(f.failed).toHaveBeenCalledExactlyOnceWith(new Error("Access revoked"))
  expect(f.child.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  warning.mockRestore()
})

test("candidate send failure before connection rejects startup and closes the grant", async () => {
  const f = fixture()
  f.central.candidatePeer.mockRejectedValueOnce(new Error("Signaling unavailable"))
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "candidate", candidate: { candidate: "early", sdpMid: "0" } })
  f.receive({ type: "offer", sdp: "offer" })
  await expect(session.ready).rejects.toThrow("Signaling unavailable")
  await session.close()
  expect(f.failed).toHaveBeenCalledExactlyOnceWith(new Error("Signaling unavailable"))
  expect(f.central.startPeer).not.toHaveBeenCalled()
  expect(f.child.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
})

test.each(["account", "revoked", "expired", "error"])("%s releases remote capture before explicit window closure", async cause => {
  vi.useFakeTimers()
  const f = fixture({ grantLifetimeMs: 60_000 })
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await session.ready
  if (cause === "account") f.emit({ type: "accountChanged" })
  if (cause === "revoked") f.emit({ type: "peerRevoked", peerId: "peer", reason: "Access revoked" } as CentralEvent)
  if (cause === "expired") await vi.advanceTimersByTimeAsync(60_000)
  if (cause === "error") f.receive({ type: "error", error: "Decoder failed" })
  await session.close()
  expect(f.child.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  if (cause === "account") expect(f.failed).not.toHaveBeenCalled()
  else expect(f.failed).toHaveBeenCalledOnce()
})

test("failed native process startup rejects opening without creating authorization", async () => {
  const f = fixture()
  f.spawn.mockImplementationOnce(() => { throw new Error("Viewer executable missing") })
  const session = f.open()
  await expect(session.opened).rejects.toThrow("Viewer executable missing")
  await expect(session.ready).rejects.toThrow("Viewer executable missing")
  expect(f.central.createPeer).not.toHaveBeenCalled()
  expect(f.central.startPeer).not.toHaveBeenCalled()
})

test("revocation during negotiation fences a late answer and cannot start capture", async () => {
  const f = fixture()
  const answer = deferred<{ sdp: string }>()
  f.central.offerPeer.mockReturnValueOnce(answer.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  f.emit({ type: "peerRevoked", peerId: "peer", reason: "Access revoked" } as CentralEvent)
  answer.resolve({ sdp: "late answer" })
  await expect(session.ready).rejects.toThrow("Access revoked")
  await session.close()
  expect(f.child.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "answer" }))
  expect(f.central.startPeer).not.toHaveBeenCalled()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.child.close).toHaveBeenCalledOnce()
})

test("unsupported display codec fails before authorizing a native connection", async () => {
  const f = fixture()
  f.central.rpc.mockResolvedValueOnce({ displays: [{ id: 7, width: 1920, height: 1080, codecs: [] }], audio: false })
  const session = f.open()
  await expect(session.ready).rejects.toThrow("No common native desktop video codec")
  expect(f.central.createPeer).not.toHaveBeenCalled()
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("capture waits for the viewer to apply the answer; opening waits for input readiness", async () => {
  const f = fixture({ autoAnswerApplied: false, autoInputReady: false })
  const session = f.open()
  const ready = vi.fn()
  void session.ready.then(ready)
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "answer", inputProtocol: "json-split" })))
  expect(f.central.startPeer).not.toHaveBeenCalled()
  f.receive({ type: "answerApplied" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  expect(ready).not.toHaveBeenCalled()
  f.receive({ type: "inputReady" })
  await session.ready
  expect(f.failed).not.toHaveBeenCalled()
})

test("missing input readiness times out and releases the capture and grant", async () => {
  vi.useFakeTimers()
  const f = fixture({ autoInputReady: false })
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalled())
  await vi.advanceTimersByTimeAsync(10_000)
  await expect(session.ready).rejects.toThrow("input readiness timed out")
  expect(f.child.close).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledOnce())
})

test.each(["inputReady", "configured"] as const)("%s stops the input deadline while the first decoded frame is pending", async acknowledgement => {
  vi.useFakeTimers()
  const f = fixture({ autoInputReady: false, autoVideoReady: false, autoConfigured: false })
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (acknowledgement === "configured") {
    f.receive({ type: "setControl", control: false })
    expect(f.child.send).toHaveBeenCalledWith({ type: "configure", control: false, audio: true })
    f.receive({ type: "configured", control: false, audio: true })
  } else {
    f.receive({ type: "inputReady" })
  }
  await vi.advanceTimersByTimeAsync(10_001)
  expect(f.central.closePeer).not.toHaveBeenCalled()
  f.receive({ type: "videoReady" })
  await session.ready
  expect(f.central.createPeer).toHaveBeenCalledOnce()
})

test("view-only startup does not wait for an input channel", async () => {
  const f = fixture({ control: false })
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await session.ready
  expect(f.central.startPeer).toHaveBeenCalledWith("peer", { displayId: 7, audio: true })
})

test.each(["success", "encoder failure"])("slow connection setup leaves time for capture %s", async outcome => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1_000)
  f.receive({ type: "offer", sdp: "av1" }); f.receive({ type: "connected" })
  await vi.advanceTimersByTimeAsync(0)
  expect(f.central.startPeer).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(outcome === "success" ? 90_000 : 30_000)
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.child.close).not.toHaveBeenCalled()
  if (outcome === "encoder failure") {
    starting.reject(Object.assign(new Error("AV1 encoder produced no first packet within 30 seconds"), { reason: "encoder" }))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" }))
    f.receive({ type: "offer", sdp: "h265" }); f.receive({ type: "connected" })
  } else starting.resolve()
  await session.ready
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS)
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.ended).not.toHaveBeenCalled()
  expect(f.child.close).not.toHaveBeenCalled()
})

test("capture has a bounded startup deadline independent of slow connection setup", async () => {
  vi.useFakeTimers()
  const f = fixture()
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1_000)
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS - 1)
  expect(f.failed).not.toHaveBeenCalled()
  f.receive({ type: "connected" })
  await vi.advanceTimersByTimeAsync(1)
  await expect(session.ready).rejects.toThrow("media startup timed out")
  expect(f.central.startPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
  starting.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("connection setup still times out before capture starts", async () => {
  vi.useFakeTimers()
  const f = fixture()
  const session = f.open()
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS - 1)
  expect(f.failed).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await expect(session.ready).rejects.toThrow("connection timed out")
  expect(f.central.startPeer).not.toHaveBeenCalled()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
})

test.each(["local", "remote"])("%s disconnection recovers within grace but sustained loss releases the peer while retaining the window", async side => {
  vi.useFakeTimers()
  const f = fixture()
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalled())
  f.receive({ type: "offer", sdp: "offer" })
  f.receive({ type: "connected" })
  await session.ready
  const state = (state: "disconnected" | "connected") => side === "local"
    ? f.receive({ type: state })
    : f.emit({ type: "peerEvent", peerId: "peer", event: { kind: "stateChanged", state } as never })
  state("disconnected")
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connecting", inputReady: false }) }))
  await vi.advanceTimersByTimeAsync(20_000)
  state("connected")
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", inputReady: true }) }))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.central.startPeer).toHaveBeenCalledOnce()
  state("disconnected")
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(f.failed).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
})

test.each(["av1", "h265", "h264"] as const)("negotiates %s from actual native decoding capabilities", async codec => {
  const f = fixture({ viewerCodecs: [codec] })
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start", codec })))
  f.receive({ type: "offer", sdp: `${codec} offer` })
  f.receive({ type: "connected" })
  await session.ready
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer", `${codec} offer`, { codec, audio: true })
})

test("decoder fallback waits for old peer cleanup and fences old events", async () => {
  const f = fixture({ viewerCodecs: ["h264", "h265", "av1"], autoVideoReady: false })
  const cleanup = deferred<void>()
  f.central.closePeer.mockReturnValueOnce(cleanup.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start", codec: "av1" })))
  f.receive({ type: "offer", sdp: "av1 offer" })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  f.receive({ type: "error", error: "AV1 decoder failed", reason: "decoder" })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledOnce())
  expect(f.spawn).toHaveBeenCalledOnce()
  cleanup.resolve()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start", codec: "h265" })))
  f.emit({ type: "peerRevoked", peerId: "peer", reason: "late old peer failure" } as CentralEvent)
  f.receive({ type: "offer", sdp: "hevc offer" })
  f.receive({ type: "connected" })
  f.receive({ type: "videoReady" })
  await session.ready
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.ended).not.toHaveBeenCalled()
})

test("encoder startup failure retries the next codec; authorization failure never retries", async () => {
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  f.central.startPeer.mockRejectedValueOnce(Object.assign(new Error("encoder unavailable"), { reason: "encoder" }))
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "av1" })))
  f.receive({ type: "offer", sdp: "av1" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" })))
  f.central.startPeer.mockRejectedValueOnce(new Error("Access denied"))
  f.receive({ type: "offer", sdp: "h265" }); f.receive({ type: "connected" })
  await expect(session.ready).rejects.toThrow("Access denied")
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.failed).toHaveBeenCalledOnce()
})

test("capture alone cannot mark an undecodable stream ready", async () => {
  const f = fixture({ autoVideoReady: false })
  const session = f.open()
  const ready = vi.fn()
  void session.ready.then(ready)
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  expect(ready).not.toHaveBeenCalled()
  f.receive({ type: "videoReady" })
  await session.ready
})

test.each(["closed", "failed", "native"] as const)("%s before the start RPC rejects preserves encoder fallback", async source => {
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "av1" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (source === "native") {
    f.receive({ type: "error", error: "desktop input channel closed" })
  } else f.hostClosed(source)
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.failed).not.toHaveBeenCalled()
  starting.reject(Object.assign(new Error("AV1 encoder unavailable"), { reason: "encoder" }))
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" })))
  f.receive({ type: "offer", sdp: "h265" }); f.receive({ type: "connected" })
  await session.ready
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-2", { displayId: 7, control: true, audio: true })
})

test.each(["failed", "closed"] as const)("reports remote WebRTC state %s before requesting capture", async state => {
  const f = fixture()
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "offer" })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "answer", inputProtocol: "json-split" })))
  const event = { kind: "stateChanged", state } as const
  f.emit({ type: "peerEvent", peerId: "peer", event })
  await expect(session.ready).rejects.toThrow(`WebRTC connection ${state} before desktop capture was requested`)
  expect(f.central.startPeer).not.toHaveBeenCalled()
})

test("reports a remote failure while awaiting the first decoded frame", async () => {
  const f = fixture({ autoVideoReady: false })
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  const event = { kind: "stateChanged", state: "failed" } as const
  f.emit({ type: "peerEvent", peerId: "peer", event })
  await expect(session.ready).rejects.toThrow("WebRTC connection failed while waiting for the first decoded frame")
})

test.each(["success", "denied"])("a pending peer closure with RPC %s stays terminal", async outcome => {
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  f.hostClosed("closed")
  f.receive({ type: "candidate", candidate: { candidate: "late", sdpMid: "0" } })
  expect(f.central.candidatePeer).not.toHaveBeenCalled()
  if (outcome === "success") starting.resolve()
  else starting.reject(new Error("Access denied"))
  await expect(session.ready).rejects.toThrow(outcome === "success" ? "connection closed while starting desktop capture" : "Access denied")
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
})

test.each(["encoder", "decoder"] as const)("%s diagnostics after host closure still select the next codec", async reason => {
  const f = fixture({ viewerCodecs: ["av1", "h265"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "av1" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  f.hostClosed("failed")
  const event = { kind: "error", error: "AV1 failed", reason } as const
  if (reason === "encoder") f.emit({ type: "peerEvent", peerId: "peer", event })
  else f.receive({ type: "error", error: "AV1 failed", reason })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" })))
  starting.resolve()
  f.receive({ type: "offer", sdp: "h265" }); f.receive({ type: "connected" })
  await session.ready
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-2", { displayId: 7, control: true, audio: true })
})

test.each(["Access revoked", "expired", "peer_closed"])("%s during capture startup takes effect immediately", async reason => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"], grantLifetimeMs: 10_000 })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (reason === "peer_closed") f.receive({ type: "error", error: "local transport closed" })
  else f.hostClosed("closed")
  if (reason === "expired") await vi.advanceTimersByTimeAsync(10_000)
  else f.emit({ type: "peerRevoked", peerId: "peer", reason })
  await expect(session.ready).rejects.toThrow(reason)
  expect(f.child.close).not.toHaveBeenCalled()
  starting.reject(Object.assign(new Error("late encoder failure"), { reason: "encoder" }))
  await Promise.resolve()
  expect(f.spawn).toHaveBeenCalledOnce()
})

test.each(["local", "remote"])("%s disconnect grace during capture startup preserves encoder fallback", async side => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "av1" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (side === "local") f.receive({ type: "disconnected" })
  else f.emit({ type: "peerEvent", peerId: "peer", event: { kind: "stateChanged", state: "disconnected" } as never })
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.spawn).toHaveBeenCalledOnce()
  starting.reject(Object.assign(new Error("AV1 encoder unavailable"), { reason: "encoder" }))
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" })))
  f.receive({ type: "offer", sdp: "h265" }); f.receive({ type: "connected" })
  await session.ready
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
})

test.each(["local", "remote"])("%s expired grace stays terminal when capture startup succeeds", async side => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (side === "local") f.receive({ type: "disconnected" })
  else f.emit({ type: "peerEvent", peerId: "peer", event: { kind: "stateChanged", state: "disconnected" } as never })
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  starting.resolve()
  await expect(session.ready).rejects.toThrow("connection lost")
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
})

test.each(["disconnected", "failed"] as const)("the startup deadline closes a %s peer when capture startup never settles", async state => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (state === "disconnected") f.receive({ type: "disconnected" })
  else f.hostClosed(state)
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(f.failed).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS - PEER_DISCONNECT_GRACE_MS)
  await expect(session.ready).rejects.toThrow(state === "failed" ? "WebRTC connection failed while starting desktop capture" : "timed out")
  expect(f.child.close).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledOnce())
  starting.reject(Object.assign(new Error("late encoder error"), { reason: "encoder" }))
  await Promise.resolve()
  expect(f.spawn).toHaveBeenCalledOnce()
})

test.each(["local", "remote", "native", "peer_closed"])("user close after deferred %s failure cancels startup and fences a late encoder rejection", async source => {
  vi.useFakeTimers()
  const f = fixture({ viewerCodecs: ["av1", "h265", "h264"] })
  const starting = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(starting.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce())
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  if (source === "local") f.receive({ type: "disconnected" })
  else if (source === "remote") f.emit({ type: "peerEvent", peerId: "peer", event: { kind: "stateChanged", state: "disconnected" } as never })
  else if (source === "native") f.receive({ type: "error", error: "desktop input channel closed" })
  else f.hostClosed("closed")
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(f.child.close).not.toHaveBeenCalled()
  f.receive({ type: "closeRequested" })
  await expect(session.ready).rejects.toThrow("window closed")
  expect(f.child.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledOnce()
  expect(f.ended).toHaveBeenCalledOnce()
  starting.reject(Object.assign(new Error("late encoder failure"), { reason: "encoder" }))
  f.receive({ type: "closed" })
  await vi.advanceTimersByTimeAsync(DESKTOP_START_TIMEOUT_MS)
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.failed).not.toHaveBeenCalled()
})

async function connect(f: ReturnType<typeof fixture>, count = 1): Promise<void> {
  await vi.waitFor(() => expect(f.child.send.mock.calls.filter(([command]) => command.type === "start")).toHaveLength(count))
  const connected = () => f.child.send.mock.calls.filter(([command]) => command.type === "ui" && command.state.status === "connected").length
  const previous = connected()
  f.receive({ type: "offer", sdp: `offer-${count}` })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(connected()).toBeGreaterThan(previous))
}

test("display switching retains the window and waits for stopped plus remote grant release", async () => {
  const f = fixture({ autoStopped: false })
  const released = deferred<void>()
  f.central.closePeer.mockReturnValueOnce(released.promise)
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "selectDisplay", displayId: 8 })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith({ type: "stop" }))
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  released.resolve()
  await Promise.resolve()
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  f.receive({ type: "stopped" })
  await connect(f, 2)
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-2", { displayId: 8, control: true, audio: true })
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.central.machines).toHaveBeenNthCalledWith(2, "team")
  expect(f.central.rpc).toHaveBeenNthCalledWith(2, "team", "machine", "capabilities", {})
})

test("control changes update the live peer without restarting capture", async () => {
  const f = fixture()
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "setControl", control: false })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith({ type: "configure", control: false, audio: true }))
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", control: false, inputReady: false }) }))
  f.receive({ type: "setControl", control: true })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", control: true, inputReady: true }) })))
  expect(f.central.startPeer).toHaveBeenCalledExactlyOnceWith("peer", { displayId: 7, control: true, audio: true })
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.child.send).not.toHaveBeenCalledWith({ type: "stop" })
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("disconnect and reconnect keep the window and rediscover displays", async () => {
  const f = fixture()
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "disconnect" })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("peer"))
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.ended).not.toHaveBeenCalled()
  expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "disconnected", inputReady: false }) }))
  f.receive({ type: "reconnect" })
  await connect(f, 2)
  expect(f.central.rpc).toHaveBeenCalledTimes(2)
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("a replacement waits for a late grant and fences its unused start", async () => {
  const f = fixture()
  const grant = deferred<Awaited<ReturnType<typeof f.central.createPeer>>>()
  const released = deferred<void>()
  f.central.createPeer.mockReturnValueOnce(grant.promise)
  f.central.closePeer.mockReturnValueOnce(released.promise)
  f.open()
  await vi.waitFor(() => expect(f.central.createPeer).toHaveBeenCalledOnce())
  f.receive({ type: "selectDisplay", displayId: 8 })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith({ type: "stop" }))
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  grant.resolve({ peerId: "late", authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() }, iceServers: [] })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("late"))
  expect(f.child.send.mock.calls.some(([command]) => command.type === "start")).toBe(false)
  released.resolve()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start", width: 2560 })))
  expect(f.central.createPeer).toHaveBeenCalledTimes(2)
})

test.each([["linux", true], ["darwin", true], ["win32", true], ["win32", false]] as const)("UI metadata uses target %s and secure-attention capability %s", async (platform, secureAttention) => {
  const f = fixture()
  f.central.machines.mockResolvedValue([{ id: "machine", name: "Workstation", capabilities: { platform } }])
  f.central.rpc.mockResolvedValue({ displays: [{ id: 7, name: "Dell U2723QE (DP-1)", displayNumber: 2, width: 1920, height: 1080, codecs: ["h264"] }], audio: true, secureAttention } as never)
  const session = f.open({ locale: "zh-CN", theme: "light" })
  await session.opened
  await connect(f)
  await session.ready
  expect(f.child.send).toHaveBeenCalledWith({ type: "ui", state: expect.objectContaining({
    status: "connected", title: "Workstation", codec: "h264", control: true, inputReady: true,
    displays: [{ id: 7, name: "Dell U2723QE (DP-1)", displayNumber: 2, width: 1920, height: 1080 }], displayId: 7,
    secureAttention: platform === "win32" && secureAttention, locale: "zh-CN", theme: "light",
  }) })
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer", "offer-1", { codec: "h264", audio: true })
})

test("a view-only window can mute playback, sync audio to the host, and retain its preference across a display change", async () => {
  const f = fixture({ control: false })
  const session = f.open()
  await connect(f)
  await session.ready
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer", { displayId: 7, audio: true })
  f.receive({ type: "setAudioMuted", muted: true })
  expect(f.child.send).toHaveBeenCalledWith({
    type: "ui", state: expect.objectContaining({ audioAvailable: true, audioMuted: true, control: false }),
  })
  expect(f.child.send).toHaveBeenCalledWith({ type: "configure", control: false, audio: false })
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  f.receive({ type: "selectDisplay", displayId: 8 })
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({
    type: "start", width: 2560, audio: true, audioMuted: true,
  })))
  f.receive({ type: "offer", sdp: "offer-2" })
  f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-2", { displayId: 8, audio: false }))
})

test("rapid mute toggles serialize host configure requests and unmuting resumes audio without touching control", async () => {
  const f = fixture({ autoConfigured: false })
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "setAudioMuted", muted: true })
  f.receive({ type: "setAudioMuted", muted: false })
  expect(f.child.send.mock.calls.filter(([command]) => command.type === "configure")).toEqual([
    [{ type: "configure", control: true, audio: false }],
  ])
  f.receive({ type: "configured", control: true, audio: false })
  expect(f.child.send).toHaveBeenLastCalledWith({ type: "configure", control: true, audio: true })
  f.receive({ type: "configured", control: true, audio: true })
  expect(f.central.closePeer).not.toHaveBeenCalled()
})

test("initial authorization failure is shown in the opened window and retry can recover", async () => {
  const f = fixture()
  f.central.createPeer.mockRejectedValueOnce(new Error("Access denied"))
  const session = f.open()
  await session.opened
  await expect(session.ready).rejects.toThrow("Access denied")
  expect(f.child.close).not.toHaveBeenCalled()
  expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "error", error: "Access denied" }) }))
  f.receive({ type: "reconnect" })
  await connect(f)
  expect(f.spawn).toHaveBeenCalledOnce()
  expect(f.ended).not.toHaveBeenCalled()
})

test("control edits during capture startup wait for the start RPC then configure in place", async () => {
  const f = fixture()
  const started = deferred<void>()
  f.central.startPeer.mockReturnValueOnce(started.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "offer" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  f.receive({ type: "setControl", control: false })
  expect(f.child.send).not.toHaveBeenCalledWith({ type: "configure", control: false, audio: true })
  started.resolve()
  await session.ready
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith({ type: "configure", control: false, audio: true }))
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", control: false, inputReady: false }) }))
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.central.createPeer).toHaveBeenCalledOnce()
})

test("a superseded cleanup failure cannot reject a newer queued connection", async () => {
  const f = fixture({ autoVideoReady: false })
  const released = deferred<void>()
  f.central.closePeer.mockReturnValueOnce(released.promise)
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  f.receive({ type: "offer", sdp: "old" }); f.receive({ type: "connected" })
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledOnce())
  f.receive({ type: "selectDisplay", displayId: 8 })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledOnce())
  f.receive({ type: "reconnect" })
  released.reject(new Error("Temporary release failure"))
  await vi.waitFor(() => expect(f.child.send.mock.calls.filter(([command]) => command.type === "start")).toHaveLength(2))
  expect(f.failed).not.toHaveBeenCalled()
  const states = f.child.send.mock.calls.flatMap(([command]) => command.type === "ui" ? [command.state] : [])
  expect(states.at(-1)).toMatchObject({ status: "connecting", control: true, displayId: 8 })
  f.receive({ type: "offer", sdp: "replacement" }); f.receive({ type: "connected" }); f.receive({ type: "videoReady" })
  await session.ready
  expect(f.central.closePeer).toHaveBeenCalledTimes(2)
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("view-only control enable waits for an acknowledgement and keeps video on rejection", async () => {
  const f = fixture({ control: false, autoConfigured: false })
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "setControl", control: true })
  expect(f.child.send).toHaveBeenLastCalledWith({ type: "configure", control: true, audio: true })
  const states = () => f.child.send.mock.calls.flatMap(([command]) => command.type === "ui" ? [command.state] : [])
  expect(states().at(-1)).toMatchObject({ status: "connected", control: true, inputReady: false })
  f.receive({ type: "configured", control: false, audio: true, error: "Control is not authorized" })
  expect(states().at(-1)).toMatchObject({ status: "connected", control: true, inputReady: false, settingsError: "Control is not authorized" })
  expect(f.failed).not.toHaveBeenCalled()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.central.createPeer).toHaveBeenCalledOnce()
})

test("rapid control edits serialize acknowledgements and do not replay stale readiness", async () => {
  const f = fixture({ autoConfigured: false })
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "setControl", control: false })
  f.receive({ type: "setControl", control: true })
  expect(f.child.send.mock.calls.filter(([command]) => command.type === "configure")).toEqual([[{ type: "configure", control: false, audio: true }]])
  f.receive({ type: "configured", control: false, audio: true })
  expect(f.child.send).toHaveBeenLastCalledWith({ type: "configure", control: true, audio: true })
  f.receive({ type: "inputReady" })
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ control: true, inputReady: false }) }))
  f.receive({ type: "configured", control: true, audio: true })
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", control: true, inputReady: true }) }))
  expect(f.central.closePeer).not.toHaveBeenCalled()
})

test("an incompatible display keeps the current stream and settings error survives control replies", async () => {
  const f = fixture({ autoConfigured: false })
  f.central.rpc.mockResolvedValue({ displays: [
    { id: 7, width: 1920, height: 1080, codecs: ["h264"] },
    { id: 8, width: 2560, height: 1440, codecs: ["av1"] },
  ], audio: true })
  const session = f.open()
  await connect(f)
  await session.ready
  f.receive({ type: "selectDisplay", displayId: 8 })
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", displayId: 7, settingsError: expect.stringContaining("No common") }) }))
  f.receive({ type: "setControl", control: false })
  f.receive({ type: "configured", control: false, audio: true })
  expect(f.child.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "ui", state: expect.objectContaining({ status: "connected", displayId: 7, settingsError: expect.stringContaining("No common") }) }))
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.child.send).not.toHaveBeenCalledWith({ type: "stop" })
  expect(f.failed).not.toHaveBeenCalled()
})

test("forcing PyroWave negotiates it directly, keeps it on reconnect and Auto stays on standard codecs", async () => {
  const f = fixture({ viewerCodecs: ["av1", "h265", "pyrowave"] })
  f.central.rpc.mockResolvedValue({ displays: [{ id: 7, width: 1920, height: 1080, codecs: ["h264", "h265", "pyrowave"] }], audio: false })
  f.open()
  await connect(f)
  const starts = () => f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "start" ? [cmd] : [])
  const state = () => f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "ui" ? [cmd.state] : []).at(-1)
  expect(state()).toMatchObject({ codec: "h265", codecPreference: "auto", availableCodecs: ["h265", "pyrowave"] })
  f.receive({ type: "selectCodec", codec: "av1" })
  expect(state()).toMatchObject({ status: "connected", codecPreference: "auto", settingsError: expect.stringContaining("unavailable") })
  expect(f.central.closePeer).not.toHaveBeenCalled()

  f.receive({ type: "selectCodec", codec: "pyrowave" })
  await connect(f, 2)
  expect(starts().at(-1)).toMatchObject({ codec: "pyrowave" })
  expect(starts().at(-1)).not.toHaveProperty("forceCodec")
  expect(f.central.offerPeer).toHaveBeenLastCalledWith("peer-2", "offer-2", { codec: "pyrowave", audio: false })
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-2", { displayId: 7, control: true, forceCodec: true })
  f.receive({ type: "selectCodec", codec: "pyrowave" })
  expect(state()).toMatchObject({ status: "connected", codec: "pyrowave", codecPreference: "pyrowave" })
  expect(starts()).toHaveLength(2)
  f.receive({ type: "reconnect" })
  await connect(f, 3)
  expect(starts().at(-1)).toMatchObject({ codec: "pyrowave" })
  expect(starts().at(-1)).not.toHaveProperty("forceCodec")

  f.receive({ type: "selectCodec", codec: "auto" })
  await connect(f, 4)
  expect(starts().at(-1)).toMatchObject({ codec: "h265" })
  expect(starts().at(-1)).not.toHaveProperty("forceCodec")
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer-4", { displayId: 7, control: true })
  expect(state()).toMatchObject({ status: "connected", codec: "h265", codecPreference: "auto" })
  expect(f.spawn).toHaveBeenCalledOnce()
})

test("a pinned standard codec keeps an incompatible display switch in place and surfaces codec failures", async () => {
  const f = fixture({ viewerCodecs: ["h264", "av1", "pyrowave"] })
  f.central.rpc.mockResolvedValue({ displays: [
    { id: 7, width: 1920, height: 1080, codecs: ["h264", "av1", "pyrowave"] },
    { id: 8, width: 2560, height: 1440, codecs: ["av1"] },
  ], audio: false })
  f.open()
  await connect(f)
  f.receive({ type: "selectCodec", codec: "h264" })
  await connect(f, 2)
  const start = f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "start" ? [cmd] : []).at(-1)
  expect(start).toMatchObject({ codec: "h264" })
  expect(start).not.toHaveProperty("forceCodec")
  f.receive({ type: "selectDisplay", displayId: 8 })
  const state = () => f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "ui" ? [cmd.state] : []).at(-1)
  expect(state()).toMatchObject({ status: "connected", codecPreference: "h264", displayId: 7, settingsError: expect.stringContaining("selected video codec") })
  f.receive({ type: "error", reason: "decoder", error: "Hardware decoder failed" })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("peer-2"))
  expect(state()).toMatchObject({ status: "error", codecPreference: "h264", error: "Hardware decoder failed" })
  expect(f.central.createPeer).toHaveBeenCalledTimes(2)
  f.receive({ type: "selectCodec", codec: "auto" })
  await connect(f, 3)
  expect(state()).toMatchObject({ status: "connected", codecPreference: "auto", codec: "av1" })
})

test("Auto never upgrades to PyroWave from a LAN probe or low-bandwidth signal", async () => {
  const f = fixture({ viewerCodecs: ["av1", "h264", "pyrowave"] })
  f.central.rpc.mockResolvedValue({
    displays: [{ id: 7, width: 1920, height: 1080, codecs: ["h264", "av1", "pyrowave"] }],
    audio: false,
  })
  const session = f.open()
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({
    type: "start",
    codec: "av1",
  })))
  const start = f.child.send.mock.calls
    .map(([cmd]) => cmd)
    .find((cmd): cmd is Extract<ViewerCommand, { type: "start" }> => cmd.type === "start")
  expect(start).toMatchObject({ type: "start", codec: "av1" })
  expect(start).not.toHaveProperty("pyrowaveProbeDelayMs")
  f.receive({ type: "offer", sdp: "offer-1" })
  f.receive({ type: "connected" })
  await session.ready
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer", "offer-1", { codec: "av1", audio: false })
  expect(f.central.createPeer).toHaveBeenCalledTimes(1)
  const event = { kind: "error", error: "PyroWave LAN bandwidth fell below threshold", reason: "lowBandwidth" } as const
  f.emit({ type: "peerEvent", peerId: "peer", event })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("peer"))
  const state = () => f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "ui" ? [cmd.state] : []).at(-1)
  expect(state()).toMatchObject({ status: "error", codecPreference: "auto", codec: "av1" })
  expect(f.central.createPeer).toHaveBeenCalledTimes(1)
})

test("native desktop startup overlaps discovery RPCs and prioritizes host candidates concurrently", async () => {
  const f = fixture()
  const machines = deferred<Awaited<ReturnType<typeof f.central.machines>>>()
  const capabilities = deferred<Awaited<ReturnType<typeof f.central.rpc>>>()
  f.central.machines.mockReturnValueOnce(machines.promise)
  f.central.rpc.mockReturnValueOnce(capabilities.promise)

  const uploads: ReturnType<typeof deferred<void>>[] = []
  const uploaded: string[] = []
  f.central.candidatePeer.mockImplementation((_peerId, candidate) => {
    uploaded.push(candidate.candidate)
    const gate = deferred<void>()
    uploads.push(gate)
    return gate.promise
  })

  const session = f.open()
  await vi.waitFor(() => expect(f.central.machines).toHaveBeenCalledOnce())
  expect(f.central.rpc).toHaveBeenCalledOnce()

  machines.resolve([{ id: "machine", name: "Workstation", capabilities: { platform: "linux" } }])
  capabilities.resolve({ displays: [{ id: 7, width: 1920, height: 1080, codecs: ["h264"] }], audio: true })

  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledWith(expect.objectContaining({ type: "start" })))
  const relay = "candidate:1 1 udp 16777295 203.0.113.1 40000 typ relay raddr 0.0.0.0 rport 0"
  const host = "candidate:2 1 udp 2122260223 192.168.1.20 50000 typ host"
  f.receive({ type: "candidate", candidate: { candidate: relay, sdpMid: "0" } })
  f.receive({ type: "candidate", candidate: { candidate: host, sdpMid: "0" } })
  f.receive({ type: "offer", sdp: "offer-1" })
  f.receive({ type: "connected" })

  await vi.waitFor(() => expect(uploaded).toHaveLength(2))
  expect(uploaded).toEqual([host, relay])
  for (const gate of uploads) gate.resolve()
  await session.ready
  expect(f.failed).not.toHaveBeenCalled()
})

test("Auto falls back to PyroWave when no standard codec is shared between viewer and display", async () => {
  const f = fixture({ viewerCodecs: ["av1", "pyrowave"] })
  f.central.rpc.mockResolvedValue({
    displays: [
      { id: 7, width: 1920, height: 1080, codecs: ["h264", "pyrowave"] },
    ],
    audio: false,
  })
  const session = f.open()
  await connect(f)
  await session.ready
  const start = f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "start" ? [cmd] : []).at(-1)
  expect(start).toMatchObject({ codec: "pyrowave" })
  expect(f.central.offerPeer).toHaveBeenLastCalledWith("peer", "offer-1", { codec: "pyrowave", audio: false })
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer", { displayId: 7, control: true, forceCodec: true })
  const state = f.child.send.mock.calls.flatMap(([cmd]) => cmd.type === "ui" ? [cmd.state] : []).at(-1)
  expect(state).toMatchObject({ status: "connected", codecPreference: "auto", codec: "pyrowave", availableCodecs: ["pyrowave"] })
})
