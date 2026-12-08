import type { PluginDefinition } from "@deskfleet/client/sdk/index"

export type { PluginDefinition }
export { centralApiSdkKey } from "./account.ts"
export {
  pluginMainEventaKey,
  type PluginMainApiHandlers,
  type PluginMainEventa,
} from "./eventa.ts"

export function defineDesktopMainPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "desktop-main",
    builtin: false,
    setup,
  }
}
