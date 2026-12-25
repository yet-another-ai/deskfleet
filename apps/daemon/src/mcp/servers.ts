import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import { formatErrorMessage, redactSensitiveErrorText } from "@deskfleet/protocol/error-message"
import { adapterProcess, AUV_MCP_ARGUMENT } from "../acp/adapter-host.ts"
import { detectedHttpProtocol, mcpServerInput, validateMcpServerId } from "./server-input.ts"
import type { McpConnection } from "@deskfleet/mcp/client"
import type { McpDetectedHttpProtocol, McpHttpProtocol, McpServerConfig, McpServerInput, McpServerSnapshot } from "@deskfleet/protocol/mcp-servers"

const BUILTIN_AUV_ID = "builtin-auv"
const DEFAULT_PROBE_TIMEOUT_MS = 3_000
const DEFAULT_AVAILABILITY_TTL_MS = 15_000

export type McpHttpProtocolProbe = (
  target: { url: string; headers: Record<string, string>; protocol?: McpHttpProtocol; detectedProtocol?: McpDetectedHttpProtocol },
  signal: AbortSignal,
) => Promise<McpDetectedHttpProtocol>

type HttpMcpServerConfig = Extract<McpServerConfig, { transport: "http" }>
type HttpProbeOutcome = { available: boolean; protocol?: McpDetectedHttpProtocol; error?: string; abortedByWaiters?: boolean }
type AvailabilityEntry = { available: boolean; protocol?: McpDetectedHttpProtocol; error?: string; expiresAt: number }
type InFlightProbe = { controller: AbortController; waiters: number; cache: boolean; invalidated: boolean; promise: Promise<HttpProbeOutcome> }

function sameHeaders(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.hasOwn(right, key) && left[key] === right[key])
}

function httpTargetFingerprint(url: string, headers: Record<string, string>, protocol: McpHttpProtocol = "auto"): string {
  return JSON.stringify([protocol, url, Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))])
}

function acpHttpType(server: HttpMcpServerConfig): "http" | "sse" {
  const effective = server.protocol && server.protocol !== "auto"
    ? server.protocol
    : server.detectedProtocol ?? "streamable-http"
  return effective === "sse" ? "sse" : "http"
}

async function isExecutableStdioCommand(command: string): Promise<string | undefined> {
  try {
    if (!(await stat(command)).isFile()) return "MCP executable path is not a file"
    await access(command, process.platform === "win32" ? constants.F_OK : constants.X_OK)
    return undefined
  } catch (error) {
    return redactSensitiveErrorText(formatErrorMessage(error))
  }
}

/** Additional MCP settings are machine-local; credentials never enter catalog or conversation replication. */
export class McpServers {
  readonly #directory: string
  readonly #path: string
  readonly #auvPath?: string
  readonly #probe?: McpHttpProtocolProbe
  readonly #probeTimeoutMs: number
  readonly #availabilityTtlMs: number
  readonly #now: () => number
  readonly #listeners = new Set<() => void>()
  readonly #inFlightProbes = new Map<string, InFlightProbe>()
  readonly #availabilityCache = new Map<string, AvailabilityEntry>()
  #servers: McpServerConfig[] = []
  #revision = randomUUID()
  #queue: Promise<unknown> = Promise.resolve()

  constructor(
    directory: string,
    auvPath?: string,
    probe?: McpHttpProtocolProbe,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    options: { availabilityTtlMs?: number; now?: () => number } = {},
  ) {
    this.#directory = directory
    this.#path = join(directory, "mcp-servers.json")
    this.#auvPath = auvPath
    this.#probe = probe
    this.#probeTimeoutMs = probeTimeoutMs
    this.#availabilityTtlMs = options.availabilityTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS
    this.#now = options.now ?? (() => Date.now())
  }

  #builtInAuv(enabled = true): McpServerConfig {
    return {
      id: BUILTIN_AUV_ID,
      builtIn: true,
      name: "auv",
      enabled,
      transport: "stdio",
      command: this.#auvPath!,
      args: ["mcp", "serve"],
      env: {},
    }
  }

  async init(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    let data: string
    try { data = await readFile(this.#path, "utf8") }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      this.#servers = this.#auvPath ? [this.#builtInAuv()] : []
      this.invalidateAvailabilityCache()
      await this.#save(this.#servers)
      return
    }
    const value: unknown = JSON.parse(data)
    if (!value || typeof value !== "object" || !("servers" in value) || !Array.isArray(value.servers)) throw new Error("Invalid MCP server configuration")
    const ids = new Set<string>()
    const names = new Set<string>()
    const loaded: McpServerConfig[] = []
    let migrated = false
    for (const entry of value.servers as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid MCP server configuration")
      const { id, builtIn: _builtIn, detectedProtocol: rawDetected, ...rest } = entry as Record<string, unknown>
      validateMcpServerId(id)
      // Migrate legacy persisted `transport: "sse"` entries in place.
      const input = rest.transport === "sse"
        ? (migrated = true, { ...rest, transport: "http", protocol: "sse" })
        : rest
      const isAuv = typeof input.name === "string" && input.name.trim().toLowerCase() === "auv"
      const server = mcpServerInput(input, isAuv)
      if (isAuv) {
        if (!this.#auvPath || names.has("auv")) continue
        ids.add(BUILTIN_AUV_ID); names.add("auv")
        loaded.push(this.#builtInAuv(server.enabled))
        continue
      }
      if (ids.has(id) || names.has(server.name.toLowerCase())) throw new Error("Duplicate MCP server")
      ids.add(id); names.add(server.name.toLowerCase())
      if (server.transport === "http") {
        const detected = !server.protocol ? detectedHttpProtocol(rawDetected) : undefined
        loaded.push({ id, ...server, ...(detected ? { detectedProtocol: detected } : {}) })
      } else {
        loaded.push({ id, ...server })
      }
    }
    if (this.#auvPath && !names.has("auv")) {
      loaded.unshift(this.#builtInAuv())
      migrated = true
    }
    if (migrated) await this.#save(loaded)
    this.#servers = loaded
    this.#revision = randomUUID()
    this.invalidateAvailabilityCache()
  }

  snapshot(): McpServerSnapshot { return { revision: this.#revision, servers: structuredClone(this.#servers) } }

  invalidateAvailabilityCache(serverId?: string): void {
    if (!serverId) {
      this.#availabilityCache.clear()
      for (const entry of this.#inFlightProbes.values()) entry.invalidated = true
      return
    }
    const server = this.#servers.find(item => item.id === serverId)
    if (!server || server.transport !== "http") return
    const key = httpTargetFingerprint(server.url, server.headers, server.protocol ?? "auto")
    this.#availabilityCache.delete(key)
    const inFlight = this.#inFlightProbes.get(key)
    if (inFlight) inFlight.invalidated = true
  }

  #stdioProcess(server: Extract<McpServerConfig, { transport: "stdio" }>): { command: string; args: string[]; env: { name: string; value: string }[] } {
    if (server.builtIn && this.#auvPath) {
      const launch = adapterProcess(AUV_MCP_ARGUMENT)
      const env = Object.entries({ ...launch.env, DESKFLEET_AUV_PATH: this.#auvPath })
        .flatMap(([name, value]) => value === undefined ? [] : [{ name, value }])
      return { command: launch.command, args: [...launch.args ?? []], env }
    }
    return {
      command: server.command,
      args: [...server.args],
      env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
    }
  }

  #toAcpServer(server: McpServerConfig): McpServer {
    if (server.transport !== "stdio") {
      return {
        name: server.name,
        type: acpHttpType(server),
        url: server.url,
        headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
      }
    }
    return { name: server.name, ...this.#stdioProcess(server) }
  }

  resolve(): McpServer[] {
    return this.#servers.filter(server => server.enabled).map(server => this.#toAcpServer(server))
  }

  /** Build a live client connection for settings checks without exposing stored credentials to clients. */
  connection(config: McpServerConfig, cwd: string): McpConnection {
    if (config.transport === "http") {
      return {
        transport: "http",
        url: config.url,
        headers: { ...config.headers },
        ...(config.protocol ? { protocol: config.protocol } : {}),
        ...(config.detectedProtocol ? { detectedProtocol: config.detectedProtocol } : {}),
      }
    }
    const { command, args, env } = this.#stdioProcess(config)
    return {
      transport: "stdio",
      command,
      args,
      env: Object.fromEntries(env.map(({ name, value }) => [name, value])),
      cwd,
    }
  }

  /** Resolve enabled MCP servers for a session, skipping temporarily unavailable external servers without mutating settings. */
  async resolveAsync(signal?: AbortSignal): Promise<McpServer[]> {
    signal?.throwIfAborted()
    const skippedIds = new Set<string>()
    await Promise.all(this.#servers.filter(server => server.enabled && !server.builtIn).map(async server => {
      if (server.transport === "stdio") {
        const error = await isExecutableStdioCommand(server.command)
        signal?.throwIfAborted()
        if (error) {
          skippedIds.add(server.id)
          console.warn(`Skipping unavailable MCP server "${server.name}" (stdio): ${error}`)
        }
        return
      }
      if (!this.#probe) return
      const target = {
        url: server.url,
        headers: { ...server.headers },
        ...(server.protocol ? { protocol: server.protocol } : {}),
        ...(server.detectedProtocol ? { detectedProtocol: server.detectedProtocol } : {}),
      }
      const outcome = await this.#checkHttpAvailability(target, signal)
      signal?.throwIfAborted()
      if (outcome.available) {
        if (!server.protocol && outcome.protocol && outcome.protocol !== server.detectedProtocol) {
          await this.recordDetectedProtocol(server.id, { url: server.url, headers: target.headers }, outcome.protocol)
        }
      } else {
        skippedIds.add(server.id)
        console.warn(`Skipping unavailable MCP server "${server.name}" (http): ${outcome.error ?? "unreachable"}`)
      }
    }))
    signal?.throwIfAborted()
    return this.#servers
      .filter(server => server.enabled && !skippedIds.has(server.id))
      .map(server => this.#toAcpServer(server))
  }

  onChanged(listener: () => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener) }

  create(value: McpServerInput): Promise<McpServerConfig> {
    const input = mcpServerInput(value)
    return (async () => {
      this.#uniqueName(input.name)
      const detected = input.transport === "http" && input.enabled && !input.protocol
        ? (await this.#probeTarget({ url: input.url, headers: input.headers })).protocol
        : undefined
      return this.#mutate(async () => {
        this.#uniqueName(input.name)
        const server: McpServerConfig = input.transport === "http"
          ? { id: randomUUID(), ...input, ...(detected ? { detectedProtocol: detected } : {}) }
          : { id: randomUUID(), ...input }
        await this.#commit([...this.#servers, server])
        return structuredClone(server)
      })
    })()
  }

  update(id: string, value: McpServerInput): Promise<McpServerConfig> {
    const input = mcpServerInput(value, id === BUILTIN_AUV_ID)
    return (async () => {
      const current = this.#get(id)
      let probed: McpDetectedHttpProtocol | undefined
      if (!current.builtIn && input.transport === "http" && input.enabled && !input.protocol) {
        this.#uniqueName(input.name, id)
        const unchangedTarget = current.transport === "http"
          && !current.protocol
          && current.url === input.url
          && sameHeaders(current.headers, input.headers)
        if (!unchangedTarget || !current.detectedProtocol) {
          probed = (await this.#probeTarget({ url: input.url, headers: input.headers })).protocol
        }
      }
      return this.#mutate(async () => {
        const existing = this.#get(id)
        if (existing.builtIn) {
          const server = this.#builtInAuv(input.enabled)
          await this.#commit(this.#servers.map(previous => previous.id === id ? server : previous))
          return structuredClone(server)
        }
        this.#uniqueName(input.name, id)
        let server: McpServerConfig
        if (input.transport === "http") {
          const reuseDetected = !input.protocol
            && existing.transport === "http"
            && !existing.protocol
            && existing.url === input.url
            && sameHeaders(existing.headers, input.headers)
            ? existing.detectedProtocol
            : undefined
          const detected = !input.protocol ? (probed ?? reuseDetected) : undefined
          server = { id, ...input, ...(detected ? { detectedProtocol: detected } : {}) }
        } else {
          server = { id, ...input }
        }
        await this.#commit(this.#servers.map(previous => previous.id === id ? server : previous))
        return structuredClone(server)
      })
    })()
  }

  /** Persists a newly probed protocol without bumping the settings revision (no user config changed). */
  recordDetectedProtocol(
    id: string,
    expected: { url: string; headers: Record<string, string> },
    protocol: McpDetectedHttpProtocol,
  ): Promise<void> {
    return this.#mutate(async () => {
      const existing = this.#servers.find(server => server.id === id)
      if (!existing || existing.transport !== "http" || existing.protocol) return
      if (existing.url !== expected.url || !sameHeaders(existing.headers, expected.headers)) return
      if (existing.detectedProtocol === protocol) return
      const next = this.#servers.map(previous => previous.id === id ? { ...existing, detectedProtocol: protocol } : previous)
      await this.#save(next)
      this.#servers = next
      for (const listener of this.#listeners) listener()
    })
  }

  remove(id: string): Promise<void> {
    return this.#mutate(async () => {
      if (this.#get(id).builtIn) throw new Error("Built-in MCP servers cannot be removed")
      await this.#commit(this.#servers.filter(server => server.id !== id))
    })
  }

  async #checkHttpAvailability(
    target: Parameters<McpHttpProtocolProbe>[0],
    signal?: AbortSignal,
  ): Promise<HttpProbeOutcome> {
    signal?.throwIfAborted()
    const key = httpTargetFingerprint(target.url, target.headers, target.protocol ?? "auto")
    const cached = this.#availabilityCache.get(key)
    if (cached && this.#now() < cached.expiresAt) return cached
    if (cached) this.#availabilityCache.delete(key)
    return this.#probeTarget(target, signal, true)
  }

  async #probeTarget(
    target: Parameters<McpHttpProtocolProbe>[0],
    signal?: AbortSignal,
    cache = false,
  ): Promise<HttpProbeOutcome> {
    const probe = this.#probe
    if (!probe) return { available: true }
    signal?.throwIfAborted()
    const key = httpTargetFingerprint(target.url, target.headers, target.protocol ?? "auto")
    let entry = this.#inFlightProbes.get(key)
    if (!entry) {
      const controller = new AbortController()
      const probeSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.#probeTimeoutMs)])
      const created: InFlightProbe = { controller, waiters: 0, cache, invalidated: false, promise: Promise.resolve({ available: false }) }
      const promise = probe(target, probeSignal)
        .then(
          (protocol): HttpProbeOutcome => ({ available: true, protocol }),
          (error): HttpProbeOutcome => ({ available: false, abortedByWaiters: controller.signal.aborted, error: redactSensitiveErrorText(formatErrorMessage(error)) }),
        )
        .then(outcome => {
          if (created.cache && !created.invalidated && !outcome.abortedByWaiters && this.#availabilityTtlMs > 0) {
            this.#availabilityCache.set(key, {
              available: outcome.available,
              ...(outcome.protocol ? { protocol: outcome.protocol } : {}),
              ...(outcome.error ? { error: outcome.error } : {}),
              expiresAt: this.#now() + this.#availabilityTtlMs,
            })
          }
          return outcome
        })
        .finally(() => {
          if (this.#inFlightProbes.get(key)?.promise === promise) this.#inFlightProbes.delete(key)
        })
      created.promise = promise
      entry = created
      this.#inFlightProbes.set(key, entry)
    } else if (cache) {
      entry.cache = true
    }
    entry.waiters++
    if (!signal) {
      try { return await entry.promise }
      finally { entry.waiters-- }
    }
    return new Promise<HttpProbeOutcome>((resolve, reject) => {
      let settled = false
      const release = (abortReason?: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        entry.waiters--
        if (entry.waiters === 0 && abortReason !== undefined) {
          entry.controller.abort(abortReason)
          if (this.#inFlightProbes.get(key) === entry) this.#inFlightProbes.delete(key)
        }
      }
      const onAbort = () => { release(signal.reason); reject(signal.reason) }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener("abort", onAbort, { once: true })
      entry.promise.then(
        result => { release(); resolve(result) },
        error => { release(); reject(error) },
      )
    })
  }

  #get(id: string): McpServerConfig {
    validateMcpServerId(id)
    const server = this.#servers.find(server => server.id === id)
    if (!server) throw new Error("MCP server was not found")
    return server
  }
  #uniqueName(name: string, id?: string): void {
    if (this.#servers.some(server => server.id !== id && server.name.toLowerCase() === name.toLowerCase())) throw new Error("An MCP server with this name already exists")
  }
  #mutate<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.#queue.then(action)
    this.#queue = operation.catch(() => {})
    return operation
  }
  async #commit(servers: McpServerConfig[]): Promise<void> {
    await this.#save(servers)
    this.#servers = servers
    this.#revision = randomUUID()
    this.invalidateAvailabilityCache()
    for (const listener of this.#listeners) listener()
  }
  async #save(servers: McpServerConfig[]): Promise<void> {
    const temporary = `${this.#path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ servers }, null, 2) + "\n", { mode: 0o600, flag: "wx" })
      await rename(temporary, this.#path)
    } finally { await rm(temporary, { force: true }) }
  }
}
