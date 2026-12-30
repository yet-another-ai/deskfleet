import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { McpServer } from "@agentclientprotocol/sdk/unstable"
import { DESKFLEET_SA_WORKER_TOOLS, DESKFLEET_TOOLS } from "@deskfleet/mcp/tools"
import { adapterProcess, DESKFLEET_MCP_ARGUMENT } from "../acp/adapter-host.ts"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { McpPortForwards } from "../mcp/ports.ts"
import type { McpFiles } from "../mcp/files-peer.ts"

export interface McpCallContext { signal: AbortSignal; readonly ports?: McpPortForwards; readonly files?: Pick<McpFiles, "transfer"> }
export interface AgentMcpScope { sessionId: string; workspaceId?: string; superAgent?: boolean }
export interface AgentMcpLease { servers: McpServer[]; close(): void }
export interface AgentMcpOptions {
  servers?(signal?: AbortSignal): McpServer[] | Promise<McpServer[]>
  isSaWorkerSession?(sessionId: string, creationOperationId?: string): boolean
  authorize(actor: AgentActor, scope: AgentMcpScope): Promise<void>
  ports?(actor: AgentActor, scope: AgentMcpScope): McpPortForwards
  files?(actor: AgentActor, scope: AgentMcpScope): McpFiles
  dispatch(method: string, params: Record<string, unknown>, actor: AgentActor, scope: AgentMcpScope, context: McpCallContext): Promise<unknown>
}
interface Grant { actor: AgentActor; scope: AgentMcpScope; lifetime: AbortController; ports?: McpPortForwards; files?: McpFiles }
const MAX_BODY_BYTES = 1024 * 1024

/** A provider receives only its own revocable delegation, never host discovery or account credentials. */
export class AgentMcp {
  readonly #options: AgentMcpOptions
  readonly #grants = new Map<string, Grant>()
  readonly #requests = new Set<Promise<void>>()
  #server?: Server
  #endpoint?: string

  constructor(options: AgentMcpOptions) { this.#options = options }

  async init(): Promise<void> {
    if (this.#server) throw new Error("Agent MCP is already initialized")
    const server = createServer((request, response) => {
      const pending = this.#handle(request, response).catch(error => {
        if (!response.headersSent) this.#reply(response, 400, { error: error instanceof Error ? error.message : String(error) })
        else response.destroy()
      }).finally(() => this.#requests.delete(pending))
      this.#requests.add(pending)
    })
    this.#server = server
    server.requestTimeout = 30_000
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
    })
    this.#endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  }

  async lease(sessionId: string, workspaceId: string | undefined, actor: AgentActor, superAgent = false, creationOperationId?: string, signal?: AbortSignal): Promise<AgentMcpLease> {
    const extraServers = [...await this.#options.servers?.(signal) ?? []]
    // Local development fixtures have no centrally authenticated user to delegate.
    if (actor.kind !== "user" || !actor.userId || !actor.deviceId) {
      return { servers: extraServers, close() {} }
    }
    if (!this.#endpoint) throw new Error("Agent MCP is unavailable")
    const token = randomBytes(32).toString("hex")
    // The grant carries the user's authority. Each call records its own origin.
    const { via: _via, ...principal } = actor
    this.#grants.set(token, {
      actor: structuredClone(principal), lifetime: new AbortController(),
      scope: { sessionId, ...(workspaceId ? { workspaceId } : {}), ...(superAgent ? { superAgent: true } : {}) },
    })
    const launch = adapterProcess(DESKFLEET_MCP_ARGUMENT)
    const env = Object.entries(launch.env ?? {}).flatMap(([name, value]) => value === undefined ? [] : [{ name, value }])
    const saWorker = this.#options.isSaWorkerSession?.(sessionId, creationOperationId) === true
    return {
      servers: [
        { name: "deskfleet", command: launch.command, args: launch.args ?? [], env: [
          ...env, { name: "DESKFLEET_MCP_ENDPOINT", value: this.#endpoint }, { name: "DESKFLEET_MCP_TOKEN", value: token },
          ...(saWorker ? [{ name: "DESKFLEET_SA_REPORT", value: "1" }] : []),
        ] },
        ...extraServers,
      ],
      close: () => this.#revoke(token),
    }
  }

  #revoke(token: string): void {
    const grant = this.#grants.get(token)
    if (!grant) return
    this.#grants.delete(token)
    grant.lifetime.abort(new Error("Agent MCP delegation has ended"))
    if (grant.ports) {
      const closing = grant.ports.close().catch(error => console.error("MCP port cleanup failed", error))
        .finally(() => this.#requests.delete(closing))
      this.#requests.add(closing)
    }
    if (grant.files) {
      const closing = grant.files.close().catch(error => console.error("MCP file cleanup failed", error))
        .finally(() => this.#requests.delete(closing))
      this.#requests.add(closing)
    }
  }

  #reply(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    response.end(JSON.stringify(value))
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== "/mcp") { this.#reply(response, 404, { error: "Unknown MCP endpoint" }); return }
    // This private bridge is called by the stdio child, never by browser scripts.
    if (request.headers.origin) { this.#reply(response, 403, { error: "Browser requests are not allowed" }); return }
    const authorization = request.headers.authorization ?? ""
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : ""
    const grant = this.#grants.get(token)
    if (!grant) { this.#reply(response, 401, { error: "Agent MCP delegation is unavailable or expired" }); return }
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk as Buffer)
      length += bytes.length
      if (length > MAX_BODY_BYTES) throw new Error("MCP request is too large")
      chunks.push(bytes)
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected MCP tool request")
    const value = body as Record<string, unknown>
    if (Object.keys(value).some(key => key !== "name" && key !== "arguments")) throw new Error("MCP request cannot supply authority")
    const tool = DESKFLEET_TOOLS.find(tool => tool.name === value.name)
      ?? (this.#options.isSaWorkerSession?.(grant.scope.sessionId) ? DESKFLEET_SA_WORKER_TOOLS.find(tool => tool.name === value.name) : undefined)
    if (!tool) throw new Error("Unknown DeskFleet tool")
    const args = value.arguments ?? {}
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Expected tool arguments")
    const cancelled = new AbortController()
    response.once("close", () => {
      if (!response.writableEnded) cancelled.abort(new Error("MCP caller disconnected"))
    })
    // Central authorization is intentionally repeated for each operation.
    await this.#options.authorize(grant.actor, grant.scope)
    if (this.#grants.get(token) !== grant) { this.#reply(response, 401, { error: "Agent MCP delegation has ended" }); return }
    const signal = AbortSignal.any([grant.lifetime.signal, cancelled.signal])
    const options = this.#options
    const result = await options.dispatch(tool.method, args as Record<string, unknown>, grant.actor, grant.scope, {
      signal,
      get ports() {
        signal.throwIfAborted()
        return grant.ports ??= options.ports?.(grant.actor, grant.scope)
      },
      get files() {
        signal.throwIfAborted()
        return grant.files ??= options.files?.(grant.actor, grant.scope)
      },
    })
    this.#reply(response, 200, { result: result ?? null })
  }

  async close(): Promise<void> {
    for (const token of this.#grants.keys()) this.#revoke(token)
    this.#endpoint = undefined
    const server = this.#server
    this.#server = undefined
    if (!server) return
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections()
    await closed
    await Promise.allSettled([...this.#requests])
  }
}
