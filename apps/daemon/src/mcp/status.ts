import { listMcpTools } from "@deskfleet/mcp/client"
import { formatErrorMessage } from "@deskfleet/protocol/error-message"
import type { McpServerStatus } from "@deskfleet/protocol/mcp-servers"
import { validateMcpServerId } from "./server-input.ts"
import type { McpServers } from "./servers.ts"

const DEFAULT_STATUS_TIMEOUT_MS = 15_000

export interface McpServerStatusSource {
  inspect(serverId: string): Promise<McpServerStatus>
}

/** Connects a fresh client with the machine's saved settings to report reachability and tools. */
export class McpServerInspector implements McpServerStatusSource {
  readonly #servers: McpServers
  readonly #directory: string
  readonly #list: typeof listMcpTools
  readonly #timeoutMs: number
  readonly #closing = new AbortController()

  constructor(
    servers: McpServers,
    directory: string,
    options: { list?: typeof listMcpTools; timeoutMs?: number } = {},
  ) {
    this.#servers = servers
    this.#directory = directory
    this.#list = options.list ?? listMcpTools
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS
  }

  close(): void {
    this.#closing.abort(new Error("MCP server status checks are stopping"))
  }

  async inspect(serverId: string): Promise<McpServerStatus> {
    validateMcpServerId(serverId)
    this.#closing.signal.throwIfAborted()
    const snapshot = this.#servers.snapshot()
    const config = snapshot.servers.find(server => server.id === serverId)
    if (!config) throw new Error("MCP server was not found")
    this.#servers.invalidateAvailabilityCache(serverId)
    if (!config.enabled) return { status: "disconnected", tools: [] }
    const target = config.transport === "http" ? { url: config.url, headers: { ...config.headers } } : undefined
    const signal = AbortSignal.any([this.#closing.signal, AbortSignal.timeout(this.#timeoutMs)])
    const unchanged = () => {
      this.#closing.signal.throwIfAborted()
      if (this.#servers.snapshot().revision !== snapshot.revision) {
        throw new Error("MCP server settings changed; refresh to check again")
      }
    }
    try {
      const tools = await this.#list(
        this.#servers.connection(config, this.#directory),
        signal,
        async () => { unchanged() },
        target ? protocol => this.#servers.recordDetectedProtocol(config.id, target, protocol) : undefined,
      )
      unchanged()
      return { status: "connected", tools }
    } catch (error) {
      if (this.#closing.signal.aborted) throw error
      return { status: "disconnected", tools: [], error: formatErrorMessage(error) }
    } finally {
      this.#servers.invalidateAvailabilityCache(serverId)
    }
  }
}
