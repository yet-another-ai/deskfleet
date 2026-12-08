import type { PluginDefinition } from "@deskfleet/client/sdk/index"

export type { PluginDefinition }
export {
  pluginClientEventaKey,
  pluginEventPrefix,
  pluginStorageKey,
  type KeyValueStorageLike,
  type PluginApiMethods,
  type PluginClientEventa,
  type PluginStorage,
} from "@deskfleet/client/sdk/index"

export function defineUiPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: false,
    setup,
  }
}
