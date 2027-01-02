import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { connect, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { createPeer, openInMemoryCatalog } from "@deskfleet/native"
import { daemonDiscoveryPath, readDaemonDiscovery } from "./discovery.ts"
import { DEFAULT_SHUTDOWN_CONTINUE_PROMPT, isDesktopErrorReason, type ControlMessage, type ControlMethod, type ControlMethods, type DaemonEvent, type ShutdownParams } from "@deskfleet/protocol/control"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentClient, AgentConfig, AgentConnection, AgentProvider } from "../acp/connection.ts"
import { parseControlRequest, validateRelayedDesktopStart } from "./request.ts"
import { startControlServer as createControlServer, type ControlPeers } from "./server.ts"
import { startDaemon } from "../daemon.ts"
import { createMachineFixture, machineCaller, type MachineFixtureEvent } from "../fixtures/machine-caller.ts"

function startControlServer(...args: Parameters<typeof createControlServer>) {
  args[7] = { ...args[7], agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name) }
  return createControlServer(...args)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

class Client {
  readonly socket: Socket
  readonly events: DaemonEvent[] = []
  readonly #pending = new Map<number, ReturnType<typeof deferred<unknown>>>()
  #id = 0
  #buffer = ""

  constructor(endpoint: string, signal?: AbortSignal) {
    this.socket = connect({ path: endpoint, signal })
    this.socket.setEncoding("utf8")
    this.socket.on("error", () => {})
    this.socket.on("data", (data: string) => {
      this.#buffer += data
      let end: number
      while ((end = this.#buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(this.#buffer.slice(0, end)) as ControlMessage
        this.#buffer = this.#buffer.slice(end + 1)
        if ("event" in message) {
          this.events.push(message.event)
        } else {
          const waiting = this.#pending.get(message.id)
          this.#pending.delete(message.id)
          if (message.error) {
            const error = new Error(message.error)
            if (isDesktopErrorReason(message.reason)) Object.assign(error, { reason: message.reason })
            waiting?.reject(error)
          } else waiting?.resolve(message.result)
        }
      }
    })
    this.socket.on("close", () => {
      for (const waiting of this.#pending.values()) waiting.reject(new Error("Connection closed"))
      this.#pending.clear()
    })
  }

  async call<M extends ControlMethod>(method: M, params: ControlMethods[M]["params"]): Promise<ControlMethods[M]["result"]> {
    return this.request(method, params) as Promise<ControlMethods[M]["result"]>
  }

  async request(method: unknown, params: unknown): Promise<unknown> {
    if (this.socket.destroyed) throw new Error("Connection closed")
    const id = ++this.#id
    const waiting = deferred<unknown>()
    this.#pending.set(id, waiting)
    this.socket.write(JSON.stringify({ id, method, params }) + "\n")
    return waiting.promise
  }

  close(): void { this.socket.destroy() }
}

function unusedPeers(): ControlPeers {
  return { create: async () => { throw new Error("Unexpected peer creation") }, close: async () => {} }
}

const capabilities = async () => ({ displays: [{ id: 4, width: 1280, height: 720, refreshRateHz: 60, codecs: ["h264" as const] }], audio: false })
const offer = { sessionId: "screen-1", sdp: "browser-offer", codec: "h264" as const, audio: false }

test("local control authenticates before native calls and privately publishes discovery", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-test-"))
  const peers = unusedPeers()
  const server = await startControlServer(peers, directory, capabilities)
  context.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
  const discovery = await readDaemonDiscovery(directory)
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
    assert.equal((await stat(daemonDiscoveryPath(directory))).mode & 0o777, 0o600)
  }
  const unauthenticated = new Client(discovery.endpoint)
  context.after(() => unauthenticated.close())
  await assert.rejects(unauthenticated.request("offer", offer), /Authenticate/)
  const unauthorizedShutdown = new Client(discovery.endpoint)
  context.after(() => unauthorizedShutdown.close())
  await assert.rejects(unauthorizedShutdown.call("shutdown", {}), /Authenticate/)
  const wrongToken = new Client(discovery.endpoint)
  context.after(() => wrongToken.close())
  await assert.rejects(wrongToken.call("hello", { token: "wrong" }), /authentication failed/)
  const client = new Client(discovery.endpoint)
  context.after(() => client.close())
  const info = await client.call("hello", { token: discovery.token })
  assert.ok(info.name)
  assert.equal(info.activeDesktopViewers, 0)
  assert.equal(await client.call("desktopDisconnect", {}), 0)
  assert.deepEqual(await client.call("capabilities", {}), await capabilities())
  await assert.rejects(client.call("shutdown", {}), /shutdown is unavailable/)
  await assert.rejects(startControlServer(peers, directory, capabilities), /already running/)
  assert.deepEqual(await readDaemonDiscovery(directory), discovery)
})

test("stopping control waits for an executing request before releasing its resources", { timeout: 15_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-stop-"))
  const entered = deferred<void>()
  const release = deferred<void>()
  let completed = false
  const starting = startControlServer(unusedPeers(), directory, async () => {
    entered.resolve()
    await release.promise
    completed = true
    return capabilities()
  })
  context.after(async () => {
    release.resolve()
    try { await (await starting).close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  const server = await starting
  context.signal.throwIfAborted()
  const discovery = await readDaemonDiscovery(directory)
  const client = new Client(discovery.endpoint, context.signal)
  context.after(() => client.close())
  await client.call("hello", { token: discovery.token })
  const request = assert.rejects(client.call("capabilities", {}), /closed/)
  await entered.promise
  let stopped = false
  const stopping = server.stop().then(() => { stopped = true })
  await request
  assert.equal(stopped, false)
  assert.equal(completed, false)
  assert.deepEqual(await readDaemonDiscovery(directory), discovery)
  release.resolve()
  await stopping
  assert.equal(completed, true)
  assert.deepEqual(await readDaemonDiscovery(directory), discovery)
  await server.close()
  await assert.rejects(readDaemonDiscovery(directory), { code: "ENOENT" })
})

test("authorized peers exchange real native SDP and ICE without initializing capture", { timeout: 20_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-test-"))
  const daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name), controlDirectory: directory, permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  const peer = await createPeer({ video: "h264" })
  const queued: MachineFixtureEvent[] = []
  let receive = (event: MachineFixtureEvent) => { queued.push(event) }
  const client = createMachineFixture(daemon, event => receive(event))
  context.after(async () => { await client.close(); await peer.close(); await daemon.close(); await rm(directory, { recursive: true, force: true }) })
  const answer = await client.call("offer", { ...offer, sdp: await peer.createOffer() })
  assert.match(answer.sdp, /H264\/90000/)
  await peer.acceptAnswer(answer.sdp)
  const connected = deferred<void>()
  const received = (event: MachineFixtureEvent) => {
    if (event.kind === "iceCandidate") void peer.addIceCandidate(event.candidate).catch(connected.reject)
    if (event.kind === "stateChanged" && event.state === "connected") connected.resolve()
    if (event.kind === "error") connected.reject(new Error(event.error))
  }
  receive = received
  for (const event of queued) received(event)
  const pump = (async () => {
    for (;;) {
      const event = await peer.nextEvent()
      if (!event) return
      if (event.kind === "iceCandidate") await client.call("candidate", { sessionId: offer.sessionId, candidate: event.candidate! })
      if (event.kind === "error") throw new Error(event.error)
    }
  })().catch(connected.reject)
  await connected.promise
  await client.call("close", { sessionId: offer.sessionId })
  await peer.close()
  await pump
  assert.equal((await fetch(`${daemon.address}/healthz`)).status, 200)
})

test("a stale discovery record can be replaced and is removed at shutdown", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-test-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const path = daemonDiscoveryPath(directory)
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\deskfleet-does-not-exist" : join(directory, "missing.sock")
  await writeFile(path, JSON.stringify({ endpoint, token: "a".repeat(64) }))
  const server = await startControlServer(unusedPeers(), directory, capabilities)
  assert.notEqual((await readDaemonDiscovery(directory)).token, "a".repeat(64))
  await server.close()
  await assert.rejects(readFile(path), { code: "ENOENT" })
})

test("control request validation accepts catalogList for authenticated host Open With", () => {
  assert.deepEqual(parseControlRequest({ id: 1, method: "catalogList", params: {} }), { id: 1, method: "catalogList", params: {} })
  assert.throws(() => parseControlRequest({ id: 1, method: "directoryList", params: { path: "/" } }), /Unknown local daemon operation/u)
})

test("relayed desktop starts treat JSON null as an omitted option and validate the rest", () => {
  // The backend forwards a client's omitted fps and bitrate as null.
  assert.deepEqual(validateRelayedDesktopStart({ peerId: "peer", displayId: 1, fps: null, bitrateBps: null }), { displayId: 1, fps: undefined, bitrateBps: undefined })
  assert.deepEqual(validateRelayedDesktopStart({ peerId: "peer", displayId: 2, fps: 30, bitrateBps: 8_000_000 }), { displayId: 2, fps: 30, bitrateBps: 8_000_000 })
  assert.equal(validateRelayedDesktopStart({ displayId: 2, preview: true }).preview, true)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, preview: null }).preview, undefined)
  assert.throws(() => validateRelayedDesktopStart({ displayId: 2, preview: "true" }), /preview setting/)
  assert.equal(validateRelayedDesktopStart({ displayId: 0, emulatorId: "DeskFleet_API35_arm64" }).emulatorId, "DeskFleet_API35_arm64")
  assert.equal(validateRelayedDesktopStart({ displayId: 0, emulatorId: null }).emulatorId, undefined)
  assert.throws(() => validateRelayedDesktopStart({ displayId: 0, emulatorId: "../bad" }), /Android emulator ID/)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, control: true }).control, true)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, control: false }).control, false)
  assert.throws(() => validateRelayedDesktopStart({ displayId: 2, control: "true" }), /control setting/)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, forceCodec: true }).forceCodec, true)
  assert.throws(() => validateRelayedDesktopStart({ displayId: 2, forceCodec: "true" }), /force codec setting/)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, audio: false }).audio, false)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, audio: true }).audio, true)
  assert.equal(validateRelayedDesktopStart({ displayId: 2, audio: null }).audio, undefined)
  assert.throws(() => validateRelayedDesktopStart({ displayId: 2, audio: "false" }), /audio setting/)
  assert.throws(() => validateRelayedDesktopStart({ peerId: "peer", displayId: null }), /display ID/)
  assert.throws(() => validateRelayedDesktopStart({ peerId: "peer", displayId: 1, fps: 0 }), /frame rate/)
  assert.throws(() => validateRelayedDesktopStart({ peerId: "peer", displayId: 1, bitrateBps: "fast" }), /bitrate/)
})

test("preview dimensions survive relay and require paired positive bounds", () => {
  const options = { displayId: 2, fps: 1, bitrateBps: 150_000, maxWidth: 320, maxHeight: 180, control: false }
  assert.deepEqual(validateRelayedDesktopStart({ peerId: "peer", ...options }), options)
  assert.deepEqual(validateRelayedDesktopStart({ displayId: 2, maxWidth: null, maxHeight: null }), { displayId: 2, fps: undefined, bitrateBps: undefined })
  for (const bounds of [{ maxWidth: 320 }, { maxHeight: 180 }, { maxWidth: 0, maxHeight: 180 },
    { maxWidth: 320, maxHeight: 1 }, { maxWidth: "320", maxHeight: 180 }, { maxWidth: 320, maxHeight: 1.5 }]) {
    assert.throws(() => validateRelayedDesktopStart({ displayId: 2, ...bounds }), /preview dimensions/)
  }
})

test("directory browsing requires authentication and uses the daemon filesystem without a peer", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-folder-control-"))
  const folders = join(directory, "folders")
  await mkdir(join(folders, "project"), { recursive: true })
  await writeFile(join(folders, "file.txt"), "file")
  const peers = unusedPeers()
  const server = await startControlServer(peers, directory, () => { throw new Error("Must not probe capture") })
  context.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
  const discovery = await readDaemonDiscovery(directory)
  const blocked = new Client(discovery.endpoint)
  const client = new Client(discovery.endpoint)
  context.after(() => { blocked.close(); client.close() })
  await assert.rejects(blocked.request("directoryList", { path: folders }), /Authenticate/u)
  await client.call("hello", { token: discovery.token })
  await assert.rejects(client.request("directoryList", { path: folders }), /Unknown local daemon operation/u)
  const manage = machineCaller(server.registrations.current.operations)
  const listing = await manage("directoryList", { path: folders })
  assert.equal(listing.path, folders)
  assert.deepEqual(listing.directories, [{ name: "project", path: join(folders, "project"), hidden: false }])
  await assert.rejects(manage("directoryList", { path: "relative" }), /absolute path/u)
  assert.equal((await manage("directoryList", { path: folders })).path, folders)
  assert.deepEqual(client.events, [])
})

test("request validation errors retain authenticated discovery connections", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-validation-"))
  const peers = unusedPeers()
  const server = await startControlServer(peers, directory, capabilities)
  context.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
  const discovery = await readDaemonDiscovery(directory)
  const client = new Client(discovery.endpoint)
  context.after(() => client.close())
  await client.call("hello", { token: discovery.token })
  for (const method of ["providerList", "terminalList", "systemStatus", "workspaceCreate", "agentOffer", "offer"]) {
    await assert.rejects(client.request(method, {}), /Unknown local daemon operation/u)
  }
  await assert.rejects(client.request("futureOperation", {}), /Unknown local daemon operation: futureOperation/u)
  assert.deepEqual(await client.call("capabilities", {}), await capabilities())
  await assert.rejects(client.request("permissionRequest", { permission: "unknown" }), /Unknown system permission/u)
  await assert.rejects(client.request("localClose", null), /Expected an object/u)
  assert.deepEqual(await client.call("capabilities", {}), await capabilities())
})

test("authenticated control clients can list the local catalog for accountless Open With", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-catalog-"))
  const peers = unusedPeers()
  const server = await startControlServer(peers, directory, capabilities)
  context.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
  const discovery = await readDaemonDiscovery(directory)
  const blocked = new Client(discovery.endpoint)
  const client = new Client(discovery.endpoint)
  context.after(() => { blocked.close(); client.close() })
  await assert.rejects(blocked.request("catalogList", {}), /Authenticate/u)
  await client.call("hello", { token: discovery.token })
  const catalog = await client.call("catalogList", {})
  assert.equal(typeof catalog.machineId, "string")
  assert.deepEqual(catalog.workspaces, [])
  assert.deepEqual(catalog.sessions, [])
})

test("invalid framing and request IDs still disconnect, as do unauthenticated validation errors", { timeout: 15_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-control-framing-"))
  const peers = unusedPeers()
  const starting = startControlServer(peers, directory, capabilities)
  context.after(async () => {
    try { await (await starting).close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  await starting
  context.signal.throwIfAborted()
  const discovery = await readDaemonDiscovery(directory)
  for (const payload of ["{invalid json}\n", JSON.stringify({ id: "1", method: "capabilities", params: {} }) + "\n"]) {
    const client = new Client(discovery.endpoint, context.signal)
    context.after(() => client.close())
    await client.call("hello", { token: discovery.token })
    const socketClosed = once(client.socket, "close", { signal: context.signal })
    client.socket.write(payload)
    await socketClosed
  }
  const unauthenticated = new Client(discovery.endpoint, context.signal)
  context.after(() => unauthenticated.close())
  const closed = once(unauthenticated.socket, "close", { signal: context.signal })
  await assert.rejects(unauthenticated.request("hello", { token: null }), /Missing authentication token/u)
  await closed
})

test("shutdown validation, discovery pid, and autoContinue system backlog", { timeout: 30_000 }, async context => {
  for (const ok of [{}, { autoContinue: false }, { autoContinue: true }, { autoContinue: true, continuePrompt: "Resume" }]) {
    assert.deepEqual(parseControlRequest({ id: 1, method: "shutdown", params: ok }), { id: 1, method: "shutdown", params: ok })
  }
  for (const bad of [{ autoContinue: "true" }, { autoContinue: null }, { autoContinue: true, continuePrompt: " " }, { autoContinue: true, continuePrompt: 1 }]) {
    assert.throws(() => parseControlRequest({ id: 1, method: "shutdown", params: bad }), /Invalid shutdown/u)
  }

  const pidDir = await mkdtemp(join(tmpdir(), "df-discovery-pid-"))
  context.after(() => rm(pidDir, { recursive: true, force: true }))
  const endpoint = process.platform === "win32" ? "\\\\.\\pipe\\deskfleet-pid-test" : join(pidDir, "c.sock")
  const token = "b".repeat(64)
  await writeFile(daemonDiscoveryPath(pidDir), JSON.stringify({ endpoint, token }))
  assert.deepEqual(await readDaemonDiscovery(pidDir), { endpoint, token })
  await writeFile(daemonDiscoveryPath(pidDir), JSON.stringify({ endpoint, token, pid: 12345 }))
  assert.deepEqual(await readDaemonDiscovery(pidDir), { endpoint, token, pid: 12345 })
  await writeFile(daemonDiscoveryPath(pidDir), JSON.stringify({ endpoint, token, pid: 0 }))
  await assert.rejects(readDaemonDiscovery(pidDir), /Invalid local daemon discovery file/u)

  for (const scenario of [
    { name: "default prompt", params: { autoContinue: true } as ShutdownParams, expected: DEFAULT_SHUTDOWN_CONTINUE_PROMPT },
    { name: "custom prompt", params: { autoContinue: true, continuePrompt: "Resume after upgrade" } as ShutdownParams, expected: "Resume after upgrade" },
    { name: "legacy empty", params: {} as ShutdownParams, expected: undefined },
  ]) {
    await context.test(scenario.name, async sub => {
      const directory = await mkdtemp(join(tmpdir(), "df-control-shutdown-ac-"))
      const workspaceDir = join(directory, "workspace")
      await mkdir(workspaceDir, { recursive: true })
      let expectedOriginId = ""
      let expectedLocalMachineId = ""
      let prompted = false
      const provider: AgentProvider = {
        id: "fixture",
        async connect(_config: AgentConfig, client: AgentClient): Promise<AgentConnection> {
          let active: ((result: acp.PromptResponse) => void) | undefined
          return {
            initialization: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
            newSession: async () => ({ sessionId: "provider-session-1" }),
            resume: async () => ({}),
            setConfigOption: async () => ({ configOptions: [] }),
            steer: async () => ({ outcome: "inactive" }),
            prompt: async params => {
              prompted = true
              await client.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working\n" } } })
              return await new Promise<acp.PromptResponse>(resolve => { active = resolve })
            },
            cancel: async () => { active?.({ stopReason: "cancelled" }); active = undefined },
            close: async () => { active?.({ stopReason: "cancelled" }); active = undefined },
          }
        },
      }
      const received: ShutdownParams[] = []
      const server = await startControlServer(
        unusedPeers(), directory, capabilities, undefined, params => received.push(params), undefined, provider,
        {
          centralTransport: {
            fetch: async () => new Response(JSON.stringify({
              serverId: "server-1",
              machine: { id: "machine-1", teamId: "team-1", originId: expectedOriginId, localMachineId: expectedLocalMachineId },
            }), { status: 200, headers: { "content-type": "application/json" } }),
            socket: () => ({ readyState: 0, send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null, addEventListener() {} }),
          },
        },
      )
      sub.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })

      const discovery = await readDaemonDiscovery(directory)
      assert.equal(discovery.pid, process.pid)
      const client = new Client(discovery.endpoint)
      sub.after(() => client.close())
      await client.call("hello", { token: discovery.token })

      const prepared = await client.call("centralPrepareEnrollment", { serverUrl: "http://127.0.0.1:9", teamId: "team-1" })
      expectedOriginId = prepared.identity.originId
      expectedLocalMachineId = prepared.identity.machineId
      await client.call("centralEnroll", { serverUrl: "http://127.0.0.1:9", teamId: "team-1", machineId: "machine-1", originId: expectedOriginId, token: "tok" })

      const machine = server.registrations.forTeam({ serverUrl: "http://127.0.0.1:9", teamId: "team-1" })
      const createdProvider = await machine.providers.create({ template: "codex", name: "Fixture", inheritShellEnvironment: false, env: {} })
      const workspace = await machineCaller(machine.operations)("workspaceCreate", { name: "Work", directories: [{ path: workspaceDir }] })
      const actor = { kind: "user" as const, userId: "u-1", deviceId: "d-1" }
      const { session: { id: sessionId } } = await machine.agents.handle("_deskfleet/session/create", {
        workspaceId: workspace.id, provider: createdProvider.id, operationId: randomUUID(), context: "directory",
      }, actor) as AgentSnapshot
      await machine.agents.handle("_deskfleet/input/submit", {
        sessionId, operationId: randomUUID(), content: [{ type: "text", text: "work" }], delivery: "backlog",
      }, actor)
      const deadline = Date.now() + 10_000
      while (!(prompted && (await machine.agents.journal.read(sessionId)).turns[0]?.state === "running")) {
        if (Date.now() >= deadline) throw new Error("Timed out waiting for running turn")
        await delay(20)
      }

      assert.equal(await client.call("shutdown", scenario.params), null)
      const afterAck = await machine.agents.journal.read(sessionId)
      while (!received.length) {
        if (Date.now() >= deadline) throw new Error("Timed out waiting for shutdown callback")
        await delay(10)
      }
      assert.deepEqual(received, [scenario.params])
      if (scenario.expected) {
        assert.equal(afterAck.turns[0]?.state, "interrupted")
        assert.equal(afterAck.inputs.at(-1)?.author.kind, "system")
        assert.equal(afterAck.inputs.at(-1)?.state, "pending")
        assert.deepEqual(afterAck.inputs.at(-1)?.content, [{ type: "text", text: scenario.expected }])
      } else {
        assert.equal(afterAck.turns[0]?.state, "running")
        assert.equal(afterAck.inputs.some(input => input.author.kind === "system"), false)
      }
    })
  }
})
