import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import { createUiPluginViewHelper, type UiPluginSetup } from "./vue.ts"

export type { PluginDefinition }
export {
  assertValidPluginId,
  pluginClientEventaKey,
  pluginEventPrefix,
  pluginStorageKey,
  portsApiKey,
  type KeyValueStorageLike,
  type PluginApiMethods,
  type PluginClientEventa,
  type PluginStorage,
} from "@deskfleet/client/sdk/index"
export {
  createUiPluginViewHelper,
  pluginContainerInjectionKey,
  useOptionalPluginService,
  usePluginService,
  wrapPluginComponent,
  type UiPluginContext,
  type UiPluginSetup,
  type UiPluginViewHelper,
} from "./vue.ts"

export function defineUiPlugin(
  id: string,
  setup: UiPluginSetup,
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: false,
    setup(container) {
      setup(container, { view: createUiPluginViewHelper(container) })
    },
  }
}

export function defineSystemUiPlugin(
  id: string,
  setup: UiPluginSetup,
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: true,
    setup(container) {
      setup(container, { view: createUiPluginViewHelper(container) })
    },
  }
}
