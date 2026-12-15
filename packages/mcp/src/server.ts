import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { apiRequest } from "@deskfleet/client/api-request"
import { DESKFLEET_SA_WORKER_TOOLS, DESKFLEET_TOOLS } from "./tools.ts"

export type ToolInvoker = (name: string, args: Record<string, unknown>) => Promise<unknown>

const DESKFLEET_MCP_INSTRUCTIONS =
  "When referencing a DeskFleet Session in Markdown replies, link it using `[Title](deskfleet://sessions/<sessionId>)` for a Session on this machine or `[Title](deskfleet://machines/<machineId>/sessions/<sessionId>)` for a Session on another machine."

export function createMcpServer(invoke: ToolInvoker, options: { enableSaReport?: boolean } = {}): Server {
  const available = options.enableSaReport ? [...DESKFLEET_TOOLS, ...DESKFLEET_SA_WORKER_TOOLS] : DESKFLEET_TOOLS
  const server = new Server(
    { name: "deskfleet", title: "DeskFleet", version: "0.34.0" },
    { capabilities: { tools: {} }, instructions: DESKFLEET_MCP_INSTRUCTIONS },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: available.map(({ method: _method, ...tool }) => tool),
  }))
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (!available.some(tool => tool.name === request.params.name)) throw new Error("Unknown DeskFleet tool")
      const value = await invoke(request.params.name, request.params.arguments ?? {})
      if (request.params.name === "deskfleet_remote_mcp_call") return CallToolResultSchema.parse(value)
      return { content: [{ type: "text", text: JSON.stringify(value ?? null) }] }
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }
    }
  })
  return server
}

/** Only the host-selected loopback endpoint receives the delegated credential. */
export function gatewayInvoker(endpoint: string, token: string, request: typeof fetch = fetch): ToolInvoker {
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/mcp" || url.username || url.password || url.search || url.hash) {
    throw new Error("DESKFLEET_MCP_ENDPOINT must be the daemon's loopback MCP endpoint")
  }
  if (!token) throw new Error("DESKFLEET_MCP_TOKEN is required")
  return async (name, args) => {
    const transfer = ["deskfleet_remote_file_upload", "deskfleet_remote_file_download", "deskfleet_remote_file_copy"].includes(name)
    const timeoutMs = transfer ? 15 * 60_000 : name === "deskfleet_remote_port_forward" ? 130_000 : 60_000
    const result = await apiRequest<{ result?: unknown }>(url.toString(), {
      method: "POST", redirect: "error", timeoutMs, totalTimeoutMs: timeoutMs, idempotent: false,
      headers: { Authorization: `Bearer ${token}` },
      json: { name, arguments: args }, fetch: request, errorPrefix: "DeskFleet request failed",
    })
    return result.result
  }
}

/** Usable from any ACP implementation or another stdio MCP host. */
export async function runMcpStdio(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const invoke = gatewayInvoker(env.DESKFLEET_MCP_ENDPOINT ?? "", env.DESKFLEET_MCP_TOKEN ?? "")
  await createMcpServer(invoke, { enableSaReport: env.DESKFLEET_SA_REPORT === "1" }).connect(new StdioServerTransport())
}
