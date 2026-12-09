import type { PortsApi } from "../../ports.ts"
import {
  portsApiKey,
  provideClientEventaApi,
  provideClientStaticApi,
  type PluginDefinition,
} from "../../sdk/index.ts"

export const portsEventaClientPlugin: PluginDefinition = provideClientEventaApi("ports", portsApiKey, ["start", "list", "stop"])

export function createStaticPortsClientPlugin(api: PortsApi): PluginDefinition {
  return provideClientStaticApi("ports", portsApiKey, api)
}
