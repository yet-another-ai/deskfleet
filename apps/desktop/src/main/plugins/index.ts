import type { PluginDefinition } from "../sdk/index.ts"
import { portsDesktopMainPlugin } from "./ports/plugin.ts"

/** Built-in plugins started during Stage 1 (`DesktopCoreContainer`, before `safeStorage`). */
export const builtinDesktopCorePlugins: readonly PluginDefinition[] = []

/** Built-in plugins started during Stage 2 (`DesktopAccountContainer`, after `CentralAccount`). */
export const builtinDesktopAccountPlugins: readonly PluginDefinition[] = [
  portsDesktopMainPlugin,
]
