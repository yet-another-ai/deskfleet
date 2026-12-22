import { expect, test, vi } from "vitest"
import type { PluginListenerHandle } from "@capacitor/core"
import type { CentralApi } from "@deskfleet/client/central"
import type { NatTestResult } from "@deskfleet/client/network-diagnostics"
import {
  createCapacitorCapturePageApi,
  createCapacitorNativeDesktopApi,
  createCapacitorNetworkDiagnosticsApi,
  createCapacitorOutlineAudioApi,
  createCapacitorTelemetrySink,
  spawnCapacitorDesktopViewer,
  type CapturePageBridgePlugin,
  type OutlineAudioBridgePlugin,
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

test("createCapacitorNativeDesktopApi completes signaling handshake with the Capacitor plugin", async () => {
  let listener: ((data: { payload: string }) => void) | undefined
  const sent: { type: string }[] = []
  const plugin: ViewerBridgePlugin = {
    async addListener(_name, fn) {
      listener = fn
      return { remove: async () => {} }
    },
    async open() {
      listener?.({ payload: JSON.stringify({ type: "capabilities", codecs: ["h264"] }) })
    },
    async send({ command }) {
      const parsed = JSON.parse(command) as { type: string }
      sent.push(parsed)
      if (parsed.type === "start") {
        listener?.({ payload: JSON.stringify({ type: "offer", sdp: "v=0-offer" }) })
        listener?.({ payload: JSON.stringify({ type: "connected" }) })
      } else if (parsed.type === "answer") {
        listener?.({ payload: JSON.stringify({ type: "answerApplied" }) })
        listener?.({ payload: JSON.stringify({ type: "inputReady" }) })
        listener?.({ payload: JSON.stringify({ type: "videoReady" }) })
      }
    },
    async close() {},
  }

  const central = {
    onEvent: vi.fn(() => () => {}),
    machines: vi.fn(async () => [{ id: "machine", name: "Workstation" }]),
    rpc: vi.fn(async (_teamId: string, _machineId: string, method: string) => method === "systemStatus" ? { daemonVersion: "0.33.0" } : ({
      displays: [{ id: 1, width: 1920, height: 1080, codecs: ["h264"] }],
      audio: false,
    })),
    createPeer: vi.fn(async () => ({
      peerId: "peer-1",
      authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() },
      iceServers: [],
    })),
    offerPeer: vi.fn(async () => ({ sdp: "v=0-answer" })),
    candidatePeer: vi.fn(async () => {}),
    startPeer: vi.fn(async () => {}),
    closePeer: vi.fn(async () => {}),
  } as unknown as CentralApi

  const api = createCapacitorNativeDesktopApi(central, plugin)
  await api.open({
    target: { teamId: "team-1", machineId: "machine" },
    displayId: 1,
    control: true,
  })

  expect(central.offerPeer).toHaveBeenCalledWith("peer-1", "v=0-offer", {
    codec: "h264",
    audio: false,
  })
  expect(central.startPeer).toHaveBeenCalledWith("peer-1", {
    displayId: 1,
    control: true,
  })
  expect(sent.filter(item => item.type !== "ui").map(item => item.type)).toEqual(["start", "answer"])
  expect(sent).toContainEqual({ type: "answer", sdp: "v=0-answer", inputProtocol: "json-single" })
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
