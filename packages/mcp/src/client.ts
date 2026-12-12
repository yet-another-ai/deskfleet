import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

export type McpHttpProtocol = "auto" | "streamable-http" | "sse"
export type McpDetectedHttpProtocol = "streamable-http" | "sse"

export type McpHttpConnection = {
  transport: "http"
  url: string
  headers: Record<string, string>
  protocol?: McpHttpProtocol
  detectedProtocol?: McpDetectedHttpProtocol
}

export type McpConnection =
  | { transport: "stdio"; command: string; args: string[]; env: Record<string, string>; cwd: string }
  | McpHttpConnection
export type McpInvocation = { kind: "list"; cursor?: string } | { kind: "call"; name: string; arguments: Record<string, unknown> }

type AnyTransport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function makeNetworkFetch(signal: AbortSignal, boundDeleteToSignal = false): typeof fetch {
  return (input, init) => fetch(input, {
    ...init,
    // Session deletion must still reach the server after the call or transport was aborted,
    // while probes cap deletion inside their own probe budget.
    signal: init?.method === "DELETE"
      ? (boundDeleteToSignal ? AbortSignal.any([signal, AbortSignal.timeout(1_000)]) : AbortSignal.timeout(5_000))
      : AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
  })
}

async function closeClient(client: Client, transport: AnyTransport): Promise<void> {
  try {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) await transport.terminateSession()
  } catch (error) {
    // Cleanup failure must not replace the tool outcome and invite a duplicate execution.
    console.error("Remote MCP session cleanup failed:", error)
  } finally {
    await client.close()
  }
}

function shouldFallbackToSse(error: unknown): boolean {
  if (!(error instanceof StreamableHTTPError) || error.code === undefined) return false
  if (error.code === 401 || error.code === 403 || error.code === 429) return false
  return (error.code >= 400 && error.code < 500) || error.code === 501 || error.code === -1
}

function shouldFallbackFromSse(error: unknown): boolean {
  if (!(error instanceof SseError)) return false
  if (error.code === 401 || error.code === 403 || error.code === 429) return false
  if (error.code !== undefined && ((error.code >= 400 && error.code < 500) || error.code === 501 || error.code === 200)) return true
  const message = error.message.toLowerCase()
  return message.includes("content-type") || message.includes("content type")
}

function createHttpTransport(
  protocol: McpDetectedHttpProtocol,
  url: URL,
  headers: Record<string, string>,
  networkFetch: typeof fetch,
): StreamableHTTPClientTransport | SSEClientTransport {
  return protocol === "streamable-http"
    ? new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: networkFetch })
    : new SSEClientTransport(url, { requestInit: { headers }, fetch: networkFetch })
}

async function connectHttp(
  connection: McpHttpConnection,
  signal: AbortSignal,
  timeout: number,
  boundDeleteToSignal = false,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport | SSEClientTransport; protocol: McpDetectedHttpProtocol }> {
  const mode = connection.protocol ?? "auto"
  const attempts: McpDetectedHttpProtocol[] = mode === "auto"
    ? (connection.detectedProtocol === "sse" ? ["sse", "streamable-http"] : ["streamable-http", "sse"])
    : [mode]
  const url = new URL(connection.url)
  const networkFetch = makeNetworkFetch(signal, boundDeleteToSignal)

  const connectOnce = async (protocol: McpDetectedHttpProtocol) => {
    const client = new Client({ name: "deskfleet-remote", version: "0.32.0" })
    const transport = createHttpTransport(protocol, url, connection.headers, networkFetch)
    try {
      await client.connect(transport, { signal, timeout })
      return { client, transport, protocol }
    } catch (error) {
      await closeClient(client, transport).catch(() => {})
      throw error
    }
  }

  const first = attempts[0]!
  try {
    return await connectOnce(first)
  } catch (firstError) {
    const second = attempts[1]
    if (!second || signal.aborted) throw firstError
    const canFallback = first === "streamable-http" ? shouldFallbackToSse(firstError) : shouldFallbackFromSse(firstError)
    if (!canFallback) throw firstError
    try {
      return await connectOnce(second)
    } catch (secondError) {
      if (signal.aborted) throw secondError
      const streamableError = first === "streamable-http" ? firstError : secondError
      const sseError = first === "sse" ? firstError : secondError
      throw new Error(
        `Failed to connect using Streamable HTTP (${errorMessage(streamableError)}) or SSE (${errorMessage(sseError)})`,
        { cause: secondError },
      )
    }
  }
}

/** Probes an HTTP MCP endpoint using Streamable HTTP first and falling back to legacy SSE per the MCP specification. */
export async function probeMcpHttpProtocol(
  target: { url: string; headers: Record<string, string> },
  signal: AbortSignal,
  timeout = 10_000,
): Promise<McpDetectedHttpProtocol> {
  signal.throwIfAborted()
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  const connected = await connectHttp(
    { transport: "http", url: target.url, headers: target.headers, protocol: "auto" },
    probeSignal,
    timeout,
    true,
  )
  await closeClient(connected.client, connected.transport)
  return connected.protocol
}

/** A fresh connection belongs to one request and never inherits the invoking Agent's credentials. */
export async function invokeMcp(
  connection: McpConnection,
  request: McpInvocation,
  signal: AbortSignal,
  authorize: () => Promise<void>,
  onDetectedProtocol?: (protocol: McpDetectedHttpProtocol) => void | Promise<void>,
): Promise<unknown> {
  await authorize()
  signal.throwIfAborted()
  const options = { signal, timeout: 45_000 }
  let client: Client
  let transport: AnyTransport
  if (connection.transport === "stdio") {
    client = new Client({ name: "deskfleet-remote", version: "0.32.0" })
    transport = new StdioClientTransport({ ...connection, stderr: "ignore" })
    try {
      await client.connect(transport, options)
    } catch (error) {
      await closeClient(client, transport).catch(() => {})
      throw error
    }
  } else {
    const connected = await connectHttp(connection, signal, options.timeout)
    client = connected.client
    transport = connected.transport
    if ((connection.protocol ?? "auto") === "auto" && connected.protocol !== connection.detectedProtocol) {
      void Promise.resolve(onDetectedProtocol?.(connected.protocol)).catch(() => {})
    }
  }
  try {
    // Settings can change while an MCP server is starting or authenticating.
    await authorize()
    signal.throwIfAborted()
    return request.kind === "list"
      ? await client.listTools(request.cursor === undefined ? {} : { cursor: request.cursor }, options)
      : await client.callTool({ name: request.name, arguments: request.arguments }, undefined, options)
  } finally {
    await closeClient(client, transport)
  }
}
