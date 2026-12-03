import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test, { type TestContext } from "node:test"
import { openInMemoryCatalog, type NativeTerminal } from "@deskfleet/native"
import { DaemonClient } from "./client.ts"
import { LOCAL_CHANNEL_BUFFER_BYTES, MAX_LOCAL_MESSAGE_BYTES, type DaemonEvent } from "@deskfleet/protocol/control"
import { startControlServer } from "./server.ts"
import type { PeerAuthorization } from "@deskfleet/protocol/central"
import { TerminalSessions } from "../terminals/terminals.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import type { AgentClient, AgentProvider } from "../acp/connection.ts"
import type { AgentEvent, AgentEventDraft, AgentPreview, AgentSnapshot } from "@deskfleet/protocol/agent"
import { AgentPreviews } from "../../../../packages/components/src/services/agent-preview.ts"

type LocalMessage = Extract<DaemonEvent, { kind: "localChannelMessage" }>
type NativeEvent = Awaited<ReturnType<NativeTerminal["nextEvent"]>>
const token = "one-use-local-secret-at-least-32-characters"
const actor = { kind: "user" as const, userId: "user", deviceId: "device" }

async function until(predicate: () => boolean): Promise<void> {
  // CI runs daemon tests concurrently with native/Rust work on the same runner;
  // keep the assertion identical but allow up to ~5s for channel activity.
  for (let attempt = 0; attempt < 1_000 && !predicate(); attempt++) await delay(5)
  assert.equal(predicate(), true, "Expected channel activity")
}

class EchoTerminal {
  events: NativeEvent[] = []
  waiting?: (event: NativeEvent) => void
  closed = false
  resizes: number[][] = []
  emit(event: NativeEvent): void {
    if (this.waiting) { const resolve = this.waiting; this.waiting = undefined; resolve(event) }
    else this.events.push(event)
  }
  async nextEvent(): Promise<NativeEvent> {
    return this.events.length ? this.events.shift()! : new Promise(resolve => { this.waiting = resolve })
  }
  async write(data: Buffer): Promise<void> { this.emit({ kind: "data", data }) }
  async resize(cols: number, rows: number): Promise<void> { this.resizes.push([cols, rows]) }
  async close(): Promise<void> { this.closed = true; this.emit(null) }
}

async function fixture(context: TestContext, agentProvider?: AgentProvider) {
  const directory = await mkdtemp(join(tmpdir(), "df-local-channel-"))
  const replies = new Map<string, { result?: unknown; error?: { message: string } }>()
  let socket!: ControlSocket
  class ControlSocket extends EventTarget {
    static OPEN = 1
    readyState = ControlSocket.OPEN
    constructor() { super(); socket = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))) }
    send(data: string): void {
      const message = JSON.parse(data) as { type: string; id: string; result?: unknown; error?: { message: string } }
      if (message.type === "response") replies.set(message.id, message)
    }
    close(): void { this.readyState = 3; this.dispatchEvent(new CloseEvent("close", { code: 1000 })) }
    receive(value: unknown): void { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })) }
  }
  context.mock.property(globalThis, "WebSocket", ControlSocket as unknown as typeof WebSocket)
  let identity = { originId: "", machineId: "" }
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.endsWith("/api/daemon/me")) return Response.json({ serverId: "server", machine: {
      id: "machine", teamId: "team", originId: identity.originId, localMachineId: identity.machineId,
    } })
    return Response.json({ lastEventSeq: "0" })
  })
  const native = new EchoTerminal()
  const terminals = new TerminalSessions({ directory: join(directory, "terminals"), factory: async () => native as NativeTerminal })
  let nativePeers = 0
  const daemon = await startControlServer({
    create: async () => { nativePeers++; throw new Error("WebRTC is disabled in this test") },
    close: async () => { throw new Error("Local channels must not close native peers") },
  }, directory, async () => ({ displays: [], audio: false }), terminals, undefined, undefined, agentProvider, {
    agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name),
  })
  const clients: DaemonClient[] = []
  context.after(async () => {
    for (const client of clients) client.close()
    await daemon.close()
    await rm(directory, { recursive: true, force: true })
  })
  const prepared = await daemon.registrations.prepareEnrollment({ serverUrl: "http://localhost:8080", teamId: "team" })
  identity = prepared.identity
  await daemon.registrations.enroll({ serverUrl: "http://localhost:8080", teamId: "team", machineId: "machine", token: "machine-secret", originId: identity.originId })
  socket.receive({ type: "ready", serverId: "server", teamId: "team", machineId: "machine" })
  let requestId = 0
  const central = async (method: string, params: unknown) => {
    const id = String(++requestId)
    socket.receive({ type: "request", id, method, params, actor })
    await until(() => replies.has(id))
    const reply = replies.get(id)!
    assert.equal(reply.error, undefined, reply.error?.message)
    return reply.result
  }
  const prepare = async (peerId: string, purpose: "agent" | "terminal") => {
    const authorization: PeerAuthorization = {
      peerId, serverId: "server", teamId: "team", actor, transport: "local", purpose,
      targetMachine: { id: "machine", originId: identity.originId, localMachineId: identity.machineId },
      actions: purpose === "agent" ? ["agent:read", "agent:execute", "git:read"] : ["terminal:read", "terminal:write"],
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    await central("peer.local", { peerId, token, authorization })
  }
  const connect = async (autoAck = true) => {
    const events: DaemonEvent[] = []
    let client!: DaemonClient
    client = await DaemonClient.connect(event => {
      events.push(event)
      if (autoAck && event.kind === "localChannelMessage") void client.call("localAck", { peerId: event.peerId, sequence: event.sequence }).catch(() => {})
    }, () => {}, directory)
    clients.push(client)
    const messages = (peerId: string): LocalMessage[] => events.filter((event): event is LocalMessage => event.kind === "localChannelMessage" && event.peerId === peerId)
    const packets = (peerId: string): Record<string, unknown>[] => {
      const frames = messages(peerId)
      if (frames[0]?.isString) return frames.map(event => JSON.parse(event.data) as Record<string, unknown>)
      const bytes = Buffer.concat(frames.map(event => Buffer.from(event.data, "base64")))
      // Agent frames can end inside a JSON message or a UTF-8 character.
      const complete = bytes.subarray(0, bytes.lastIndexOf(10) + 1).toString().trim()
      return complete ? complete.split("\n").map(line => JSON.parse(line) as Record<string, unknown>) : []
    }
    const send = (peerId: string, message: unknown, isString = false) => {
      const bytes = Buffer.from(JSON.stringify(message) + (isString ? "" : "\n"))
      return client.call("localSend", { peerId, data: bytes.toString(isString ? "utf8" : "base64"), isString })
    }
    return { client, events, messages, packets, send }
  }
  return { daemon, central, prepare, connect, native, socket, directory, nativePeers: () => nativePeers }
}

test("local terminal opens during fast Agent previews and durable events replace the preview exactly once", { timeout: 15_000 }, async context => {
  let providerClient!: AgentClient
  let promptStarted = false
  let finishPrompt!: () => void
  const prompted = new Promise<void>(resolve => { finishPrompt = resolve })
  let streaming = true
  let producing: Promise<void> | undefined
  context.after(async () => { streaming = false; await producing })
  const provider: AgentProvider = {
    id: "fixture",
    async connect(_config, client) {
      return {
        initialization: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        newSession: async () => ({ sessionId: "provider-session" }),
        resume: async () => ({}), setConfigOption: async () => ({ configOptions: [] }),
        // Background configuration probes connect too; only the prompted connection owns this stream.
        prompt: async () => { providerClient = client; promptStarted = true; await prompted; return { stopReason: "end_turn" } },
        steer: async () => ({ outcome: "inactive" }), cancel: async () => { if (providerClient === client) finishPrompt() }, close: async () => { if (providerClient === client) finishPrompt() },
      }
    },
  }
  const f = await fixture(context, provider)
  const configured = await f.central("providerCreate", { provider: { template: "codex", name: "Fixture", env: {} } }) as { id: string }
  const workspace = await f.central("workspaceCreate", { name: "Streaming", directories: [{ path: f.directory }] }) as { id: string }
  const snapshot = await f.central("_deskfleet/session/create", {
    operationId: randomUUID(), workspaceId: workspace.id, provider: configured.id, context: "directory",
  }) as AgentSnapshot
  assert.equal(snapshot.session.lifecycle, "ready")
  const sessionId = snapshot.session.id
  const agent = await f.connect(), terminal = await f.connect()
  await f.prepare("streaming-agent", "agent")
  await agent.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "streaming-agent", token })
  const rpc = (id: number, method: string, params: unknown = {}) => agent.send("streaming-agent", { jsonrpc: "2.0", id, method, params })
  await rpc(1, "initialize", { protocolVersion: 1 })
  await rpc(2, "_deskfleet/session/subscribe", { sessionId })
  await until(() => agent.packets("streaming-agent").some(packet => packet.id === 2))
  await rpc(3, "_deskfleet/input/submit", {
    sessionId, operationId: randomUUID(), content: [{ type: "text", text: "Stream thoughts" }], delivery: "backlog",
  })
  await until(() => promptStarted)
  // Configuration metadata is durable ACP too, but it has no streaming preview.
  await providerClient.onUpdate({ sessionId: "provider-session", update: {
    sessionUpdate: "config_option_update", configOptions: [],
  } })
  const chunks: string[] = []
  producing = (async () => {
    while (streaming || chunks.length < 1_024) {
      const text = `思考 ${chunks.length} 🌍\n`
      chunks.push(text)
      await providerClient.onUpdate({ sessionId: "provider-session", update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text },
      } })
      if (chunks.length % 32 === 0) await delay(1)
    }
  })()
  await until(() => agent.packets("streaming-agent").some(packet => packet.method === "_deskfleet/session/preview"))
  const beforeTerminal = chunks.length
  await f.central("terminalDial", { terminalId: "during-stream", mode: "create", cols: 80, rows: 24 })
  await f.prepare("streaming-terminal", "terminal")
  await terminal.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "streaming-terminal", token })
  await terminal.send("streaming-terminal", { id: 1, method: "attach", params: { sessionId: "during-stream" } }, true)
  await until(() => terminal.packets("streaming-terminal").some(packet => packet.id === 1))
  const echo = "terminal remains interactive 中文\n"
  await terminal.send("streaming-terminal", { id: 2, method: "input", params: {
    sessionId: "during-stream", data: Buffer.from(echo).toString("base64"),
  } }, true)
  const output = () => terminal.packets("streaming-terminal").flatMap(packet => {
    const event = packet.event as { kind?: string; data?: string }
    return event?.kind === "output" ? [Buffer.from(event.data!, "base64")] : []
  })
  await until(() => Buffer.concat(output()).toString() === echo)
  assert.ok(chunks.length > beforeTerminal, "Agent continues producing while the terminal opens and echoes")
  streaming = false
  await producing
  finishPrompt()
  await until(() => agent.packets("streaming-agent").some(packet => {
    const event = packet.params as AgentEvent | undefined
    return packet.method === "_deskfleet/session/event" && event?.kind === "turn" && "state" in event.payload && event.payload.state === "completed"
  }))

  const text = (events: (AgentEvent | AgentEventDraft)[]) => events.map(event => {
    if (event.kind !== "acp" || !("update" in event.payload)) return ""
    const update = event.payload.update
    return update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text" ? update.content.text : ""
  }).join("")
  const packets = agent.packets("streaming-agent")
  const previews = packets.filter(packet => packet.method === "_deskfleet/session/preview").map(packet => packet.params as AgentPreview)
  const offsets = new Map<string, number>()
  for (const preview of previews) {
    assert.equal(preview.offset, offsets.get(preview.streamId) ?? 0)
    offsets.set(preview.streamId, preview.offset + preview.events.length)
  }
  const firstPreview = packets.findIndex(packet => packet.method === "_deskfleet/session/preview")
  const firstDurableThought = packets.findIndex(packet => packet.method === "_deskfleet/session/event"
    && text([packet.params as AgentEvent]) !== "")
  assert.ok(firstPreview >= 0 && firstDurableThought > firstPreview,
    `Thought preview (${firstPreview}) must precede its durable event (${firstDurableThought})`)
  assert.equal(text(previews.flatMap(preview => preview.events)), chunks.join(""))
  const durable = packets.filter(packet => packet.method === "_deskfleet/session/event").map(packet => packet.params as AgentEvent)
  assert.equal(new Set(durable.map(event => event.seq)).size, durable.length)
  assert.equal(text(durable), chunks.join(""))
  const display = new AgentPreviews()
  for (const preview of previews) display.receive(preview)
  const through = durable.at(-1)!.seq
  display.committed(sessionId, through)
  assert.equal(text([...durable, ...display.after(sessionId, through)]), chunks.join(""))
  assert.equal(display.has(sessionId), false)
  assert.ok([...agent.events, ...terminal.events].every(event => event.kind !== "localChannelClosed"))
  assert.equal(f.nativePeers(), 0)
})

test("authenticated IPC carries Agent and terminal messages with WebRTC disabled and retains shells across reconnect", { timeout: 15_000 }, async context => {
  const f = await fixture(context)
  const a = await f.connect(), b = await f.connect()
  await assert.rejects(a.client.call("catalogList", {}), /backend API/)
  await assert.rejects(a.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "unknown", token }), /Unknown authorized peer/)
  await f.prepare("agent", "agent")
  await a.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "agent", token })
  await assert.rejects(b.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "agent", token }), /unavailable/)
  await assert.rejects(b.send("agent", {}), /this connection/)
  await a.send("agent", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })
  await a.send("agent", { jsonrpc: "2.0", id: 2, method: "_deskfleet/session/list", params: {} })
  await until(() => a.packets("agent").some(packet => packet.id === 2))
  assert.deepEqual(a.packets("agent").find(packet => packet.id === 2)!.result, [])
  assert.ok(a.messages("agent").every(event => !event.isString))
  await assert.rejects(a.client.call("localSend", { peerId: "agent", isString: false, data: "invalid base64" }), /binary message/)
  await assert.rejects(a.client.call("localSend", { peerId: "agent", isString: true, data: "x".repeat(MAX_LOCAL_MESSAGE_BYTES + 1) }), /too large/)

  await f.central("terminalDial", { terminalId: "shell", mode: "create", cols: 80, rows: 24 })
  await f.prepare("terminal", "terminal")
  await a.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "terminal", token })
  await a.send("terminal", { id: 1, method: "attach", params: { sessionId: "shell" } }, true)
  await until(() => a.packets("terminal").some(packet => packet.id === 1))
  await a.send("terminal", { id: 2, method: "input", params: { sessionId: "shell", data: Buffer.from("local echo").toString("base64") } }, true)
  await a.send("terminal", { id: 3, method: "resize", params: { sessionId: "shell", cols: 120, rows: 40 } }, true)
  const output = (packets: Record<string, unknown>[]) => packets.map(packet => packet.event as { kind?: string; data?: string; offset?: number }).filter(event => event?.kind === "output")
  await until(() => output(a.packets("terminal")).length > 0 && f.native.resizes.length > 0)
  assert.equal(Buffer.from(output(a.packets("terminal"))[0]!.data!, "base64").toString(), "local echo")
  assert.deepEqual(f.native.resizes, [[120, 40]])
  a.client.close()
  await until(() => f.daemon.terminals.list().some(terminal => terminal.id === "shell"))
  assert.equal(f.native.closed, false)

  await f.prepare("reconnected", "terminal")
  await b.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "reconnected", token })
  await b.send("reconnected", { id: 1, method: "attach", params: { sessionId: "shell" } }, true)
  await until(() => output(b.packets("reconnected")).length > 0)
  assert.equal(Buffer.from(output(b.packets("reconnected"))[0]!.data!, "base64").toString(), "local echo")
  f.socket.close()
  await b.send("reconnected", { id: 2, method: "resize", params: { sessionId: "shell", cols: 100, rows: 30 } }, true)
  await until(() => f.native.resizes.length === 2)
  assert.equal(f.native.closed, false, "losing central signaling does not kill an authorized local channel or shell")
  assert.equal(f.nativePeers(), 0)
})

test("local Agent delivery resumes in order after its owner pauses acknowledgements", { timeout: 20_000 }, async context => {
  const f = await fixture(context)
  const a = await f.connect(false), b = await f.connect()
  await f.prepare("agent", "agent")
  await a.client.call("localOpen", { teamId: "team", machineId: "machine", peerId: "agent", token })
  await a.send("agent", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })
  await until(() => a.messages("agent").length === 1)

  // JSON-RPC echoes the string ID, letting one reply span the entire delivery window.
  const id = "x".repeat(LOCAL_CHANNEL_BUFFER_BYTES)
  const request = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: "_deskfleet/session/list", params: {} }) + "\n")
  for (let offset = 0; offset < request.length; offset += MAX_LOCAL_MESSAGE_BYTES) {
    const chunk = request.subarray(offset, offset + MAX_LOCAL_MESSAGE_BYTES)
    await a.client.call("localSend", { peerId: "agent", isString: false, data: chunk.toString("base64") })
  }
  const wireBytes = (event: LocalMessage) => Buffer.byteLength(JSON.stringify({ event }) + "\n")
  await until(() => {
    const frames = a.messages("agent")
    return frames.length > 1 && frames.reduce((bytes, event) => bytes + wireBytes(event), 0) + wireBytes(frames.at(-1)!) > LOCAL_CHANNEL_BUFFER_BYTES
  })
  const held = a.messages("agent")
  assert.ok(held.reduce((bytes, event) => bytes + wireBytes(event), 0) <= LOCAL_CHANNEL_BUFFER_BYTES)
  await b.client.call("localAck", { peerId: "agent", sequence: held.at(-1)!.sequence })
  await delay(5_100)
  assert.equal(a.events.some(event => event.kind === "localChannelClosed"), false)
  assert.equal(a.messages("agent").length, held.length, "another discovery socket cannot release output credit")
  for (const event of held) await a.client.call("localAck", { peerId: "agent", sequence: event.sequence })
  await until(() => a.packets("agent").some(packet => packet.id === id))
  assert.deepEqual(a.packets("agent").map(packet => packet.id), [1, id])
  assert.deepEqual(a.packets("agent")[1]!.result, [])
  f.socket.receive({ type: "peerRevoked", peerId: "agent" })
  await until(() => a.events.some(event => event.kind === "localChannelClosed" && event.peerId === "agent"))
  await assert.rejects(a.send("agent", {}), /this connection/)
  assert.equal(f.nativePeers(), 0)
})
