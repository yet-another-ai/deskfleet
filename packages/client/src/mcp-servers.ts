import type { CentralApi } from "./central.ts"
import type { McpServerInput } from "@deskfleet/protocol/mcp-servers"

export type {
  McpDetectedHttpProtocol, McpHttpProtocol, McpServerConfig, McpServerConnectionStatus, McpServerInput,
  McpServerSnapshot, McpServerStatus, McpServerTool,
} from "@deskfleet/protocol/mcp-servers"

/** Private machine settings are read through authenticated management, never the catalog. */
export function mcpServersClient(central: Pick<CentralApi, "rpc">, teamId: string, machineId: string) {
  return {
    list: () => central.rpc(teamId, machineId, "mcpServerList", {}),
    create: (server: McpServerInput) => central.rpc(teamId, machineId, "mcpServerCreate", { server }),
    update: (serverId: string, changes: McpServerInput) => central.rpc(teamId, machineId, "mcpServerUpdate", { serverId, changes }),
    remove: (serverId: string) => central.rpc(teamId, machineId, "mcpServerRemove", { serverId }),
    status: (serverId: string) => central.rpc(teamId, machineId, "mcpServerStatus", { serverId }),
  }
}
