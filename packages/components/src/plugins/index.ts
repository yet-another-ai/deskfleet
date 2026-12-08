import type { PluginDefinition } from "../sdk/index.ts"
import { portsUiPlugin } from "./ports/plugin.ts"

export { portsUiPlugin } from "./ports/plugin.ts"

export const builtinUiPlugins: readonly PluginDefinition[] = [
  portsUiPlugin,
]
