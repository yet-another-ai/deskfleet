import type { PluginListenerHandle } from "@capacitor/core"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import { expect, test, vi } from "vitest"
import {
  createCapacitorPortsApi,
  PORTS_SERVICE_TIMEOUT_EVENT,
  type PortsBridgePlugin,
} from "./ports.ts"

const target = { teamId: "team-1", machineId: "machine-1" }

function createCentralFixture() {
  const listeners = new Set<(event: CentralEvent) => void>()
  const central = {
    onEvent: (listener: (event: CentralEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    createPeer: vi.fn(async () => ({
      peerId: "peer-remote",
      iceServers: [{ urls: ["stun:stun.example:3478"] }],
      authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() },
      relayDeniedReason: null,
    })),
    offerPeer: vi.fn(async () => ({ sdp: "v=0\r\nm=application 9 DTLS/SCTP 5000\r\na=mid:0\r\n" })),
    candidatePeer: vi.fn(async () => {}),
    closePeer: vi.fn(async () => {}),
  } as unknown as CentralApi & {
    createPeer: ReturnType<typeof vi.fn>
    offerPeer: ReturnType<typeof vi.fn>
    candidatePeer: ReturnType<typeof vi.fn>
    closePeer: ReturnType<typeof vi.fn>
  }
  return {
    central,
    emit: (event: CentralEvent) => {
      for (const listener of listeners) listener(event)
    },
  }
}

function createPluginFixture() {
  const listeners = new Set<(data: { payload: string }) => void>()
  const calls: Array<Record<string, unknown>> = []
  const remove = vi.fn(async () => {})
  const plugin: PortsBridgePlugin = {
    portsCall: vi.fn(async ({ request }) => {
      const parsed = JSON.parse(request) as Record<string, unknown>
      calls.push(parsed)
      if (parsed.op === "create") return { response: JSON.stringify({ result: { localPort: 42123 } }) }
      if (parsed.op === "offer") return { response: JSON.stringify({ result: { sdp: "v=0\r\nm=application 9 DTLS/SCTP 5000\r\na=mid:0\r\n" } }) }
      return { response: JSON.stringify({ result: { ok: true } }) }
    }),
    addListener: vi.fn(async (_eventName, listener) => {
      listeners.add(listener)
      return {
        remove: async () => {
          listeners.delete(listener)
          await remove()
        },
      } satisfies PluginListenerHandle
    }),
  }
  return {
    plugin,
    calls,
    remove,
    emit: (payload: Record<string, unknown>) => {
      const encoded = JSON.stringify(payload)
      for (const listener of listeners) listener({ payload: encoded })
    },
  }
}

test("bridges native WebRTC loopback port forwarding and closes cleanly", async () => {
  const { central, emit: emitCentral } = createCentralFixture()
  const { plugin, calls, remove, emit: emitPorts } = createPluginFixture()
  const ports = createCapacitorPortsApi(central, plugin)

  const pending = ports.start({ target, targetHost: "localhost", targetPort: 5173 })
  await vi.waitFor(() => expect(calls.some(call => call.op === "answer")).toBe(true))
  const peerId = String(calls.find(call => call.op === "create")!.peerId)

  emitPorts({ peerId: "other-peer", kind: "error", error: "ignored" })
  emitPorts({ peerId, kind: "iceCandidate", candidate: { candidate: "candidate:1", sdpMid: "0", sdpMlineIndex: 0 } })
  emitPorts({ peerId, kind: "open" })

  const forward = await pending
  expect(forward).toMatchObject({ localHost: "127.0.0.1", localPort: 42123, targetHost: "localhost", targetPort: 5173 })
  expect(calls.find(call => call.op === "create")).toMatchObject({
    op: "create",
    targetHost: "localhost",
    targetPort: 5173,
    localPort: 0,
  })
  await vi.waitFor(() => expect(central.candidatePeer).toHaveBeenCalledOnce())

  emitCentral({
    type: "peerEvent",
    peerId: "peer-remote",
    event: { kind: "iceCandidate", candidate: { candidate: "candidate:remote", sdpMid: "0", sdpMlineIndex: 0 } },
  })
  await vi.waitFor(() => expect(calls.some(call => call.op === "candidate")).toBe(true))

  await ports.stop(forward.id)
  expect(calls.some(call => call.op === "close" && call.peerId === peerId)).toBe(true)
  expect(remove).toHaveBeenCalledOnce()
  expect(central.closePeer).toHaveBeenCalledWith("peer-remote")
})

test("closes native peer and listener when setup is aborted or native returns an error", async () => {
  const { central, emit: emitCentral } = createCentralFixture()
  const { plugin, calls, remove } = createPluginFixture()
  let resolveCreate!: (value: { response: string }) => void
  vi.mocked(plugin.portsCall).mockImplementationOnce(async ({ request }) => {
    calls.push(JSON.parse(request) as Record<string, unknown>)
    return new Promise(resolve => { resolveCreate = resolve })
  })
  const ports = createCapacitorPortsApi(central, plugin)

  const pending = ports.start({ target, targetPort: 3000 })
  const rejected = expect(pending).rejects.toThrow("cancelled")
  await vi.waitFor(() => expect(calls.some(call => call.op === "create")).toBe(true))
  const peerId = String(calls[0]!.peerId)

  emitCentral({ type: "accountChanged" })
  resolveCreate({ response: JSON.stringify({ result: { localPort: 43000 } }) })
  await rejected
  await vi.waitFor(() => {
    expect(remove).toHaveBeenCalledOnce()
    expect(calls.filter(call => call.op === "close" && call.peerId === peerId)).toHaveLength(1)
  })

  vi.mocked(plugin.portsCall).mockResolvedValueOnce({ response: JSON.stringify({ error: "bind failed" }) })
  await expect(ports.start({ target, targetPort: 3000 })).rejects.toThrow("bind failed")
})

test("serviceTimeout retires all active forwards and dispatches one UI event via the shared listener", async () => {
  const { central } = createCentralFixture()
  const { plugin, calls, remove, emit: emitPorts } = createPluginFixture()
  const ports = createCapacitorPortsApi(central, plugin)

  const pending = ports.start({ target, targetHost: "localhost", targetPort: 5173 })
  await vi.waitFor(() => expect(calls.some(call => call.op === "answer")).toBe(true))
  const peerId = String(calls.find(call => call.op === "create")!.peerId)
  emitPorts({ peerId, kind: "open" })
  await pending

  const pending2 = ports.start({ target, targetHost: "127.0.0.1", targetPort: 8080 })
  await vi.waitFor(() => expect(calls.filter(call => call.op === "answer")).toHaveLength(2))
  const peerId2 = String(calls.filter(call => call.op === "create")[1]!.peerId)
  emitPorts({ peerId: peerId2, kind: "open" })
  await pending2
  expect(await ports.list()).toHaveLength(2)
  expect(plugin.addListener).toHaveBeenCalledOnce()

  const eventTarget = new EventTarget()
  vi.stubGlobal("window", eventTarget)
  const timeoutEvents: CustomEvent[] = []
  const onTimeout = (event: Event) => { timeoutEvents.push(event as CustomEvent) }
  eventTarget.addEventListener(PORTS_SERVICE_TIMEOUT_EVENT, onTimeout)
  try {
    emitPorts({
      kind: "serviceTimeout",
      error: "Port forwarding stopped because Android reached its background service time limit.",
    })
    await vi.waitFor(async () => expect(await ports.list()).toHaveLength(0), { timeout: 500 })
    expect(timeoutEvents).toHaveLength(1)
    expect(timeoutEvents[0]!.detail).toEqual({
      error: "Port forwarding stopped because Android reached its background service time limit.",
    })
    expect(remove).toHaveBeenCalledOnce()
  } finally {
    eventTarget.removeEventListener(PORTS_SERVICE_TIMEOUT_EVENT, onTimeout)
    vi.unstubAllGlobals()
  }
})

test("retires an active forward when native emits a peer error", async () => {
  const { central } = createCentralFixture()
  const { plugin, calls, emit: emitPorts } = createPluginFixture()
  const ports = createCapacitorPortsApi(central, plugin)

  const pending = ports.start({ target, targetHost: "localhost", targetPort: 3000 })
  await vi.waitFor(() => expect(calls.some(call => call.op === "answer")).toBe(true))
  const peerId = String(calls.find(call => call.op === "create")!.peerId)
  emitPorts({ peerId, kind: "open" })
  await pending
  expect(await ports.list()).toHaveLength(1)

  emitPorts({ peerId, kind: "error", error: "Port forwarding peer closed" })
  await vi.waitFor(async () => expect(await ports.list()).toHaveLength(0))
})
