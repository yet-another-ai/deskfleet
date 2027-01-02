import type { AgentQuotaAuthority } from "../agent/quotas.ts"
import type { routeSuperMessage } from "../super-agent/router.ts"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { connect, createServer, type Socket } from "node:net"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import type { NativePeer, PeerConfig } from "@deskfleet/native"
import { desktopCapabilities, supportsDesktop } from "../desktop/capabilities.ts"
import { daemonDiscoveryPath, readDaemonDiscovery } from "./discovery.ts"
import { DEFAULT_SHUTDOWN_CONTINUE_PROMPT, MAX_CONTROL_MESSAGE_BYTES, desktopErrorReason, type ActiveDesktopController, type ControlMessage, type ControlRequest, type DaemonDiscovery, type DesktopCapabilities, type ShutdownParams } from "@deskfleet/protocol/control"
import { parseControlRequest, readControlEnvelope } from "./request.ts"
import { endControlSocket } from "./socket.ts"
import { LocalChannelWriter } from "./local-channel-writer.ts"
import type { TerminalFactory } from "../terminals/terminals.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import { DesktopPermissions } from "../desktop/permissions.ts"
import type { AgentProvider } from "../acp/connection.ts"
import type { CentralClient } from "../central/client.ts"
import { MachineRuntime } from "../machine/runtime.ts"
import type { CentralTransport } from "@deskfleet/client/central-transport"
import type { Container } from "injeca"

/** The daemon's ownership surface, injectable without screen capture in tests. */
export interface ControlPeers {
  create(id: string, config: PeerConfig): Promise<NativePeer>
  close(id: string): Promise<void>
}

type Capabilities = (preview?: boolean) => Promise<DesktopCapabilities>
const discoverDesktop: Capabilities = preview => desktopCapabilities(undefined, preview)

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class ControlConnection {
  readonly #socket: Socket
  readonly #token: string
  readonly #capabilities: Capabilities
  readonly #permissions: DesktopPermissions
  readonly #prepareShutdown: (params: ShutdownParams) => Promise<void>
  readonly #onShutdownRequested?: (params: ShutdownParams) => void
  readonly #machine: MachineRuntime
  readonly #localPeers = new Map<string, CentralClient>()
  readonly #localWriter: LocalChannelWriter
  readonly #unsubscribe: () => void
  readonly #unsubscribeDesktopViewers: () => void
  #authenticated = false
  #closing: Promise<void> | undefined

  constructor(
    socket: Socket,
    token: string,
    capabilities: Capabilities,
    permissions: DesktopPermissions,
    machine: MachineRuntime,
    prepareShutdown: (params: ShutdownParams) => Promise<void>,
    onShutdownRequested?: (params: ShutdownParams) => void,
  ) {
    this.#socket = socket
    this.#localWriter = new LocalChannelWriter(socket)
    this.#token = token
    this.#capabilities = capabilities
    this.#permissions = permissions
    this.#prepareShutdown = prepareShutdown
    this.#onShutdownRequested = onShutdownRequested
    this.#machine = machine
    this.#unsubscribe = permissions.onChange(permissions => {
      if (this.#authenticated) this.#send({ event: { kind: "desktopPermissionsChanged", permissions } })
    })
    this.#unsubscribeDesktopViewers = machine.onDesktopViewersChanged(active => {
      if (this.#authenticated) this.#send({ event: { kind: "desktopViewersChanged", active } })
    })
    socket.on("error", () => {})
    socket.once("close", () => { void this.close().catch(error => console.error("Local channel cleanup failed", error)) })
  }

  #send(value: ControlMessage): void {
    if (this.#socket.destroyed || this.#socket.writableEnded) return
    const data = JSON.stringify(value) + "\n"
    if (this.#socket.writableLength > MAX_CONTROL_MESSAGE_BYTES * 4) {
      this.#socket.destroy()
      return
    }
    this.#socket.write(data)
  }

  async run(): Promise<void> {
    let pending = Buffer.alloc(0)
    try {
      for await (const data of this.#socket) {
        pending = Buffer.concat([pending, data as Buffer])
        for (;;) {
          const end = pending.indexOf(10)
          if (end < 0) break
          if (end > MAX_CONTROL_MESSAGE_BYTES) throw new Error("Local daemon request is too large")
          const envelope = readControlEnvelope(JSON.parse(pending.subarray(0, end).toString("utf8")))
          pending = pending.subarray(end + 1)
          try {
            if (!this.#authenticated && envelope.method !== "hello") throw new Error("Authenticate with the local daemon first")
            const request = parseControlRequest(envelope)
            const result = await this.#handle(request)
            if (request.method === "shutdown") {
              // Flush the acknowledgement before shutdown closes client sockets.
              await endControlSocket(this.#socket, JSON.stringify({ id: request.id, result }) + "\n")
              this.#onShutdownRequested?.(request.params)
              return
            }
            if (request.method !== "localAck") this.#send({ id: request.id, result })
          } catch (error) {
            const reason = desktopErrorReason(error)
            this.#send({ id: envelope.id, error: message(error), ...(reason ? { reason } : {}) })
            if (!this.#authenticated) {
              await endControlSocket(this.#socket)
              return
            }
          }
          if (this.#socket.destroyed) return
        }
        if (pending.length > MAX_CONTROL_MESSAGE_BYTES) throw new Error("Local daemon request is too large")
      }
    } catch {
      // Malformed framing and socket errors terminate only this connection.
      this.#socket.destroy()
    } finally {
      await this.close()
    }
  }

  notifyDesktopControllers(controllers: ActiveDesktopController[]): void {
    if (this.#authenticated) this.#send({ event: { kind: "desktopControllersChanged", controllers } })
  }

  async #handle(request: ControlRequest): Promise<unknown> {
    if (request.method === "hello") {
      const received = Buffer.from(request.params.token)
      const expected = Buffer.from(this.#token)
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error("Local daemon authentication failed")
      this.#authenticated = true
      return {
        name: hostname(),
        desktop: await supportsDesktop(),
        activeDesktopViewers: this.#machine.activeDesktopViewers(),
        ...await this.#permissions.readState(),
        desktopControllers: this.#machine.activeDesktopControllers(),
      }
    }
    if (this.#closing) throw new Error("Local daemon connection is closed")
    switch (request.method) {
      case "permissionsRefresh": return this.#permissions.refresh()
      case "permissionRequest": return this.#permissions.requestPermission(request.params.permission)
      case "centralStatus": return this.#machine.status()
      case "centralPrepareEnrollment": return this.#machine.prepareEnrollment(request.params)
      case "centralEnroll": return this.#machine.enroll(request.params)
      case "catalogList": return this.#machine.listCatalog()
      case "localOpen": {
        const { peerId, token, teamId, machineId } = request.params
        if (this.#localPeers.size >= 16) throw new Error("Too many local channels on this connection")
        const central = this.#machine.forLocalChannel(teamId, machineId)
        central.openLocal(peerId, token, this, {
          send: (data, isString) => this.#localWriter.send(peerId, data, isString),
          close: error => {
            this.#localPeers.delete(peerId)
            this.#localWriter.close(peerId)
            this.#send({ event: { kind: "localChannelClosed", peerId, ...(error ? { error } : {}) } })
          },
        })
        this.#localPeers.set(peerId, central)
        return null
      }
      case "localSend": {
        const { peerId, data, isString } = request.params
        const central = this.#localPeers.get(peerId)
        if (!central) throw new Error("Unknown local channel on this connection")
        central.sendLocal(peerId, this, Buffer.from(data, isString ? "utf8" : "base64"), isString)
        return null
      }
      case "localClose": {
        const { peerId } = request.params
        await this.#localPeers.get(peerId)?.closeLocal(peerId, this)
        return null
      }
      case "localAck": {
        this.#localWriter.acknowledge(request.params.peerId, request.params.sequence)
        return null
      }
      case "shutdown":
        if (!this.#onShutdownRequested) throw new Error("Daemon shutdown is unavailable")
        await this.#prepareShutdown(request.params)
        return null
      case "desktopDisconnect":
        return this.#machine.disconnectDesktop()
      case "capabilities":
        return this.#capabilities(request.params.preview)
    }
  }

  close(): Promise<void> {
    this.#socket.destroy()
    this.#unsubscribe()
    this.#unsubscribeDesktopViewers()
    this.#localWriter.close()
    this.#closing ??= Promise.allSettled([...this.#localPeers].map(([id, central]) => central.closeLocal(id, this))).then(results => {
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, "Failed to close local channels")
    })
    return this.#closing
  }
}

async function endpointIsLive(endpoint: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(endpoint)
    const finish = (live: boolean) => { socket.destroy(); resolve(live) }
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    socket.setTimeout(1_000, () => finish(true))
  })
}

async function publishDiscovery(directory: string, discovery: DaemonDiscovery): Promise<void> {
  const path = daemonDiscoveryPath(directory)
  try {
    await writeFile(path, JSON.stringify(discovery), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const previous = await readDaemonDiscovery(directory)
    if (await endpointIsLive(previous.endpoint)) throw new Error("A local DeskFleet daemon is already running")
    // Only replace the stale record we inspected; publication itself remains exclusive.
    const current = await readDaemonDiscovery(directory)
    if (current.token !== previous.token) throw new Error("Local daemon discovery changed during startup; retry")
    await rm(path)
    await writeFile(path, JSON.stringify(discovery), { flag: "wx", mode: 0o600 })
  }
}

export async function startControlServer(peers: ControlPeers, directory: string, capabilities: Capabilities = discoverDesktop, terminalFactory?: TerminalFactory, onShutdownRequested?: (params: ShutdownParams) => void, permissions = new DesktopPermissions(), agentProvider?: AgentProvider, options: { superRoute?: typeof routeSuperMessage; agentQuotas?: AgentQuotaAuthority; auvPath?: string; workspaceDirectory?: string; openCatalog?: Parameters<DaemonCatalog["init"]>[0]; centralTransport?: CentralTransport; parentContainer?: Container } = {}) {
  const machine = new MachineRuntime(directory, { peers, capabilities, desktopPermissions: permissions, agentProvider, terminalFactory, ...options })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") await chmod(directory, 0o700)
  const temporary = await mkdtemp(join(tmpdir(), "df-ipc-"))
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\deskfleet-${randomUUID()}` : join(temporary, "c.sock")
  const discovery: DaemonDiscovery = { endpoint, token: randomBytes(32).toString("hex"), pid: process.pid }
  const connections = new Set<ControlConnection>()
  const running = new Set<Promise<void>>()
  let preparingShutdown: Promise<void> | undefined
  const prepareShutdown = (params: ShutdownParams): Promise<void> => {
    if (!params.autoContinue) return preparingShutdown ?? Promise.resolve()
    const prompt = params.continuePrompt?.trim() || DEFAULT_SHUTDOWN_CONTINUE_PROMPT
    preparingShutdown ??= machine.interruptRunningSessions(() => true, prompt).catch(error => {
      preparingShutdown = undefined
      throw error
    })
    return preparingShutdown
  }
  const unsubscribeControllers = machine.onDesktopControllersChanged(() => {
    const controllers = machine.activeDesktopControllers()
    for (const connection of connections) connection.notifyDesktopControllers(controllers)
  })
  let stopping: Promise<void> | undefined
  let ready!: () => void
  let failed!: (error: unknown) => void
  const initialized = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject })
  void initialized.catch(() => {})
  const server = createServer(socket => {
    if (stopping) { socket.destroy(); return }
    let connection: ControlConnection | undefined
    const operation = initialized.then(() => {
      if (stopping || socket.destroyed) { socket.destroy(); return }
      connection = new ControlConnection(socket, discovery.token, capabilities, permissions, machine, prepareShutdown, onShutdownRequested)
      connections.add(connection)
      return connection.run()
    }).catch(error => {
      if (published) console.error("Local desktop connection failed", error)
      socket.destroy()
      return connection?.close().catch(cleanup => console.error("Local connection cleanup failed", cleanup))
    }).finally(() => { if (connection) connections.delete(connection); running.delete(operation) })
    running.add(operation)
  })
  let published = false
  let closing: Promise<void> | undefined
  const stop = () => stopping ??= (async () => {
    // Keep discovery bound while providers settle accepted RPCs and persist their
    // final state. Existing host connections are closed only on host shutdown.
    const results = await Promise.allSettled([machine.stop(), ...[...connections].map(connection => connection.close()), ...running])
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, "Failed to stop local daemon connections")
  })()
  const close = () => closing ??= (async () => {
    try { await stop() }
    finally {
      try { await machine.close() }
      finally {
        unsubscribeControllers()
        if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        // Discovery remains owned until all daemon resources have finished closing.
        if (published) {
          const current = await readFile(daemonDiscoveryPath(directory), "utf8").catch(() => "")
          if (current === JSON.stringify(discovery)) await rm(daemonDiscoveryPath(directory), { force: true })
        }
        await rm(temporary, { recursive: true, force: true })
      }
    }
  })()
  try {
    server.listen(endpoint)
    await once(server, "listening")
    if (process.platform !== "win32") await chmod(endpoint, 0o600)
    await publishDiscovery(directory, discovery)
    published = true
    // Selection and recovery happen after discovery ownership, so a second
    // startup cannot open a retired directory or rewrite live terminal metadata.
    await machine.init()
    ready()
    return { stop, close, registrations: machine, get central() { return machine.current.central }, get terminals() { return machine.current.terminals } }
  } catch (error) {
    failed(error)
    await close()
    throw error
  }
}
