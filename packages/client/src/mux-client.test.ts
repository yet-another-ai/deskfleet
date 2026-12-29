import { afterEach, expect, test, vi } from "vitest"
import { quintTraces } from "../../../scripts/quint-traces.ts"
import type { CentralApi, CentralEvent, Machine } from "./central.ts"
import { MachineMuxRegistry, supportsMachineMux, type MuxPeerFactory } from "./mux-client.ts"
import { MuxConnection, type MuxStream } from "./mux/connection.ts"
import { MUX_LABELS, MUX_PREVIEW_STOPPED, MUX_PROFILE, type MuxLane } from "@deskfleet/protocol/mux"
import { HttpError } from "./http-central.ts"
import { MuxDataChannel } from "./mux-data-channel.ts"
import { LocalDataChannel, type LocalChannelEvent, type LocalChannelsApi } from "./local-channels.ts"
import { PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"

const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n"
const target = { teamId: "team", machineId: "machine" }
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(close => close())); vi.useRealTimers() })

function fixture(capabilities: Record<string, unknown> = { mux: MUX_PROFILE, muxServer: MUX_PROFILE }, accept?: (stream: MuxStream) => void) {
  const listeners = new Set<(event: CentralEvent) => void>()
  const peers: Array<{ server: MuxConnection; streams: MuxStream[]; close: ReturnType<typeof vi.fn> }> = []
  const machine = { ...target, id: target.machineId, capabilities, online: true } as unknown as Machine
  let nextId = 0
  const central = {
    onEvent: (listener: (event: CentralEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    machines: vi.fn(async () => [machine]),
    createPeer: vi.fn(async () => ({ peerId: `peer-${++nextId}`, authorization: { actions: ["desktop:preview"], expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, iceServers: [], relayDeniedReason: "free_plan" })),
    offerPeer: vi.fn(async () => ({ sdp })), candidatePeer: vi.fn(async () => {}), closePeer: vi.fn(async () => {}),
  } as unknown as CentralApi
  const factory: MuxPeerFactory = vi.fn(async (_ice, events) => {
    const streams: MuxStream[] = []
    const server = new MuxConnection({ role: "server", send: async (lane, bytes) => { queueMicrotask(() => events.data(lane, bytes)) },
      accept: stream => { accept?.(stream); streams.push(stream); stream.onData = bytes => { void stream.send(bytes) } }, failed: events.fail })
    const close = vi.fn(async () => { server.close() })
    peers.push({ server, streams, close })
    return { offer: async () => sdp, answer: async () => {
      for (const lane of Object.keys(MUX_LABELS) as MuxLane[]) events.open(lane)
    }, candidate: async () => {}, send: async (lane: MuxLane, bytes: Uint8Array) => { queueMicrotask(() => server.receive(lane, bytes)) }, close }
  })
  const registry = new MachineMuxRegistry(central, factory)
  cleanup.push(() => registry.close())
  return { central, factory, registry, peers, machine, emit: (event: CentralEvent) => { for (const listener of listeners) listener(event) } }
}

test("two screens share one Mux grant and release it only after the final preview goes idle", async () => {
  vi.useFakeTimers()
  const f = fixture()
  const [left, right] = await Promise.all([f.registry.open(target, "preview"), f.registry.open(target, "preview")])
  expect(f.central.createPeer).toHaveBeenCalledExactlyOnceWith("team", "machine", "mux")
  const jpeg = new Uint8Array(24_000).fill(42)
  const frame = vi.fn()
  right!.onData = frame
  left!.close()
  await f.peers[0]!.streams[1]!.send(jpeg)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(frame).toHaveBeenCalledWith(jpeg)
  expect(f.central.closePeer).not.toHaveBeenCalled()
  right!.close()
  await vi.advanceTimersByTimeAsync(3_000)
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer-1")
})

test("opening a terminal during preview retirement keeps the shared connection", async () => {
  vi.useFakeTimers()
  const f = fixture()
  const preview = await f.registry.open(target, "preview")
  preview!.close()
  const terminal = await f.registry.open(target, "terminal")
  await vi.advanceTimersByTimeAsync(3_000)
  expect(terminal!.state).toBe("open")
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).not.toHaveBeenCalled()
})

test("a preview refresh after emergency stop gets a fresh grant while the old terminal drains", async () => {
  const f = fixture()
  const terminal = await f.registry.open(target, "terminal")
  const preview = await f.registry.open(target, "preview")
  const stopped = Promise.withResolvers<void>()
  preview!.onClose = () => stopped.resolve()
  f.peers[0]!.streams[1]!.close(new Error(MUX_PREVIEW_STOPPED))
  await stopped.promise
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  const [left, right] = await Promise.all([f.registry.open(target, "preview"), f.registry.open(target, "preview")])
  expect(f.central.createPeer).toHaveBeenCalledTimes(2)
  expect(f.central.closePeer).not.toHaveBeenCalled()
  const echo = Promise.withResolvers<string | Uint8Array>()
  terminal!.onData = echo.resolve
  await terminal!.send("still connected")
  expect(await echo.promise).toBe("still connected")
  terminal!.close()
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer-1")
  expect(left!.state).toBe("open")
  expect(right!.state).toBe("open")
})

test("a preview rejected during emergency stop is never replayed and the next request replaces the idle peer", async () => {
  const f = fixture(undefined, () => {
    if (f.peers.length === 1) throw new Error(MUX_PREVIEW_STOPPED)
  })
  await expect(f.registry.open(target, "preview")).rejects.toThrow("disconnected by host")
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer-1")
  expect((await f.registry.open(target, "preview"))!.state).toBe("open")
  expect(f.central.createPeer).toHaveBeenCalledTimes(2)
})

test("a stopped peer still counts toward the preview limit until its last sibling closes", async () => {
  const f = fixture()
  const terminal = await f.registry.open(target, "terminal")
  const preview = await f.registry.open(target, "preview")
  const machines = Array.from({ length: 11 }, (_, index) => ({ ...target, machineId: String(index) }))
  for (const machine of machines) f.registry.observe({ ...f.machine, id: machine.machineId })
  await Promise.all(machines.map(machine => f.registry.open(machine, "preview")))
  f.peers[0]!.streams[1]!.close(new Error(MUX_PREVIEW_STOPPED))
  await vi.waitFor(() => expect(preview!.state).toBe("closed"))
  await expect(f.registry.open(target, "preview")).rejects.toThrow("Too many machines")
  terminal!.close()
  expect((await f.registry.open(target, "preview"))!.state).toBe("open")
})

test("preview admission reclaims offscreen peers and leaves room for interactive use", async () => {
  const f = fixture()
  const machines = Array.from({ length: 14 }, (_, index) => ({ ...target, machineId: String(index) }))
  for (const machine of machines) f.registry.observe({ ...f.machine, id: machine.machineId })
  const streams = await Promise.all(machines.slice(0, 12).map(machine => f.registry.open(machine, "preview")))
  await expect(f.registry.open(machines[12]!, "preview")).rejects.toThrow("Too many machines")
  expect((await f.registry.open(machines[1]!, "preview"))!.state).toBe("open")
  // Reclaiming an offscreen preview must not race a terminal reusing it.
  streams[2]!.close()
  const terminal = f.registry.open(machines[2]!, "terminal")
  await expect(f.registry.open(machines[12]!, "preview")).rejects.toThrow("Too many machines")
  expect((await terminal)!.state).toBe("open")
  const release = Promise.withResolvers<void>()
  vi.mocked(f.central.closePeer).mockReturnValueOnce(release.promise)
  streams[0]!.close()
  const replacement = f.registry.open(machines[12]!, "preview")
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer-1")
  expect(f.central.createPeer).toHaveBeenCalledTimes(12)
  release.resolve()
  expect((await replacement)!.state).toBe("open")
  expect((await f.registry.open(machines[13]!, "agent"))!.state).toBe("open")
})

test("a grant without preview access cannot send a new stream type on an existing terminal peer", async () => {
  const f = fixture()
  vi.mocked(f.central.createPeer).mockResolvedValueOnce({
    peerId: "legacy", authorization: { actions: ["terminal:read"], expiresAt: new Date(Date.now() + 60_000).toISOString() } as never, iceServers: [],
  })
  const terminal = await f.registry.open(target, "terminal")
  expect(await f.registry.open(target, "preview")).toBeUndefined()
  expect(f.peers[0]!.streams.map(stream => stream.purpose)).toEqual(["terminal"])
  expect(terminal!.state).toBe("open")
})

test("concurrent Agent, terminal views and files share one authorized peer, retaining independent streams", async () => {
  const f = fixture()
  const streams = await Promise.all(["agent", "terminal", "terminal", "files"].map(purpose => f.registry.open(target, purpose as "agent" | "terminal" | "files")))
  expect(f.central.createPeer).toHaveBeenCalledExactlyOnceWith("team", "machine", "mux")
  expect(f.factory).toHaveBeenCalledOnce()
  expect(f.central.machines).toHaveBeenCalledOnce()
  expect(new Set(streams.map(stream => stream!.id)).size).toBe(4)
  streams[1]!.close()
  const receive = vi.fn()
  streams[2]!.onData = receive
  await streams[2]!.send("echo")
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith("echo"))
  expect(f.peers[0]!.close).not.toHaveBeenCalled()
  expect((await f.registry.open(target, "terminal"))!.state).toBe("open")
  expect(f.factory).toHaveBeenCalledOnce()
})

test.each([{}, { mux: MUX_PROFILE }, { muxServer: MUX_PROFILE }, { mux: "future", muxServer: MUX_PROFILE }])("missing/mismatched client-visible support uses legacy without trying a Mux grant: %j", async capabilities => {
  const f = fixture(capabilities)
  expect(supportsMachineMux(f.machine)).toBe(false)
  expect(await f.registry.open(target, "terminal")).toBeUndefined()
  expect(f.central.createPeer).not.toHaveBeenCalled()
  expect(f.factory).not.toHaveBeenCalled()
})

test("only explicit unsupported grant errors select legacy and cache the result", async () => {
  const f = fixture()
  vi.mocked(f.central.createPeer).mockRejectedValueOnce(new HttpError(400, "unsupported peer purpose", undefined, "invalid_request"))
  expect(await f.registry.open(target, "agent")).toBeUndefined()
  f.registry.observe(f.machine)
  expect(await f.registry.open(target, "files")).toBeUndefined()
  expect(f.central.createPeer).toHaveBeenCalledOnce()
})

test("a Mux peer cannot open logical streams before every physical lane opens", async () => {
  vi.useFakeTimers()
  const f = fixture()
  const send = vi.fn(async () => {}), close = vi.fn(async () => {})
  vi.mocked(f.factory).mockImplementationOnce(async (_ice, events) => ({
    offer: async () => sdp,
    answer: async () => {
      for (const lane of Object.keys(MUX_LABELS) as MuxLane[]) if (lane !== "bulk") events.open(lane)
    },
    candidate: async () => {}, send, close,
  }))
  const rejected = expect(f.registry.open(target, "terminal")).rejects.toThrow("Direct connection failed")
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  await rejected
  expect(send).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer-1")
})

test("a daemon rollback rejects the offer explicitly and releases the unused peer before fallback", async () => {
  const f = fixture()
  vi.mocked(f.central.offerPeer).mockImplementationOnce(async () => {
    f.emit({ type: "peerRevoked", peerId: "peer-1", reason: "negotiation_failed" })
    throw new HttpError(422, "Unsupported peer purpose", undefined, "daemon_error")
  })
  expect(await f.registry.open(target, "terminal")).toBeUndefined()
  expect(f.peers[0]!.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledWith("peer-1")
  expect(f.peers[0]!.streams).toHaveLength(0)
})

test.each([new HttpError(403, "forbidden"), new Error("network failed"), new HttpError(400, "invalid grant")])("authorization/network/protocol failures never trigger legacy fallback: %s", async error => {
  const f = fixture()
  vi.mocked(f.central.createPeer).mockRejectedValueOnce(error)
  await expect(f.registry.open(target, "agent")).rejects.toBe(error)
  expect(f.factory).not.toHaveBeenCalled()
})

test("signaling loss retains streams, while revocation closes all streams without replaying requests", async () => {
  const f = fixture()
  const first = (await f.registry.open(target, "agent"))!, second = (await f.registry.open(target, "terminal"))!
  f.emit({ type: "connection", connected: false })
  expect(first.state).toBe("open")
  f.emit({ type: "peerRevoked", peerId: "peer-1", reason: "revoked" })
  expect(first.state).toBe("closed"); expect(second.state).toBe("closed")
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(f.peers[0]!.close).toHaveBeenCalledOnce())
})

test("losing an established direct Agent stream permits reconnect and a fresh setup failure reports its relay denial", async () => {
  const f = fixture()
  const stream = await f.registry.open(target, "agent")
  vi.mocked(f.factory).mock.calls[0]![1].state("failed")
  expect(stream?.error?.message).toBe("Machine connection lost")

  vi.mocked(f.central.offerPeer).mockImplementationOnce(async () => {
    vi.mocked(f.factory).mock.calls[1]![1].state("failed")
    return { sdp }
  })
  await expect(f.registry.open(target, "agent")).rejects.toMatchObject({ relayDeniedReason: "free_plan" })
})

test("Team scopes and changed accounts never reuse a peer or capability cache", async () => {
  const f = fixture()
  f.registry.observe({ ...f.machine, teamId: "other" })
  const first = (await f.registry.open(target, "terminal"))!
  const other = (await f.registry.open({ ...target, teamId: "other" }, "agent"))!
  expect(f.factory).toHaveBeenCalledTimes(2)
  f.emit({ type: "accountChanged" })
  expect(first.state).toBe("closed"); expect(other.state).toBe("closed")
  await f.registry.open(target, "terminal")
  expect(f.factory).toHaveBeenCalledTimes(3)
  expect(f.central.machines).toHaveBeenCalledTimes(2)
})

test("an account change during grant creation closes the late grant before creating a peer", async () => {
  const f = fixture()
  let grant!: (value: Awaited<ReturnType<CentralApi["createPeer"]>>) => void
  vi.mocked(f.central.createPeer).mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
  const opening = f.registry.open(target, "agent")
  const rejected = expect(opening).rejects.toThrow("account changed")
  await vi.waitFor(() => expect(grant).toBeTypeOf("function"))
  f.emit({ type: "accountChanged" })
  await rejected
  grant({ peerId: "late", authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() } as never, iceServers: [] })
  await vi.waitFor(() => expect(f.central.closePeer).toHaveBeenCalledWith("late"))
  expect(f.factory).not.toHaveBeenCalled()
})

test("closing during a stalled capability lookup settles without waiting for the network", async () => {
  const f = fixture()
  vi.mocked(f.central.machines).mockReturnValueOnce(new Promise(() => {}))
  const opening = f.registry.open(target, "terminal")
  const rejected = expect(opening).rejects.toThrow("account changed")
  await f.registry.close()
  await rejected
  expect(f.factory).not.toHaveBeenCalled()
})

test("DataChannel facade forwards text/binary messages and closing a view preserves its sibling", async () => {
  const f = fixture()
  const channel = new MuxDataChannel(() => f.registry.open(target, "terminal"))
  const second = new MuxDataChannel(() => f.registry.open(target, "agent"))
  const receive = vi.fn()
  channel.onmessage = event => receive(event.data)
  await vi.waitFor(() => expect(channel.readyState).toBe("open"))
  channel.send("text")
  channel.send(new Uint8Array([1, 2, 3]))
  await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2))
  expect(receive.mock.calls[0]![0]).toBe("text")
  expect(new Uint8Array(receive.mock.calls[1]![0])).toEqual(new Uint8Array([1, 2, 3]))
  channel.close()
  expect(second.readyState).toBe("open")
  expect(f.peers[0]!.close).not.toHaveBeenCalled()
  second.close()
})

test("closing a DataChannel before opening releases its late stream", async () => {
  const f = fixture()
  const channel = new MuxDataChannel(() => f.registry.open(target, "terminal"))
  channel.close()
  await vi.waitFor(() => expect(f.peers[0]?.streams[0]?.state).toBe("closed"))
  expect(channel.readyState).toBe("closed")
})

test("a logical open deadline releases the stream without closing its shared physical peer", async () => {
  vi.useFakeTimers()
  const f = fixture(), close = vi.fn(async () => {})
  vi.mocked(f.factory).mockImplementationOnce(async (_ice, events) => ({
    offer: async () => sdp, answer: async () => { for (const lane of Object.keys(MUX_LABELS) as MuxLane[]) events.open(lane) },
    candidate: async () => {}, send: async () => {}, close,
  }))
  const opening = f.registry.open(target, "terminal")
  const rejected = expect(opening).rejects.toThrow("stream opening timed out")
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  await rejected
  expect(close).not.toHaveBeenCalled()
})

test("opening a stream on a disconnected peer evicts the dead peer after a short probe timeout", async () => {
  vi.useFakeTimers()
  const f = fixture(), close = vi.fn(async () => {})
  let peerEvents!: Parameters<MuxPeerFactory>[1]
  vi.mocked(f.factory).mockImplementationOnce(async (_ice, events) => {
    peerEvents = events
    return {
      offer: async () => sdp, answer: async () => { for (const lane of Object.keys(MUX_LABELS) as MuxLane[]) events.open(lane) },
      candidate: async () => {}, send: async () => {}, close,
    }
  })
  // Establish the peer first, then transition ICE to disconnected and stall new stream opens.
  const first = f.registry.open(target, "terminal")
  const firstRejected = expect(first).rejects.toThrow("stream opening timed out")
  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  await firstRejected
  peerEvents.state("disconnected")

  const stalled = f.registry.open(target, "terminal")
  const rejected = expect(stalled).rejects.toThrow(/stream opening timed out|peer disconnected/)
  await vi.advanceTimersByTimeAsync(5_000)
  await rejected
  expect(close).toHaveBeenCalledOnce()

  const recovered = await f.registry.open(target, "terminal")
  expect(recovered?.state).toBe("open")
  expect(f.factory).toHaveBeenCalledTimes(2)
})

test("bridge data queued before open is delivered after facade open without being lost", async () => {
  let emit!: (event: LocalChannelEvent) => void
  const bridge: LocalChannelsApi = {
    onEvent: listener => { emit = listener; return () => {} }, close: async () => {}, send: async () => {},
    open: async () => { emit({ connectionId: "view", kind: "message", data: "early" }) },
  }
  const channel = new MuxDataChannel(() => new LocalDataChannel(bridge, { ...target, connectionId: "view", purpose: "terminal" }))
  const order: string[] = []
  channel.onopen = () => order.push("open")
  channel.onmessage = event => order.push(event.data as string)
  await vi.waitFor(() => expect(order).toEqual(["open", "early"]))
  channel.close()
})

interface MuxStep {
  op: string
  target: "s1" | "s2"
  mode: { peer_open: boolean; profile: string; signaling: boolean }
  stream: Record<"s1" | "s2", { open: boolean }>
}

// Logical streams and fallback belong to the registry. The native replay
// checks the same traces at the four underlying SCTP channels.
for (const { file, steps } of quintTraces<MuxStep>("mux_streams")) {
  test(`Quint Mux streams ${file}`, async () => {
    vi.useFakeTimers()
    const f = fixture()
    const streams = new Map<string, MuxStream>()
    for (const { op, target: id, mode, stream } of steps) {
      switch (op) {
        case "choose_fixed4": {
          // The registry lazily establishes its peer on the first open.
          const probe = await f.registry.open(target, "agent")
          expect(probe?.state).toBe("open")
          probe!.close()
          break
        }
        case "open_as": {
          const opened = await f.registry.open(target, id === "s1" ? "agent" : "terminal")
          expect(opened).toBeDefined()
          streams.set(id, opened!)
          break
        }
        case "close_as": streams.get(id)!.close(); break
        case "signaling_down":
        case "signaling_up": f.emit({ type: "connection", connected: mode.signaling }); break
        case "unsupported_profile":
          vi.mocked(f.central.createPeer).mockRejectedValueOnce(new HttpError(400, "unsupported peer purpose", undefined, "invalid_request"))
          expect(await f.registry.open(target, "terminal")).toBeUndefined()
          break
        case "auth_failure":
          if (f.peers.length) f.emit({ type: "peerRevoked", peerId: "peer-1", reason: "revoked" })
          vi.mocked(f.central.createPeer).mockRejectedValueOnce(new HttpError(403, "forbidden"))
          await expect(f.registry.open(target, "terminal")).rejects.toThrow("forbidden")
          break
        case "revoke_peer": f.emit({ type: "peerRevoked", peerId: "peer-1", reason: "revoked" }); break
        case "authorization_due": await vi.advanceTimersByTimeAsync(3_600_001); break
        case "business_request":
          if (mode.profile === "legacy") expect(await f.registry.open(target, "terminal")).toBeUndefined()
          break
        case "accept_work": break // Durable work belongs to the daemon.
        default: throw new Error(`Unknown Mux action ${op}`)
      }
      expect(f.peers.some(peer => !peer.server.closed)).toBe(mode.peer_open)
      for (const key of ["s1", "s2"] as const) {
        const logical = streams.get(key)
        expect(logical?.state === "open").toBe(stream[key].open)
        if (logical && stream[key].open) {
          const echo = Promise.withResolvers<string | Uint8Array>()
          logical.onData = data => echo.resolve(data)
          await logical.send(key)
          expect(await echo.promise).toBe(key)
        }
      }
    }
  })
}
