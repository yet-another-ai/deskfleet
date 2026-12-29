import { expect, test, vi } from "vitest"
import type { PluginListenerHandle } from "@capacitor/core"
import type { CentralApi } from "@deskfleet/client/central"
import type { NatTestResult } from "@deskfleet/client/network-diagnostics"
import {
  createCapacitorCapturePageApi,
  createCapacitorNativeDesktopApi,
  createCapacitorNetworkDiagnosticsApi,
  createCapacitorOutlineAudioApi,
  createCapacitorShareFileApi,
  createCapacitorTelemetrySink,
  spawnCapacitorDesktopViewer,
  type CapturePageBridgePlugin,
  type OutlineAudioBridgePlugin,
  type ShareFileBridgePlugin,
  type TelemetryBridgePlugin,
  type ViewerBridgePlugin,
} from "./index.ts"

test("spawnCapacitorDesktopViewer registers viewerEvent listener before opening and forwards commands", async () => {
  const order: string[] = []
  let listener: ((data: { payload: string }) => void) | undefined
  const remove = vi.fn(async () => {
    order.push("remove")
  })
  const plugin: ViewerBridgePlugin = {
    async addListener(_name, fn) {
      order.push("addListener")
      listener = fn
      return { remove }
    },
    async open() {
      order.push("open")
      listener?.({ payload: JSON.stringify({ type: "capabilities", codecs: ["h264", "av1"] }) })
    },
    async send({ command }) {
      order.push(`send:${JSON.parse(command).type}`)
    },
    async close() {
      order.push("close")
    },
  }

  const events: unknown[] = []
  const viewer = spawnCapacitorDesktopViewer(event => {
    events.push(event)
  }, plugin)

  viewer.send({
    type: "start",
    title: "DeskFleet",
    codec: "av1",
    width: 1920,
    height: 1080,
    control: true,
    audio: true,
    audioMuted: false,
    relayOnly: false,
    iceServers: [],
  })
  await new Promise(resolve => setTimeout(resolve, 10))

  expect(order.slice(0, 3)).toEqual(["addListener", "open", "send:start"])
  expect(events).toEqual([{ type: "capabilities", codecs: ["h264", "av1"] }])

  await viewer.close()
  expect(order.slice(3)).toEqual(["remove", "close"])
})

function fakeDesktopCentral(
  machines: { id: string; name: string; displays: { id: number; name?: string; displayNumber?: number }[] }[],
) {
  let peerCount = 0
  return {
    onEvent: vi.fn(() => () => {}),
    machines: vi.fn(async () => machines.map(({ id, name }) => ({ id, name }))),
    rpc: vi.fn(async (_teamId: string, machineId: string, method: string) => {
      if (method === "systemStatus") return { daemonVersion: "0.33.0" }
      const host = machines.find(item => item.id === machineId)
      return {
        displays: (host?.displays ?? [{ id: 1 }]).map(d => ({ ...d, width: 1920, height: 1080, codecs: ["h264"] })),
        audio: false,
      }
    }),
    createPeer: vi.fn(async () => ({
      peerId: `peer-${++peerCount}`,
      authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() },
      iceServers: [],
    })),
    offerPeer: vi.fn(async () => ({ sdp: "v=0-answer" })),
    candidatePeer: vi.fn(async () => {}),
    startPeer: vi.fn(async () => {}),
    closePeer: vi.fn(async () => {}),
  } as unknown as CentralApi
}

function fakeSignalingPlugin(hooks: {
  onOpen?: (sessionId?: string) => void
  onPresent?: (sessionId: string) => void
  onSend?: (sessionId: string | undefined, command: { type: string }) => void
  onClose?: (sessionId?: string) => void
} = {}) {
  const listeners = new Set<(data: { sessionId?: string; payload: string }) => void>()
  const emit = (sessionId: string | undefined, event: unknown) => {
    const payload = JSON.stringify(event)
    for (const fn of listeners) fn(sessionId !== undefined ? { sessionId, payload } : { payload })
  }
  const plugin: ViewerBridgePlugin = {
    async addListener(_name, fn) {
      listeners.add(fn)
      return { remove: async () => { listeners.delete(fn) } }
    },
    async open(options) {
      hooks.onOpen?.(options?.sessionId)
      emit(options?.sessionId, { type: "capabilities", codecs: ["h264"] })
    },
    async present({ sessionId }) {
      hooks.onPresent?.(sessionId)
      emit(sessionId, { type: "presentationChanged", presentation: "fullscreen" })
    },
    async send({ sessionId, command }) {
      const parsed = JSON.parse(command) as { type: string }
      hooks.onSend?.(sessionId, parsed)
      if (parsed.type === "start") {
        emit(sessionId, { type: "offer", sdp: "v=0-offer" })
        emit(sessionId, { type: "connected" })
      } else if (parsed.type === "answer") {
        emit(sessionId, { type: "answerApplied" })
        emit(sessionId, { type: "inputReady" })
        emit(sessionId, { type: "videoReady" })
      }
    },
    async close(options) {
      hooks.onClose?.(options?.sessionId)
    },
  }
  return { plugin, emit }
}

test("createCapacitorNativeDesktopApi completes signaling handshake in single-session mode without exposing sidebar sessions", async () => {
  const sent: { type: string }[] = []
  const { plugin } = fakeSignalingPlugin({ onSend: (_id, cmd) => { sent.push(cmd) } })
  const central = fakeDesktopCentral([{ id: "machine", name: "Workstation", displays: [{ id: 1 }] }])

  const api = createCapacitorNativeDesktopApi(central, plugin)
  expect(api.getActive).toBeUndefined()
  await api.open({ target: { teamId: "team-1", machineId: "machine" }, displayId: 1, control: true })

  expect(central.offerPeer).toHaveBeenCalledWith("peer-1", "v=0-offer", { codec: "h264", audio: false })
  expect(central.startPeer).toHaveBeenCalledWith("peer-1", { displayId: 1, control: true })
  expect(sent.filter(item => item.type !== "ui").map(item => item.type)).toEqual(["start", "answer"])
  expect(sent).toContainEqual({ type: "answer", sdp: "v=0-answer", inputProtocol: "json-single" })
})

test("createCapacitorNativeDesktopApi coexists multiple sessions, reuses matching targets via present, and tracks drawer/hidden state", async () => {
  const opened: string[] = []
  const presented: string[] = []
  const closed: string[] = []
  const { plugin, emit } = fakeSignalingPlugin({
    onOpen: id => { opened.push(id ?? "default") },
    onPresent: id => { presented.push(id) },
    onClose: id => { closed.push(id ?? "default") },
  })
  const central = fakeDesktopCentral([
    { id: "m1", name: "Mac Studio", displays: [{ id: 1, name: "Studio Display" }, { id: 2, name: "Sidecar" }] },
    { id: "m2", name: "Linux Box", displays: [{ id: 1 }] },
  ])

  const api = createCapacitorNativeDesktopApi(central, plugin, { multiSession: true })
  await api.open({ target: { teamId: "team-1", machineId: "m1" }, displayId: 1, control: true })
  expect(api.getActive!()).toEqual([
    {
      sessionId: "desktop-1",
      target: { teamId: "team-1", machineId: "m1" },
      displayId: 1,
      title: "Mac Studio",
      display: "Studio Display",
      status: "connected",
      presentation: "fullscreen",
    },
  ])

  emit("desktop-1", { type: "presentationChanged", presentation: "drawer" })
  expect(api.getActive!()[0]?.presentation).toBe("drawer")
  emit("desktop-1", { type: "presentationChanged", presentation: "hidden" })
  expect(api.getActive!()[0]?.presentation).toBe("hidden")

  await api.open({ target: { teamId: "team-1", machineId: "m2" }, displayId: 1, control: true })
  expect(api.getActive!().map(s => ({ id: s.sessionId, presentation: s.presentation, display: s.display }))).toEqual([
    { id: "desktop-1", presentation: "hidden", display: "Studio Display" },
    { id: "desktop-2", presentation: "fullscreen", display: undefined },
  ])

  // Re-opening the same (teamId, machineId, displayId) presents desktop-1 instead of creating a duplicate peer.
  await api.open({ target: { teamId: "team-1", machineId: "m1" }, displayId: 1, control: true })
  expect(opened).toEqual(["desktop-1", "desktop-2"])
  expect(presented).toEqual(["desktop-1"])
  expect(central.createPeer).toHaveBeenCalledTimes(2)

  // Opening display 2 on m1 creates a distinct session while keeping display 1 alive.
  await api.open({ target: { teamId: "team-1", machineId: "m1" }, displayId: 2, control: true })
  expect(api.getActive!()).toHaveLength(3)

  await api.disconnect!("desktop-2")
  expect(closed).toEqual(["desktop-2"])
  expect(api.getActive!().map(s => s.sessionId)).toEqual(["desktop-1", "desktop-3"])
})

test("createCapacitorNetworkDiagnosticsApi selects the first compatible STUN server and forwards to the plugin", async () => {
  const result: NatTestResult = {
    server: "198.51.100.10:3478",
    localAddress: "192.0.2.2:54321",
    publicAddress: "203.0.113.5:62000",
    mapping: "endpoint-independent",
    filtering: "address-dependent",
    status: "complete",
    durationMs: 42,
  }
  const testNat = vi.fn(async () => result)
  const networkConfiguration = vi.fn(async () => ({
    stunUrls: ["stun:invalid?transport=tcp", "stun:stun.example.com", "stun:backup.example.com:3479"],
  }))
  const api = createCapacitorNetworkDiagnosticsApi({ networkConfiguration }, { testNat })

  await expect(api.testNat()).resolves.toEqual(result)
  expect(testNat).toHaveBeenCalledExactlyOnceWith({ server: "stun.example.com:3478" })

  networkConfiguration.mockResolvedValueOnce({ stunUrls: ["stun:[::1]:3478"] })
  await expect(api.testNat()).rejects.toThrow("no IPv4 UDP STUN server configured")
})

test("createCapacitorOutlineAudioApi decodes spectrum frames and stops forwarding after unsubscribe", async () => {
  let spectrumEmit: ((data: { sampleRate: number; bins: string }) => void) | undefined
  let stoppedEmit: (() => void) | undefined
  const removeBands = vi.fn(async () => {})
  const removeStopped = vi.fn(async () => {})
  const startOutlineAudio = vi.fn<OutlineAudioBridgePlugin["startOutlineAudio"]>()

  const plugin = {
    startOutlineAudio,
    stopOutlineAudio: vi.fn(async () => {}),
    outlineAudioStatus: vi.fn(async () => ({ supported: true, active: false })),
    addListener: vi.fn(async (eventName: string, fn: (data: never) => void): Promise<PluginListenerHandle> => {
      if (eventName === "outlineAudioBands") {
        spectrumEmit = fn as unknown as typeof spectrumEmit
        return { remove: removeBands }
      }
      stoppedEmit = fn as unknown as typeof stoppedEmit
      return { remove: removeStopped }
    }) as OutlineAudioBridgePlugin["addListener"],
  } satisfies OutlineAudioBridgePlugin

  const api = createCapacitorOutlineAudioApi(plugin)
  await expect(api.status()).resolves.toEqual({ supported: true, active: false })

  const receivedFrames: { sampleRate: number; bins: number[] }[] = []
  let stoppedCount = 0
  const offSpectrum = api.onSpectrum(frame => receivedFrames.push({
    sampleRate: frame.sampleRate,
    bins: Array.from(frame.bins),
  }))
  const offStopped = api.onStopped(() => { stoppedCount++ })
  await Promise.resolve()

  startOutlineAudio.mockResolvedValueOnce({ started: false })
  await expect(api.start()).resolves.toBe(false)

  startOutlineAudio.mockResolvedValueOnce({ started: true })
  await expect(api.start()).resolves.toBe(true)

  spectrumEmit?.({ sampleRate: 48_000, bins: btoa(String.fromCharCode(64, 192)) })
  stoppedEmit?.()
  expect(receivedFrames).toEqual([{ sampleRate: 48_000, bins: [64, 192] }])
  expect(stoppedCount).toBe(1)

  offSpectrum()
  offStopped()
  spectrumEmit?.({ sampleRate: 48_000, bins: btoa(String.fromCharCode(1)) })
  stoppedEmit?.()
  expect(receivedFrames).toHaveLength(1)
  expect(stoppedCount).toBe(1)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(removeBands).toHaveBeenCalledOnce()
  expect(removeStopped).toHaveBeenCalledOnce()
})

test("createCapacitorTelemetrySink forwards consent, user ID, and events to DeskFleetBridge", () => {
  const plugin: TelemetryBridgePlugin = {
    setTelemetryConsent: vi.fn(async () => ({ configured: true })),
    setTelemetryUserId: vi.fn(async () => ({ configured: true })),
    logTelemetryEvent: vi.fn(async () => ({ configured: true })),
  }
  const sink = createCapacitorTelemetrySink(plugin)
  sink.setConsent(true)
  sink.setUserId("user-99")
  sink.logEvent("machine_enrolled", { kind: "local" })

  expect(plugin.setTelemetryConsent).toHaveBeenCalledExactlyOnceWith({ enabled: true })
  expect(plugin.setTelemetryUserId).toHaveBeenCalledExactlyOnceWith({ userId: "user-99" })
  expect(plugin.logTelemetryEvent).toHaveBeenCalledExactlyOnceWith({
    name: "machine_enrolled",
    params: { kind: "local" },
  })
})

test("createCapacitorCapturePageApi forwards rect and decodes base64 PNG bytes", async () => {
  const capturePage = vi.fn<CapturePageBridgePlugin["capturePage"]>()
  const api = createCapacitorCapturePageApi({ capturePage })

  capturePage.mockResolvedValueOnce({ pngBase64: btoa(String.fromCharCode(137, 80, 78, 71)) })
  const bytes = await api({ x: 10, y: 20, width: 100, height: 50 })
  expect(capturePage).toHaveBeenCalledWith({ x: 10, y: 20, width: 100, height: 50 })
  expect(Array.from(bytes ?? [])).toEqual([137, 80, 78, 71])

  capturePage.mockResolvedValueOnce({ pngBase64: null })
  await expect(api()).resolves.toBeNull()
})

test("createCapacitorShareFileApi stages bounded Base64 chunks across DeskFleetBridge", async () => {
  const begin = vi.fn<ShareFileBridgePlugin["shareFileBegin"]>(async () => ({ exportId: "export-1" }))
  const append = vi.fn<ShareFileBridgePlugin["shareFileAppend"]>(async () => {})
  const present = vi.fn<ShareFileBridgePlugin["shareFilePresent"]>(async () => {})
  const abort = vi.fn<ShareFileBridgePlugin["shareFileAbort"]>(async () => {})
  const api = createCapacitorShareFileApi({
    shareFileBegin: begin,
    shareFileAppend: append,
    shareFilePresent: present,
    shareFileAbort: abort,
  })
  const payload = new Uint8Array(20_000)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251

  await api({ name: "screenshot.png", mimeType: "image/png", data: payload })

  expect(begin).toHaveBeenCalledExactlyOnceWith({ name: "screenshot.png", mimeType: "image/png" })
  expect(append).toHaveBeenCalledOnce()
  const decoded = Uint8Array.from(atob(append.mock.calls[0]?.[0].dataBase64 ?? ""), ch => ch.charCodeAt(0))
  expect(decoded).toEqual(payload)
  expect(present).toHaveBeenCalledExactlyOnceWith({ exportId: "export-1" })
  expect(abort).not.toHaveBeenCalled()
})
