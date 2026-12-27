import { flushPromises } from "@vue/test-utils"
import { gzipSync } from "node:zlib"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AgentSignalingApi } from "@deskfleet/client/agent"
import { MuxDataChannel } from "@deskfleet/client/mux-data-channel"
import { MUX_FRAME_BYTES, MUX_HEADER_BYTES } from "@deskfleet/protocol/mux"
import { LocalDataChannel, type LocalChannelsApi } from "@deskfleet/client/local-channels"
import { PEER_DISCONNECT_GRACE_MS, PEER_SETUP_TIMEOUT_MS } from "@deskfleet/client/peer-lifecycle"
import { deferred } from "../test/desktop-media.ts"
import { createWorkspaceAgentClient } from "./workspace-agent-client.ts"
import { AgentClient } from "./agent-client.ts"
import { AgentHistoryStream } from "./agent-history-stream.ts"
import { AgentMessageDecoder } from "./agent-stream.ts"
import { decodeAgentReply } from "./agent-reply.ts"
class TestChannel extends EventTarget {
  binaryType: BinaryType = "arraybuffer"
  bufferedAmountLowThreshold = 0
  readyState: RTCDataChannelState = "connecting"
  bufferedAmount = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
  send = vi.fn<(bytes: Uint8Array) => void>()
  close = vi.fn(() => { this.readyState = "closed"; this.dispatchEvent(new Event("close")) })
  open(): void { this.readyState = "open"; this.onopen?.() }
  message(value: unknown): void { const bytes = new TextEncoder().encode(JSON.stringify(value) + "\n"); this.onmessage?.({ data: bytes.buffer }) }
  sent(): Record<string, unknown>[] { const messages: Record<string, unknown>[] = []; const decoder = new AgentMessageDecoder(value => messages.push(value as Record<string, unknown>)); for (const [bytes] of this.send.mock.calls) decoder.write(bytes); return messages }
}
class TestPeer {
  static instances: TestPeer[] = []
  connectionState: RTCPeerConnectionState = "new"
  sctp = { maxMessageSize: 4096 }
  onicecandidate: unknown = null
  onconnectionstatechange: (() => void) | null = null
  channel = new TestChannel()
  createDataChannel = vi.fn(() => this.channel)
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "offer" }))
  setLocalDescription = vi.fn(async () => {})
  setRemoteDescription = vi.fn(async () => {})
  addIceCandidate = vi.fn(async () => {})
  close = vi.fn()
  constructor() { TestPeer.instances.push(this) }
}
const clients: AgentClient[] = []
function setup(request?: ConstructorParameters<typeof AgentClient>[3]) {
  const api: AgentSignalingApi = { offer: vi.fn(async () => ({ sdp: "answer" })), candidate: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: vi.fn(() => () => {}) }
  const notify = vi.fn(); const state = vi.fn()
  const client = new AgentClient(api, state, notify, request); clients.push(client)
  return { client, api, notify, state }
}
async function connect(client: AgentClient) {
  const pending = client.connect(); await flushPromises(); const peer = TestPeer.instances.at(-1)!; peer.channel.open(); await pending; return peer
}
beforeEach(() => { TestPeer.instances = []; vi.stubGlobal("RTCPeerConnection", TestPeer) })
afterEach(() => { for (const client of clients.splice(0)) client.close(); vi.unstubAllGlobals(); vi.useRealTimers() })

test.each([
  { historyRestore: false, historyRanges: false },
  { historyRestore: true, historyRanges: false },
  { historyRestore: true, historyRanges: true },
])("subscription options require the peer's advertised capabilities %o", async ({ historyRestore: supported, historyRanges }) => {
  const { client } = setup()
  const { channel } = await connect(client)
  const initialized = client.call("initialize", { protocolVersion: 1 })
  await flushPromises()
  channel.message({ jsonrpc: "2.0", id: 1, result: supported ? { agentCapabilities: { _meta: { deskfleet: { historyRestore: true, historyRanges } } } } : {} })
  await initialized
  expect(client.historyRanges).toBe(historyRanges)
  const result = client.call("_deskfleet/session/subscribe", { sessionId: "30" })
  await flushPromises()
  const snapshot = { session: { id: "30", title: "会话".repeat(2000) } }
  expect(channel.sent()[1]!.params).toEqual({ sessionId: "30", ...supported && { responseEncoding: "gzip" }, ...historyRanges && { compact: true } })
  channel.message({ jsonrpc: "2.0", id: 2, result: supported ? { encoding: "gzip", data: gzipSync(JSON.stringify(snapshot)).toString("base64") } : snapshot })
  await expect(result).resolves.toEqual(snapshot)
  client.close()
  expect(client.historyRestore).toBe(false)
  expect(client.historyRanges).toBe(false)
})

test("a compressed subscription decoded after disconnect cannot attach a stale snapshot", async () => {
  const { client } = setup()
  const { channel } = await connect(client)
  const initialized = client.call("initialize", { protocolVersion: 1 })
  await flushPromises()
  channel.message({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { _meta: { deskfleet: { historyRestore: true } } } } })
  await initialized
  const pending = client.call("_deskfleet/session/subscribe", { sessionId: "30" })
  await flushPromises()
  channel.message({ jsonrpc: "2.0", id: 2, result: { encoding: "gzip", data: gzipSync("{}").toString("base64") } })
  await Promise.resolve()
  client.close()
  await expect(pending).rejects.toThrow("Agent connection closed")
})

test("concurrent backfill shares one Mux sibling and leaves interactive notifications independent", async () => {
  const { api, client, notify } = setup()
  const main = await connect(client)
  const channel = new TestChannel()
  api.connectChannel = vi.fn(() => channel)
  api.history = { parallel: () => true, available: () => true, list: async () => [], snapshot: vi.fn(), events: vi.fn() }
  const stream = new AgentHistoryStream(api)
  const fallback = vi.fn(async () => [])
  const pages = ["0", "1000"].map(afterSeq => stream.page({ sessionId: "30", afterSeq }, fallback))
  channel.open()
  await flushPromises()
  channel.message({ jsonrpc: "2.0", id: 1, result: {} })
  await flushPromises()
  expect(api.connectChannel).toHaveBeenCalledOnce()
  expect(channel.sent().map(request => request.method)).toEqual(["initialize", "_deskfleet/session/history", "_deskfleet/session/history"])
  main.channel.message({ jsonrpc: "2.0", method: "_deskfleet/session/event", params: { seq: "2001" } })
  expect(notify).toHaveBeenCalledOnce()
  channel.message({ jsonrpc: "2.0", id: 3, result: [{ seq: "1001" }] })
  channel.message({ jsonrpc: "2.0", id: 2, result: [{ seq: "1" }] })
  await expect(Promise.all(pages)).resolves.toEqual([[{ seq: "1" }], [{ seq: "1001" }]])
  expect(fallback).not.toHaveBeenCalled()
  channel.onclose?.()
  const replacement = new TestChannel()
  api.connectChannel = () => replacement
  const next = stream.page({ sessionId: "30", afterSeq: "2000" }, fallback)
  replacement.open()
  await flushPromises()
  expect(replacement.sent()[0]!.method).toBe("initialize")
  replacement.message({ jsonrpc: "2.0", id: 1, result: {} })
  await flushPromises()
  replacement.message({ jsonrpc: "2.0", id: 2, result: [{ seq: "2001" }] })
  await expect(next).resolves.toEqual([{ seq: "2001" }])
  expect(fallback).not.toHaveBeenCalled()
  stream.close()
  expect(replacement.close).toHaveBeenCalledOnce()
  expect(main.channel.close).not.toHaveBeenCalled()
})

test("outgoing Agent requests reserve the Mux header without changing the NDJSON", async () => {
  const { api, client } = setup()
  const channel = new TestChannel()
  channel.open()
  api.connectChannel = () => new MuxDataChannel(() => channel)
  const params = { text: "界".repeat(12_000) }
  const result = client.call("example", params)
  await flushPromises()
  expect(channel.send.mock.calls).toHaveLength(3)
  expect(channel.send.mock.calls[0]![0].byteLength).toBe(MUX_FRAME_BYTES - MUX_HEADER_BYTES)
  expect(channel.sent()).toEqual([{ jsonrpc: "2.0", method: "example", id: 1, params }])
  channel.message({ jsonrpc: "2.0", id: 1, result: null })
  await result
})

test("requests and decodes compressed history", async () => {
  const { client } = setup(); const peer = await connect(client)
  const events = [{ text: "思考内容".repeat(2000) }]
  const pending = client.call("_deskfleet/session/history", { sessionId: "1", afterSeq: "0" })
  await flushPromises()
  const request = peer.channel.sent()[0]!
  expect(request.params).toMatchObject({ responseEncoding: "gzip" })
  peer.channel.message({ jsonrpc: "2.0", id: request.id, result: { encoding: "gzip", data: gzipSync(JSON.stringify(events)).toString("base64") } })
  await expect(pending).resolves.toEqual(events)
})

test("inflated replies preserve split Unicode and reject malformed bytes or oversized JSON", async () => {
  const current = () => true
  const text = "a".repeat(16382) + "🍏".repeat(70000)
  const encoded = gzipSync(JSON.stringify(text)).toString("base64")
  await expect(decodeAgentReply(encoded, current)).resolves.toBe(text)
  await expect(decodeAgentReply("a!?", current)).rejects.toThrow()
  await expect(decodeAgentReply(gzipSync(Buffer.from([34, 255, 34])).toString("base64"), current)).rejects.toThrow()
  const tooLarge = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, 32)).toString("base64")
  await expect(decodeAgentReply(tooLarge, current)).rejects.toThrow("32 MiB")
})

test("sends serialized UTF-8 frames within negotiated size and resumes after backpressure", async () => {
  const { client } = setup(); const peer = await connect(client)
  expect(peer.createDataChannel).toHaveBeenCalledWith("deskfleet-acp", { ordered: true })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  peer.channel.bufferedAmount = 300 * 1024
  const first = client.call("first", { text: "你好".repeat(2000) })
  const second = client.call("second", {})
  await flushPromises(); expect(peer.channel.send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(90_000)
  expect(peer.close).not.toHaveBeenCalled()
  peer.channel.bufferedAmount = 0; peer.channel.dispatchEvent(new Event("bufferedamountlow"))
  await flushPromises()
  expect(peer.channel.send.mock.calls.every(([bytes]) => bytes.length <= 4096)).toBe(true)
  const messages = peer.channel.sent()
  expect(messages.map(message => message.method)).toEqual(["first", "second"])
  expect(messages[0]!.params).toEqual({ text: "你好".repeat(2000) })
  peer.channel.message({ jsonrpc: "2.0", id: messages[0]!.id, result: 1 }); peer.channel.message({ jsonrpc: "2.0", id: messages[1]!.id, result: 2 })
  await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
})

test("a late RPC reply leaves other requests and live notifications on the same connection", async () => {
  const { client, notify } = setup(); const peer = await connect(client)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const slow = client.call("slow", {})
  const timeout = expect(slow).rejects.toThrow("Agent slow response timed out")
  await vi.advanceTimersByTimeAsync(45_000)
  const next = client.call("next", {})
  await vi.advanceTimersByTimeAsync(15_000)
  await timeout
  const [first, second] = peer.channel.sent()
  peer.channel.message({ jsonrpc: "2.0", id: first!.id, result: "late" })
  peer.channel.message({ jsonrpc: "2.0", method: "_deskfleet/session/event", params: { seq: "1" } })
  peer.channel.message({ jsonrpc: "2.0", id: second!.id, result: "on time" })
  await expect(next).resolves.toBe("on time")
  expect(notify).toHaveBeenCalledOnce()
  expect(peer.close).not.toHaveBeenCalled()
})

test("an unanswered initialize can start a fresh handshake", async () => {
  const { client } = setup(); const peer = await connect(client)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const timeout = expect(client.call("initialize", { protocolVersion: 1 })).rejects.toThrow("initialize response timed out")
  await vi.advanceTimersByTimeAsync(60_000)
  await timeout
  expect(peer.close).toHaveBeenCalledOnce()
  const next = await connect(client)
  const handshake = client.call("initialize", { protocolVersion: 1 })
  await flushPromises()
  next.channel.message({ jsonrpc: "2.0", id: next.channel.sent()[0]!.id, result: { protocolVersion: 1 } })
  await expect(handshake).resolves.toEqual({ protocolVersion: 1 })
})

test("a pending permission callback does not block journal events or unrelated RPC responses", async () => {
  const permission = deferred<unknown>(); const { client, notify } = setup(() => permission.promise); const peer = await connect(client)
  peer.channel.message({ jsonrpc: "2.0", id: "permission-1", method: "session/request_permission", params: {} })
  const query = client.call("history", {}); await flushPromises()
  peer.channel.message({ jsonrpc: "2.0", method: "_deskfleet/session/event", params: { seq: "1" } })
  peer.channel.message({ jsonrpc: "2.0", id: peer.channel.sent()[0]!.id, result: [] })
  await expect(query).resolves.toEqual([])
  expect(notify).toHaveBeenCalledWith({ method: "_deskfleet/session/event", params: { seq: "1" } })
  permission.resolve({ outcome: { outcome: "cancelled" } }); await flushPromises()
  expect(peer.channel.sent().at(-1)).toEqual({ jsonrpc: "2.0", id: "permission-1", result: { outcome: { outcome: "cancelled" } } })
})

test("disconnect rejects mutations and reconnect never replays them", async () => {
  const { client } = setup(); await connect(client)
  const pending = client.call("_deskfleet/input/submit", { operationId: "same-operation" })
  const rejected = expect(pending).rejects.toThrow("connection closed")
  await flushPromises(); client.close(); await rejected
  const next = await connect(client)
  expect(next.channel.send).not.toHaveBeenCalled()
})

test("a transient disconnected transport recovers without failing the agent", async () => {
  const { client, state } = setup(); const peer = await connect(client)
  vi.useFakeTimers()
  peer.connectionState = "disconnected"; peer.onconnectionstatechange!()
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS - 1)
  expect(state).toHaveBeenLastCalledWith("connected")
  peer.connectionState = "connected"; peer.onconnectionstatechange!()
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(state).toHaveBeenLastCalledWith("connected")
  expect(peer.close).not.toHaveBeenCalled()
})

test("a direct connection lost after the grace period can reconnect without a relay", async () => {
  const { client, state, api } = setup()
  api.connectionFailureReason = () => "free_plan"
  const peer = await connect(client)
  vi.useFakeTimers()
  peer.connectionState = "disconnected"; peer.onconnectionstatechange!()
  await vi.advanceTimersByTimeAsync(PEER_DISCONNECT_GRACE_MS)
  expect(state).toHaveBeenLastCalledWith("error", "Agent connection lost")
  expect(peer.close).toHaveBeenCalled()
})

test("changing an existing client's transport never replays an accepted command", async () => {
  const { client, api } = setup(), peer = await connect(client)
  const accepted = client.call("_deskfleet/input/submit", { operationId: "accepted-operation" })
  await flushPromises()
  peer.channel.message({ jsonrpc: "2.0", id: peer.channel.sent()[0]!.id, result: { accepted: true } })
  await accepted
  client.close()
  const bridge: LocalChannelsApi = { open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: () => () => {} }
  api.connectChannel = connectionId => new LocalDataChannel(bridge, { connectionId, teamId: "team", machineId: "machine", purpose: "agent" })
  await client.connect()
  expect(bridge.send).not.toHaveBeenCalled()
  expect(api.offer).toHaveBeenCalledOnce()
  client.close()
  api.connectChannel = undefined
  const next = await connect(client)
  expect(next.channel.send).not.toHaveBeenCalled()
  expect(api.offer).toHaveBeenCalledTimes(2)
})

test("the setup deadline rejects a pending grant and releases it if it arrives later", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const { client, api, state } = setup()
  const grant = deferred<RTCIceServer[]>()
  api.prepare = vi.fn<NonNullable<AgentSignalingApi["prepare"]>>(() => grant.promise)
  const result = client.connect().catch((error: Error) => error)
  const [id] = vi.mocked(api.prepare).mock.calls[0]!

  await vi.advanceTimersByTimeAsync(PEER_SETUP_TIMEOUT_MS)
  expect(state).toHaveBeenLastCalledWith("error", "Agent connection timed out")
  expect(await result).toEqual(new Error("Agent connection timed out"))
  grant.resolve([])
  await flushPromises()
  expect(api.close).toHaveBeenCalledExactlyOnceWith(id)
  expect(TestPeer.instances).toHaveLength(0)
})

test("a retired grant request cannot report an error on a replacement connection", async () => {
  const { client, api, state } = setup()
  const grant = deferred<RTCIceServer[]>()
  api.prepare = vi.fn<NonNullable<AgentSignalingApi["prepare"]>>(async () => []).mockImplementationOnce(() => grant.promise)
  const retired = expect(client.connect()).rejects.toThrow("connection closed")
  client.close()
  await connect(client)
  grant.reject(new Error("Old grant was denied"))
  await retired
  await flushPromises()
  expect(state).toHaveBeenLastCalledWith("connected")
  expect(TestPeer.instances).toHaveLength(1)
})

test("releasing an in-flight offer closes a late peer answer too", async () => {
  const { client, api } = setup(); const answer = deferred<{ sdp: string }>(); vi.mocked(api.offer).mockReturnValue(answer.promise)
  const pending = client.connect(); const rejected = expect(pending).rejects.toThrow("connection closed")
  await flushPromises(); client.close(); await rejected; answer.resolve({ sdp: "late" }); await flushPromises()
  expect(api.close).toHaveBeenCalledTimes(2)
})

test("surfaces the saved relay denial only for transport failure", async () => {
  const { client, api, state } = setup()
  const detail = "Direct connection failed. The Free plan does not include TURN relay."
  Object.assign(api, { connectionFailure: () => detail })
  const pending = client.connect()
  const rejected = expect(pending).rejects.toThrow(detail)
  await flushPromises()
  const peer = TestPeer.instances.at(-1)!
  peer.channel.onclose?.()
  await rejected
  expect(state).toHaveBeenLastCalledWith("error", detail)
})

test.each(["free_plan", "turn_quota_exhausted", "metering_unavailable"] as const)("preserves relay recovery metadata and clears it on agent reconnect: %s", async relayDeniedReason => {
  const { client, api, state } = setup()
  api.connectionFailureReason = () => relayDeniedReason
  const pending = client.connect()
  const rejected = expect(pending).rejects.toMatchObject({ code: relayDeniedReason, relayDeniedReason })
  await flushPromises()
  TestPeer.instances.at(-1)!.channel.onclose?.()
  await rejected
  expect(state).toHaveBeenLastCalledWith("error", expect.any(String), relayDeniedReason)
  await connect(client)
  expect(state).toHaveBeenLastCalledWith("connected")
})

test("agent authorization errors do not inherit the grant's relay denial", async () => {
  const { client, api, state } = setup()
  api.connectionFailureReason = () => "free_plan"
  vi.mocked(api.offer).mockRejectedValue(new Error("Permission denied"))
  await expect(client.connect()).rejects.toThrow("Permission denied")
  expect(state).toHaveBeenLastCalledWith("error", "Permission denied")
})

test("the front desk initializes once for concurrent sends and again for each new local connection", async () => {
  const { api } = setup()
  const channels: TestChannel[] = []
  api.connectChannel = () => {
    const channel = new TestChannel()
    channels.push(channel)
    return channel as unknown as RTCDataChannel
  }
  let local = true
  const desk = createWorkspaceAgentClient(api, () => local)
  const args = { workspaceId: "A", text: "Continue", messageId: "id-one" }
  const first = desk.api.send(args)
  const second = desk.api.send({ ...args, messageId: "id-two" })
  await flushPromises()
  expect(channels).toHaveLength(1)
  const connection = channels[0]!
  connection.open(); await flushPromises()
  expect(connection.sent().map(call => call.method)).toEqual(["initialize"])
  connection.message({ jsonrpc: "2.0", id: connection.sent()[0]!.id, result: { protocolVersion: 1 } })
  await flushPromises()
  expect(connection.sent().slice(1).map(call => call.params)).toEqual([args, { ...args, messageId: "id-two" }])
  const rejects = Promise.all([expect(first).rejects.toThrow(), expect(second).rejects.toThrow()])
  connection.onclose!()
  await rejects

  const read = desk.api.snapshot({ workspaceId: "A" })
  await flushPromises()
  const recovered = channels[1]!
  recovered.open(); await flushPromises()
  expect(recovered.sent().map(call => call.method)).toEqual(["initialize"])
  recovered.message({ jsonrpc: "2.0", id: recovered.sent()[0]!.id, result: { protocolVersion: 1 } })
  await flushPromises()
  expect(recovered.sent().map(call => call.method)).toEqual(["initialize", "_deskfleet/super-agent/snapshot"])
  recovered.message({ jsonrpc: "2.0", id: recovered.sent()[1]!.id, result: { workspaceId: "A" } })
  await read

  local = false
  desk.close()
  await expect(desk.api.send(args)).rejects.toThrow("unavailable on this machine")
  expect(channels).toHaveLength(2)
  local = true
  const pending = desk.api.send(args)
  await flushPromises()
  const changed = channels[2]!
  changed.open(); await flushPromises()
  local = false
  const stopped = expect(pending).rejects.toThrow("changed before dispatch")
  changed.message({ jsonrpc: "2.0", id: changed.sent()[0]!.id, result: { protocolVersion: 1 } })
  await stopped
  expect(changed.sent().map(call => call.method)).toEqual(["initialize"])
  desk.close()
})
