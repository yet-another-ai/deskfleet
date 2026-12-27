import { provide, type ProvidedKey } from "injeca"
import type { PluginDefinition } from "../core/plugin-host.ts"
import {
  pluginClientEventaKey,
  pluginEventPrefix,
  type PluginApiMethods,
  type PluginClientEventa,
} from "./eventa.ts"

export { assertValidPluginId } from "../core/owner.ts"
export type { PluginDefinition }
export {
  pluginClientEventaKey,
  pluginEventPrefix,
  type PluginApiMethods,
  type PluginClientEventa,
}
export { appIconApiKey } from "./app-icon.ts"
export { incomingShareApiKey } from "./incoming-share.ts"
export { devicePermissionsApiKey } from "./permissions.ts"
export { portsApiKey } from "./ports.ts"
export { terminalKeyboardApiKey } from "./terminal-keyboard.ts"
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

export function provideClientEventaApi<T extends PluginApiMethods<T>>(
  pluginId: string,
  key: ProvidedKey<string, T, any>,
  methods: readonly (keyof T & string)[],
): PluginDefinition {
  return defineClientPlugin(pluginId, container => {
    provide(container, key, {
      visibility: "parent",
      dependsOn: { eventa: pluginClientEventaKey },
      build: ({ dependsOn }) => dependsOn.eventa.invokes<T>(methods) as unknown as T,
    })
  })
}

export function provideClientStaticApi<T>(
  pluginId: string,
  key: ProvidedKey<string, T, any>,
  api: T,
): PluginDefinition {
  return defineClientPlugin(pluginId, container => {
    provide(container, key, {
      visibility: "parent",
      build: () => api,
    })
  })
}
