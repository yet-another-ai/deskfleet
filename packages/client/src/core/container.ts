import type { EventContext } from "@moeru/eventa"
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
import type { DeskfleetDesktopApi } from "../desktop-api.ts"
import { builtinClientPlugins } from "../plugins/index.ts"
import { createScopedPluginClientEventa, pluginClientEventaKey } from "../sdk/eventa.ts"
import {
  createMemoryStorage,
  createScopedPluginStorage,
  pluginStorageKey,
  type KeyValueStorageLike,
} from "../sdk/storage.ts"
import { CLIENT_SYSTEM_SDK_KEYS, clientHostEnvironmentSystemKey } from "../sdk/system/index.ts"
import {
  CLIENT_CORE_PRIVATE_KEYS,
  clientRawAdapterCoreKey,
  clientRawEventaContextCoreKey,
  clientRawStorageBackendCoreKey,
} from "./keys.ts"
import { clientHostOwner, requirePluginOwner } from "./owner.ts"
import {
  mountPlugin,
  startPluginContainers,
  type PluginBoundary,
  type PluginDefinition,
} from "./plugin-host.ts"

export const CLIENT_PLUGIN_BOUNDARY: PluginBoundary = {
  corePrivateKeys: CLIENT_CORE_PRIVATE_KEYS,
  systemSdkKeys: CLIENT_SYSTEM_SDK_KEYS,
}

export interface CreateClientContainerOptions {
  readonly api: DeskfleetDesktopApi
  readonly eventaContext?: EventContext<any, any>
  readonly storage?: KeyValueStorageLike
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export interface ClientContainerHandle {
  readonly container: Container
  readonly pluginContainers: readonly Container[]
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

function defaultStorage(): KeyValueStorageLike {
  if (typeof globalThis.localStorage !== "undefined") {
    return globalThis.localStorage
  }
  return createMemoryStorage()
}

export function createClientContainer(options: CreateClientContainerOptions): ClientContainerHandle {
  const logger = options.logger ?? createNoopLogger()
  const container = createContainer({
    owner: clientHostOwner(options.api.platform),
    logger,
  })

  provide(container, clientRawAdapterCoreKey, () => options.api)
  provide(container, clientRawStorageBackendCoreKey, () => options.storage ?? defaultStorage())

  if (options.eventaContext) {
    const eventaContext = options.eventaContext
    provide(container, clientRawEventaContextCoreKey, () => eventaContext)
    provide(container, pluginClientEventaKey, {
      instances: "per-container",
      dependsOn: { rawCtx: clientRawEventaContextCoreKey },
      build({ consumer, dependsOn, effect }) {
        const owner = requirePluginOwner(consumer)
        const scoped = createScopedPluginClientEventa(dependsOn.rawCtx, owner.pluginId)
        effect(() => () => scoped.dispose())
        return scoped.channel
      },
    })
  }

  provide(container, pluginStorageKey, {
    instances: "per-container",
    dependsOn: { backend: clientRawStorageBackendCoreKey },
    build({ consumer, dependsOn }) {
      const owner = requirePluginOwner(consumer)
      return createScopedPluginStorage(dependsOn.backend, owner.pluginId)
    },
  })

  provide(container, clientHostEnvironmentSystemKey, {
    dependsOn: { adapter: clientRawAdapterCoreKey },
    build({ dependsOn }) {
      return {
        platform: dependsOn.adapter.platform,
        mobile: Boolean(dependsOn.adapter.mobile),
        central: dependsOn.adapter.central,
      }
    },
  })

  const plugins = options.plugins ?? builtinClientPlugins
  const pluginContainers = plugins.map(plugin =>
    mountPlugin(container, plugin, CLIENT_PLUGIN_BOUNDARY, { logger }),
  )

  return {
    container,
    pluginContainers,
    async start() {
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
