import type { PluginDefinition } from "../sdk/index.ts"
import { portsEventaClientPlugin } from "./ports/plugin.ts"

export { createStaticPortsClientPlugin, portsEventaClientPlugin } from "./ports/plugin.ts"

export const builtinClientPlugins: readonly PluginDefinition[] = [
  portsEventaClientPlugin,
]
