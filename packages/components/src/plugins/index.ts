import type { PluginDefinition } from "../sdk/index.ts"
import { portsUiPlugin } from "./ports/plugin.ts"
import { webPreviewUiPlugin } from "./web-preview/plugin.ts"

export const builtinUiPlugins: readonly PluginDefinition[] = [
  portsUiPlugin,
  webPreviewUiPlugin,
]
