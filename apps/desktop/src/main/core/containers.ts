import {
  desktopAccountOwner,
  desktopCoreOwner,
  requirePluginOwner,
} from "@deskfleet/client/core/owner"
import {
  mountPlugin,
  startPluginContainers,
  type PluginBoundary,
  type PluginDefinition,
} from "@deskfleet/client/core/plugin-host"
import type { CentralApi } from "@deskfleet/client/central"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import {
  createContainer,
  createNoopLogger,
  dispose,
  peek,
  provide,
  start,
  stop,
  type Container,
  type Logger,
} from "injeca"
import type { AuvPermissionsController } from "../auv-permissions-controller.ts"
import type { MainIpcContext } from "../ipc.ts"
import type { KeepAwakeController } from "../keep-awake.ts"
import type { BackgroundLifecycle } from "../lifecycle.ts"
import type { LocalAgentController } from "../local-agent-controller.ts"
import type { OnboardingController } from "../onboarding-controller.ts"
import {
  builtinDesktopAccountPlugins,
  builtinDesktopCorePlugins,
} from "../plugins/index.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createScopedPluginMainEventa, pluginMainEventaKey } from "../sdk/eventa.ts"
import {
  DESKTOP_MAIN_SYSTEM_SDK_KEYS,
  desktopLifecycleSystemKey,
  httpCentralSystemKey,
  mainIpcSystemKey,
  windowIpcSystemKey,
} from "../sdk/system/index.ts"
import { applicationExitPromptChangedEvent } from "../../shared/ipc-events.ts"
import type { UpdateController } from "../update-controller.ts"
import type { WindowsDesktopServiceController } from "../windows-desktop-service-controller.ts"
import { createExitPrompt, type ExitPrompt } from "./exit-prompt.ts"
import {
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  DESKTOP_MAIN_CORE_PRIVATE_KEYS,
  desktopMediaCoreKey,
  exitPromptCoreKey,
  googleTagCoreKey,
  keepAwakeCoreKey,
  localAgentCoreKey,
  mainIpcCoreKey,
  onboardingCoreKey,
  updatesCoreKey,
  windowIpcCoreKey,
  windowsDesktopServiceCoreKey,
  type ClosableResource,
} from "./keys.ts"

export const DESKTOP_MAIN_PLUGIN_BOUNDARY: PluginBoundary = {
  corePrivateKeys: DESKTOP_MAIN_CORE_PRIVATE_KEYS,
  systemSdkKeys: DESKTOP_MAIN_SYSTEM_SDK_KEYS,
}

/**
 * Races an operation (such as `safeStorage` keyring unlock) against an `AbortSignal` so
 * stopping a container while OS keyring unlock is blocked aborts immediately and cleans up
 * any late-settling resource in the background.
 */
export function raceAbortSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void | Promise<void>,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Operation aborted"))
  }
  return new Promise<T>((resolveWork, rejectWork) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      rejectWork(signal.reason ?? new Error("Operation aborted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    work().then(
      value => {
        signal.removeEventListener("abort", onAbort)
        if (settled) {
          void Promise.resolve(onLateResolve?.(value)).catch(() => {})
          return
        }
        settled = true
        resolveWork(value)
      },
      error => {
        signal.removeEventListener("abort", onAbort)
        if (settled) return
        settled = true
        rejectWork(error)
      },
    )
  })
}

export interface DesktopCoreContainerOptions {
  readonly lifecycle: BackgroundLifecycle
  readonly mainIpc: MainIpcContext
  readonly windowIpc: MainIpcContext
  readonly createKeepAwake: () => KeepAwakeController
  readonly createGoogleTag: () => ClosableResource
  readonly createDesktopMedia: () => ClosableResource
  readonly createWindowsDesktopService: () => WindowsDesktopServiceController | undefined
  readonly prepareAuvBinary: () => Promise<string>
  readonly createAuvPermissions: (auvBinary: string) => AuvPermissionsController | undefined
  readonly createLocalAgent: (auvBinary: string) => LocalAgentController
  readonly createOnboarding: (deps: {
    localAgent: LocalAgentController
    windowsDesktopService: WindowsDesktopServiceController | undefined
    auv: AuvPermissionsController | undefined
  }) => OnboardingController
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export interface DesktopCoreContainerHandle {
  readonly container: Container
  readonly pluginContainers: readonly Container[]
  readonly keepAwake: () => KeepAwakeController
  readonly localAgent: () => LocalAgentController
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

export function createDesktopCoreContainer(
  options: DesktopCoreContainerOptions,
): DesktopCoreContainerHandle {
  const logger = options.logger ?? createNoopLogger()
  const container = createContainer({
    owner: desktopCoreOwner(),
    logger,
  })

  provide(container, mainIpcCoreKey, () => options.mainIpc)
  provide(container, windowIpcCoreKey, () => options.windowIpc)
  provide(container, desktopLifecycleSystemKey, () => options.lifecycle)
  provide(container, mainIpcSystemKey, {
    dependsOn: { ipc: mainIpcCoreKey },
    build: ({ dependsOn }) => dependsOn.ipc,
  })
  provide(container, windowIpcSystemKey, {
    dependsOn: { ipc: windowIpcCoreKey },
    build: ({ dependsOn }) => dependsOn.ipc,
  })

  provide(container, pluginMainEventaKey, {
    instances: "per-container",
    dependsOn: { mainIpc: mainIpcCoreKey },
    build({ consumer, dependsOn, effect }) {
      const owner = requirePluginOwner(consumer)
      const scoped = createScopedPluginMainEventa(dependsOn.mainIpc, owner.pluginId)
      effect(() => () => scoped.dispose())
      return scoped.channel
    },
  })

  // KeepAwake sits at the root of hosted services so injeca's reverse topological teardown
  // always releases KeepAwake after hosted services and account peers have closed.
  provide(container, keepAwakeCoreKey, ({ on }) => {
    const keepAwake = options.createKeepAwake()
    on("start", () => {
      try { keepAwake.get() }
      catch (error) { console.error(error) }
    })
    on("stop", () => {
      keepAwake.close()
    })
    return keepAwake
  })

  provide(container, googleTagCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey },
    build({ on }) {
      const googleTag = options.createGoogleTag()
      on("stop", () => googleTag.close())
      return googleTag
    },
  })

  provide(container, desktopMediaCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey },
    build({ on }) {
      const desktopMedia = options.createDesktopMedia()
      on("stop", () => desktopMedia.close())
      return desktopMedia
    },
  })

  provide(container, windowsDesktopServiceCoreKey, () => {
    const service = options.createWindowsDesktopService()
    void service?.reconcileOnStartup().catch(error => {
      console.warn("Windows desktop service maintenance update failed", error)
    })
    return service
  })

  provide(container, auvBinaryCoreKey, () => options.prepareAuvBinary())

  provide(container, auvPermissionsCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const auv = options.createAuvPermissions(dependsOn.auvBinary)
      on("stop", () => {
        auv?.close()
      })
      return auv
    },
  })

  provide(container, localAgentCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const localAgent = options.createLocalAgent(dependsOn.auvBinary)
      on("stop", () => localAgent.close())
      return localAgent
    },
  })

  provide(container, onboardingCoreKey, {
    dependsOn: {
      keepAwake: keepAwakeCoreKey,
      localAgent: localAgentCoreKey,
      windowsDesktopService: windowsDesktopServiceCoreKey,
      auv: auvPermissionsCoreKey,
    },
    build({ dependsOn, on }) {
      const onboarding = options.createOnboarding({
        localAgent: dependsOn.localAgent,
        windowsDesktopService: dependsOn.windowsDesktopService,
        auv: dependsOn.auv,
      })
      on("start", async () => {
        await dependsOn.localAgent.initialize({ start: false })
        try {
          const { step } = await onboarding.get()
          if (step !== "account" && step !== "machineControl") {
            await dependsOn.localAgent.startIfEnabled()
          }
        } catch (error) {
          console.error(error)
        }
      })
      return onboarding
    },
  })

  const plugins = options.plugins ?? builtinDesktopCorePlugins
  const pluginContainers = plugins.map(plugin =>
    mountPlugin(container, plugin, DESKTOP_MAIN_PLUGIN_BOUNDARY, { logger }),
  )

  const readUnit = <T>(key: Parameters<typeof peek>[1], label: string): T => {
    const result = peek(container, key)
    if (result.kind !== "resolved") {
      throw new Error(`DesktopCoreContainer unit '${label}' is not running (${result.kind})`)
    }
    return result.value as T
  }

  return {
    container,
    pluginContainers,
    keepAwake: () => readUnit<KeepAwakeController>(keepAwakeCoreKey, "keepAwake"),
    localAgent: () => readUnit<LocalAgentController>(localAgentCoreKey, "localAgent"),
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

export interface DesktopAccountContainerOptions {
  readonly core: DesktopCoreContainerHandle
  readonly openCentralAccount: (ctx: MainIpcContext) => Promise<HttpCentralClient>
  readonly exitPrompt?: {
    readonly showWindow: () => Promise<void>
    readonly continuePrompt: () => string
  }
  readonly createNativeDesktop: (central: HttpCentralClient) => ClosableResource
  readonly installLocalApplications: (central: CentralApi) => void
  readonly installNetworkDiagnostics: (central: HttpCentralClient) => void
  readonly createSpeech: () => ClosableResource
  readonly createFiles: (central: CentralApi) => ClosableResource
  readonly createLocalChannels: (central: HttpCentralClient) => ClosableResource
  readonly createMuxChannels: (central: CentralApi) => ClosableResource
  readonly createNotifications: (central: CentralApi) => ClosableResource
  readonly createUpdatesAndSettings: (deps: {
    central: HttpCentralClient
    keepAwake: KeepAwakeController
    localAgent: LocalAgentController
    exitPrompt: ExitPrompt
  }) => Promise<UpdateController>
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export interface DesktopAccountContainerHandle {
  readonly container: Container
  readonly pluginContainers: readonly Container[]
  readonly updates: () => UpdateController | undefined
  readonly exitPrompt: () => ExitPrompt | undefined
  start(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}

export function createDesktopAccountContainer(
  options: DesktopAccountContainerOptions,
): DesktopAccountContainerHandle {
  const logger = options.logger ?? options.core.container.logger ?? createNoopLogger()
  const container = createContainer({
    parent: options.core.container,
    owner: desktopAccountOwner(),
    logger,
  })

  provide(container, httpCentralSystemKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, mainIpc: mainIpcCoreKey },
    async build({ dependsOn, on, signal }) {
      const central = await raceAbortSignal(
        () => options.openCentralAccount(dependsOn.mainIpc),
        signal,
        late => late.dispose(),
      )
      on("stop", () => central.dispose())
      return central
    },
  })

  provide(container, centralApiSdkKey, {
    dependsOn: { central: httpCentralSystemKey },
    build: ({ dependsOn }) => dependsOn.central,
  })

  provide(container, "deskfleet:desktop-main:account:services", {
    dependsOn: { central: httpCentralSystemKey },
    build({ dependsOn, on }) {
      const { central } = dependsOn
      const nativeDesktop = options.createNativeDesktop(central)
      options.installLocalApplications(central)
      options.installNetworkDiagnostics(central)
      const speech = options.createSpeech()
      const files = options.createFiles(central)
      const localChannels = options.createLocalChannels(central)
      const muxChannels = options.createMuxChannels(central)
      const notifications = options.createNotifications(central)

      on("stop", async () => {
        notifications.close()
        const results = await Promise.allSettled([
          files.close(),
          localChannels.close(),
          muxChannels.close(),
          nativeDesktop.close(),
          speech.close(),
        ])
        const failure = results.find(result => result.status === "rejected")
        if (failure?.status === "rejected") throw failure.reason
      })

      return true
    },
  })

  provide(container, exitPromptCoreKey, {
    dependsOn: {
      central: httpCentralSystemKey,
      localAgent: localAgentCoreKey,
      mainIpc: mainIpcCoreKey,
    },
    build({ dependsOn, on }) {
      const prompt = createExitPrompt({
        registrations: () => dependsOn.localAgent.registrations,
        central: () => dependsOn.central,
        showWindow: () => options.exitPrompt?.showWindow() ?? Promise.resolve(),
        continuePrompt: () => options.exitPrompt?.continuePrompt() ?? "",
        publish: value => { void dependsOn.mainIpc.emit(applicationExitPromptChangedEvent, value) },
      })
      on("stop", () => prompt.abort())
      return prompt
    },
  })

  provide(container, updatesCoreKey, {
    dependsOn: {
      central: httpCentralSystemKey,
      keepAwake: keepAwakeCoreKey,
      localAgent: localAgentCoreKey,
      exitPrompt: exitPromptCoreKey,
    },
    async build({ dependsOn }) {
      return options.createUpdatesAndSettings(dependsOn)
    },
  })

  const plugins = options.plugins ?? builtinDesktopAccountPlugins
  const pluginContainers = plugins.map(plugin =>
    mountPlugin(container, plugin, DESKTOP_MAIN_PLUGIN_BOUNDARY, { logger }),
  )

  return {
    container,
    pluginContainers,
    updates() {
      const result = peek(container, updatesCoreKey)
      return result.kind === "resolved" ? result.value : undefined
    },
    exitPrompt() {
      const result = peek(container, exitPromptCoreKey)
      return result.kind === "resolved" ? result.value : undefined
    },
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
