import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import { androidPreviewUiPlugin } from "./android-preview/plugin.ts"
import { christmasUiPlugin } from "./christmas/plugin.ts"
import { mermaidUiPlugin } from "./mermaid/plugin.ts"
import { pdfUiPlugin } from "./pdf/plugin.ts"
import { portsUiPlugin } from "./ports/plugin.ts"
import { previewUiPlugin } from "./preview/plugin.ts"
import { webPreviewUiPlugin } from "./web-preview/plugin.ts"

export { androidPreviewUiPlugin } from "./android-preview/plugin.ts"
export { christmasUiPlugin } from "./christmas/plugin.ts"
export { mermaidUiPlugin } from "./mermaid/plugin.ts"
export { pdfUiPlugin } from "./pdf/plugin.ts"
export { portsUiPlugin } from "./ports/plugin.ts"
export { previewUiPlugin } from "./preview/plugin.ts"
export { webPreviewUiPlugin } from "./web-preview/plugin.ts"

export const builtinUiPlugins: readonly PluginDefinition[] = [
  christmasUiPlugin,
  portsUiPlugin,
  previewUiPlugin,
  webPreviewUiPlugin,
  androidPreviewUiPlugin,
  mermaidUiPlugin,
  pdfUiPlugin,
]
