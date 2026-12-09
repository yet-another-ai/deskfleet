import { CLIENT_CORE_PRIVATE_KEYS } from "@deskfleet/client/core/keys"
import { uiShellOwner } from "@deskfleet/client/core/owner"
import {
  mountPlugin,
  startPluginContainers,
  type PluginBoundary,
  type PluginDefinition,
} from "@deskfleet/client/core/plugin-host"
import { getClientContainer } from "@deskfleet/client/platform"
import { CLIENT_SYSTEM_SDK_KEYS } from "@deskfleet/client/sdk/system/index"
import {
  createContainer,
  createNoopLogger,
  dispose,
  provide,
  start,
  stop,
  type Container,
  type Logger,
} from "injeca"
import {
  hasInjectionContext,
  inject,
  shallowRef,
  type App,
  type InjectionKey,
} from "vue"
import {
  remoteControlToolsSystemKey,
  sessionSurfaceSystemKey,
  UI_SYSTEM_SDK_KEYS,
  type RemoteControlToolRegistration,
  type SessionSurfaceExtensionRegistration,
} from "../sdk/system/index.ts"
import { UI_CORE_PRIVATE_KEYS, uiShellStateCoreKey, type UiShellRegistryState } from "./keys.ts"

export const UI_PLUGIN_BOUNDARY: PluginBoundary = {
  corePrivateKeys: [...CLIENT_CORE_PRIVATE_KEYS, ...UI_CORE_PRIVATE_KEYS],
  systemSdkKeys: [...CLIENT_SYSTEM_SDK_KEYS, ...UI_SYSTEM_SDK_KEYS],
}

export interface CreateUiShellOptions {
  readonly parent?: Container
  readonly mode?: "main" | "preview" | "auth"
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export interface UiShellHandle {
  readonly container: Container
  /** Populated during `start()` once builtin or explicit plugins are mounted. */
  readonly pluginContainers: readonly Container[]
  readonly state: UiShellRegistryState
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

export const uiShellInjectionKey: InjectionKey<UiShellHandle> = Symbol("deskfleet.uiShell")

let defaultUiShell: UiShellHandle | undefined
let ownedFallbackUiShell: UiShellHandle | undefined

function createRegistryState(): UiShellRegistryState {
  return {
    remoteControlTools: shallowRef<readonly RemoteControlToolRegistration[]>([]),
    sessionSurfaceExtensions: shallowRef<readonly SessionSurfaceExtensionRegistration[]>([]),
  }
}

export function createUiShellContainer(options: CreateUiShellOptions = {}): UiShellHandle {
  const logger = options.logger ?? createNoopLogger()
  const parent = options.parent ?? getClientContainer()
  const container = createContainer({
    parent,
    owner: uiShellOwner(options.mode ?? "main"),
    logger,
  })
  const state = createRegistryState()

  provide(container, uiShellStateCoreKey, () => state)

  provide(container, remoteControlToolsSystemKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }) {
      return {
        registerTool(tool) {
          dependsOn.state.remoteControlTools.value = [
            ...dependsOn.state.remoteControlTools.value.filter(entry => entry.id !== tool.id),
            tool,
          ]
          return () => {
            dependsOn.state.remoteControlTools.value = dependsOn.state.remoteControlTools.value.filter(
              entry => entry !== tool,
            )
          }
        },
      }
    },
  })

  provide(container, sessionSurfaceSystemKey, {
    dependsOn: { state: uiShellStateCoreKey },
    build({ dependsOn }) {
      return {
        registerExtension(extension) {
          dependsOn.state.sessionSurfaceExtensions.value = [
            ...dependsOn.state.sessionSurfaceExtensions.value.filter(entry => entry.id !== extension.id),
            extension,
          ]
          return () => {
            dependsOn.state.sessionSurfaceExtensions.value =
              dependsOn.state.sessionSurfaceExtensions.value.filter(entry => entry !== extension)
          }
        },
      }
    },
  })

  // Defer the builtin plugin module graph (ports UI → recoverable async → spring)
  // until `start()` so renderer test setup can import this container without
  // evaluating real Vue ahead of vapor directive mocks.
  const pluginContainers: Container[] = []
  let pluginsMounted = false

  return {
    container,
    pluginContainers,
    state,
    async start() {
      if (!pluginsMounted) {
        const plugins = options.plugins ?? (await import("../plugins/index.ts")).builtinUiPlugins
        for (const plugin of plugins) {
          pluginContainers.push(mountPlugin(container, plugin, UI_PLUGIN_BOUNDARY, { logger }))
        }
        pluginsMounted = true
      }
      await start(container)
      await startPluginContainers(container, pluginContainers)
    },
    async stop() {
      await stop(container)
    },
    async dispose() {
      await dispose(container)
    },
  }
}

export function provideUiShell(app: App, handle: UiShellHandle): void {
  app.provide(uiShellInjectionKey, handle)
}

export function configureDefaultUiShell(handle: UiShellHandle | undefined): void {
  if (ownedFallbackUiShell && ownedFallbackUiShell !== handle) {
    void ownedFallbackUiShell.dispose()
    ownedFallbackUiShell = undefined
  }
  defaultUiShell = handle
}

export function useUiShell(): UiShellHandle {
  if (hasInjectionContext()) {
    const injected = inject(uiShellInjectionKey, undefined)
    if (injected) return injected
  }
  if (defaultUiShell) return defaultUiShell
  const fallback = createUiShellContainer()
  ownedFallbackUiShell = fallback
  defaultUiShell = fallback
  void fallback.start()
  return fallback
}
