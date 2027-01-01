import type { AgentMethod, AgentMethods } from "./agent.ts"
import type { MachineMethods } from "./control.ts"
import { MANAGEMENT_METHODS } from "./generated/central-control.ts"
import type { McpServerMethods } from "./mcp-servers.ts"
import type { AgentProviderTemplateId } from "./provider.ts"
import type { ScheduleMethods } from "./schedule.ts"
import type { SuperMethods } from "./super-agent.ts"

type Operations = MachineMethods & ScheduleMethods & McpServerMethods & AgentMethods & Pick<SuperMethods, "_deskfleet/super-agent/summary"> & {
  providerUpgrade: { params: { template: AgentProviderTemplateId }; result: null }
}

/** Only the server's management allowlist may cross the registration RPC endpoint. */
export type ManagementMethod = typeof MANAGEMENT_METHODS[number]
export type ManagementMethods = Pick<Operations, ManagementMethod>
export type AgentManagementMethod = Exclude<Extract<ManagementMethod, AgentMethod>, `_deskfleet/super-agent/${string}`>
const agentManagementMethods: ReadonlySet<string> = new Set(
  MANAGEMENT_METHODS.filter((method): method is AgentManagementMethod =>
    method.startsWith("_deskfleet/") && !method.startsWith("_deskfleet/super-agent/"),
  ),
)

export function isAgentManagementMethod(method: string): method is AgentManagementMethod {
  return agentManagementMethods.has(method)
}
