import type { McpDetectedHttpProtocol, McpHttpProtocol, McpServerConfig, McpServerInput } from "@deskfleet/client/mcp-servers"

type McpTransportLike = Pick<Extract<McpServerInput, { transport: "stdio" }>, "transport">
  | (Pick<Extract<McpServerInput, { transport: "http" }>, "transport" | "protocol"> & { detectedProtocol?: McpDetectedHttpProtocol })

export function formatMcpHttpProtocol(protocol: McpHttpProtocol | McpDetectedHttpProtocol, t: (key: string) => string): string {
  if (protocol === "streamable-http") return "Streamable HTTP"
  if (protocol === "sse") return "SSE"
  return t("mcpServers.protocolAuto")
}

export function formatMcpTransport(server: McpServerConfig | McpServerInput | McpTransportLike, t: (key: string) => string): string {
  if (server.transport === "stdio") return "stdio"
  if (server.protocol === "streamable-http") return "Streamable HTTP"
  if (server.protocol === "sse") return "SSE"
  if ("detectedProtocol" in server && server.detectedProtocol) return `HTTP · ${formatMcpHttpProtocol(server.detectedProtocol, t)}`
  return t("mcpServers.transportHttpAuto")
}
