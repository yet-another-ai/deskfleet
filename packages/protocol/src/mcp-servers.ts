export type McpHttpProtocol = "auto" | "streamable-http" | "sse"
export type McpDetectedHttpProtocol = "streamable-http" | "sse"
export type McpServerConnectionStatus = "connected" | "disconnected"

export interface McpServerSettings { name: string; enabled: boolean }
export type McpServerInput = McpServerSettings & (
  | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { transport: "http"; url: string; headers: Record<string, string>; protocol?: McpHttpProtocol }
)
export type McpServerConfig = McpServerSettings & { id: string; builtIn?: boolean } & (
  | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | {
    transport: "http"
    url: string
    headers: Record<string, string>
    protocol?: McpHttpProtocol
    detectedProtocol?: McpDetectedHttpProtocol
  }
)
export interface McpServerTool {
  name: string
  title?: string
  description?: string
}
export interface McpServerStatus {
  status: McpServerConnectionStatus
  tools: McpServerTool[]
  error?: string
}
export interface McpServerSnapshot { revision: string; servers: McpServerConfig[] }
export interface McpServerMethods {
  mcpServerList: { params: Record<string, never>; result: McpServerSnapshot }
  mcpServerCreate: { params: { server: McpServerInput }; result: McpServerConfig }
  mcpServerUpdate: { params: { serverId: string; changes: McpServerInput }; result: McpServerConfig }
  mcpServerRemove: { params: { serverId: string }; result: null }
  mcpServerStatus: { params: { serverId: string }; result: McpServerStatus }
}

export interface ProviderMcpServerCandidate {
  id: string
  name: string
  source: string
  scope: "user" | "project"
  projectPath?: string
  /** Exactly one of server and unsupportedReason is present. */
  server?: McpServerInput
  unsupportedReason?: string
}

export interface ProviderMcpServerDiscovery {
  supported: boolean
  candidates: ProviderMcpServerCandidate[]
  warnings: string[]
}
