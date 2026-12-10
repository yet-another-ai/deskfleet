import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import { mermaidUiPlugin } from "./mermaid/plugin.ts"
import { pdfUiPlugin } from "./pdf/plugin.ts"
import { portsUiPlugin } from "./ports/plugin.ts"
import { previewUiPlugin } from "./preview/plugin.ts"
import { webPreviewUiPlugin } from "./web-preview/plugin.ts"

export { mermaidUiPlugin } from "./mermaid/plugin.ts"
export { pdfUiPlugin } from "./pdf/plugin.ts"
export { portsUiPlugin } from "./ports/plugin.ts"
export { previewUiPlugin } from "./preview/plugin.ts"
export { webPreviewUiPlugin } from "./web-preview/plugin.ts"

export const builtinUiPlugins: readonly PluginDefinition[] = [
  portsUiPlugin,
  previewUiPlugin,
  webPreviewUiPlugin,
  mermaidUiPlugin,
  pdfUiPlugin,
]
