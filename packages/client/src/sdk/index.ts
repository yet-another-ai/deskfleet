import type { PluginDefinition } from "../core/plugin-host.ts"

export type { PluginDefinition }
export {
  pluginClientEventaKey,
  pluginEventPrefix,
  type PluginApiMethods,
  type PluginClientEventa,
} from "./eventa.ts"
export {
  pluginStorageKey,
  type KeyValueStorageLike,
  type PluginStorage,
} from "./storage.ts"

export function defineClientPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "client",
    builtin: false,
    setup,
  }
}
