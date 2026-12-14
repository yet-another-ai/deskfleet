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
import { applicationExitPromptChangedEvent } from "../../shared/ipc-events.ts"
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
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import type { AuvPermissionsController } from "./auv-permissions-controller.ts"
import { createExitPrompt, type ExitPrompt } from "./exit-prompt.ts"
import type { HostSettingsController } from "./host-settings-controller.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import {
  appearanceCoreKey,
  applicationCoreKey,
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  DESKTOP_MAIN_CORE_PRIVATE_KEYS,
  exitPromptCoreKey,
  filesCoreKey,
  googleTagCoreKey,
  hostSettingsCoreKey,
  keepAwakeCoreKey,
  linuxKeyringSettingsCoreKey,
  localAgentCoreKey,
  localApplicationsCoreKey,
  localChannelsCoreKey,
  mainIpcCoreKey,
  muxChannelsCoreKey,
  nativeDesktopCoreKey,
  networkDiagnosticsCoreKey,
  notificationsCoreKey,
  notificationSettingsCoreKey,
  onboardingCoreKey,
  rendererSecurityCoreKey,
  settingsCoreKey,
  speechCoreKey,
  updatesCoreKey,
  windowIpcCoreKey,
  windowsDesktopServiceCoreKey,
  type ClosableResource,
  type DesktopUpdatesUnit,
  type DisposableIpcBinding,
} from "./keys.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import type { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { NotificationSettingsController } from "./notification-settings.ts"
import type { OnboardingController } from "./onboarding-controller.ts"
import type { UpdateController } from "./update-controller.ts"
import type { UpdateSettingsController } from "./update-settings.ts"
import type { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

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
  readonly bindApplication?: (mainIpc: MainIpcContext) => () => void
  readonly bindAppearance?: (windowIpc: MainIpcContext) => DisposableIpcBinding<AppearanceSettingsController>
  readonly configureRendererSecurity?: () => void
  readonly createKeepAwake: () => KeepAwakeController
  readonly createGoogleTag: (mainIpc: MainIpcContext) => ClosableResource
  readonly createWindowsDesktopService: (
    mainIpc: MainIpcContext,
  ) => DisposableIpcBinding<WindowsDesktopServiceController> | undefined
  readonly prepareAuvBinary: () => Promise<string>
  readonly createAuvPermissions: (auvBinary: string) => AuvPermissionsController | undefined
  readonly createLocalAgent: (auvBinary: string, mainIpc: MainIpcContext) => LocalAgentController
  readonly createOnboarding: (deps: {
    mainIpc: MainIpcContext
    localAgent: LocalAgentController
    windowsDesktopService: WindowsDesktopServiceController | undefined
    auv: AuvPermissionsController | undefined
  }) => DisposableIpcBinding<OnboardingController>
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

  provide(container, applicationCoreKey, {
    dependsOn: { mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const unbind = options.bindApplication?.(dependsOn.mainIpc)
      if (unbind) on("stop", unbind)
      return true
    },
  })

  provide(container, appearanceCoreKey, {
    dependsOn: { windowIpc: windowIpcCoreKey },
    build({ dependsOn, on }) {
      const bound = options.bindAppearance?.(dependsOn.windowIpc)
      if (bound) on("stop", bound.dispose)
      return bound?.value
    },
  })

  provide(container, rendererSecurityCoreKey, () => {
    options.configureRendererSecurity?.()
    return true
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
    dependsOn: { keepAwake: keepAwakeCoreKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const googleTag = options.createGoogleTag(dependsOn.mainIpc)
      on("stop", () => googleTag.close())
      return googleTag
    },
  })

  provide(container, windowsDesktopServiceCoreKey, {
    dependsOn: { mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const bound = options.createWindowsDesktopService(dependsOn.mainIpc)
      if (bound) on("stop", bound.dispose)
      void bound?.value.reconcileOnStartup().catch(error => {
        console.warn("Windows desktop service maintenance update failed", error)
      })
      return bound?.value
    },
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
    dependsOn: { keepAwake: keepAwakeCoreKey, mainIpc: mainIpcCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const localAgent = options.createLocalAgent(dependsOn.auvBinary, dependsOn.mainIpc)
      on("stop", () => localAgent.close())
      return localAgent
    },
  })

  provide(container, onboardingCoreKey, {
    dependsOn: {
      keepAwake: keepAwakeCoreKey,
      mainIpc: mainIpcCoreKey,
      localAgent: localAgentCoreKey,
      windowsDesktopService: windowsDesktopServiceCoreKey,
      auv: auvPermissionsCoreKey,
    },
    build({ dependsOn, on }) {
      const bound = options.createOnboarding({
        mainIpc: dependsOn.mainIpc,
        localAgent: dependsOn.localAgent,
        windowsDesktopService: dependsOn.windowsDesktopService,
        auv: dependsOn.auv,
      })
      on("stop", bound.dispose)
      on("start", async () => {
        await dependsOn.localAgent.initialize({ start: false })
        try {
          const { step } = await bound.value.get()
          if (step !== "account" && step !== "machineControl") {
            await dependsOn.localAgent.startIfEnabled()
          }
        } catch (error) {
          console.error(error)
        }
      })
      return bound.value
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
  readonly createNativeDesktop: (central: HttpCentralClient, mainIpc: MainIpcContext) => ClosableResource
  readonly bindLocalApplications: (central: CentralApi, mainIpc: MainIpcContext) => () => void
  readonly bindNetworkDiagnostics: (central: HttpCentralClient, mainIpc: MainIpcContext) => () => void
  readonly createSpeech: (mainIpc: MainIpcContext) => ClosableResource
  readonly createFiles: (central: CentralApi, mainIpc: MainIpcContext) => ClosableResource
  readonly createLocalChannels: (central: HttpCentralClient, mainIpc: MainIpcContext) => ClosableResource
  readonly createMuxChannels: (central: CentralApi, mainIpc: MainIpcContext) => ClosableResource
  readonly createNotificationSettings: () => NotificationSettingsController
  readonly createNotifications: (
    central: CentralApi,
    notificationSettings: NotificationSettingsController,
  ) => ClosableResource
  readonly createUpdates: (deps: {
    central: HttpCentralClient
    keepAwake: KeepAwakeController
    localAgent: LocalAgentController
    exitPrompt: ExitPrompt
    mainIpc: MainIpcContext
  }) => Promise<DisposableIpcBinding<DesktopUpdatesUnit>>
  readonly createHostSettings: () => HostSettingsController
  readonly createLinuxKeyringSettings?: () =>
    | Pick<LinuxKeyringSettingsController, "get" | "setUseSystemKeyring">
    | undefined
  readonly bindSettings: (deps: {
    localAgent: LocalAgentController
    keepAwake: KeepAwakeController
    notificationSettings: NotificationSettingsController
    hostSettings: HostSettingsController
    updateSettings: Pick<UpdateSettingsController, "get" | "setEnabled" | "setPauseOnMetered" | "setInstallOnQuit"> | undefined
    linuxKeyring: Pick<LinuxKeyringSettingsController, "get" | "setUseSystemKeyring"> | undefined
    mainIpc: MainIpcContext
  }) => () => void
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

  provide(container, nativeDesktopCoreKey, {
    dependsOn: { central: httpCentralSystemKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const nativeDesktop = options.createNativeDesktop(dependsOn.central, dependsOn.mainIpc)
      on("stop", () => nativeDesktop.close())
      return nativeDesktop
    },
  })

  provide(container, localApplicationsCoreKey, {
    dependsOn: { central: centralApiSdkKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const unbind = options.bindLocalApplications(dependsOn.central, dependsOn.mainIpc)
      on("stop", unbind)
      return true
    },
  })

  provide(container, networkDiagnosticsCoreKey, {
    dependsOn: { central: httpCentralSystemKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const unbind = options.bindNetworkDiagnostics(dependsOn.central, dependsOn.mainIpc)
      on("stop", unbind)
      return true
    },
  })

  provide(container, speechCoreKey, {
    dependsOn: { central: httpCentralSystemKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const speech = options.createSpeech(dependsOn.mainIpc)
      on("stop", () => speech.close())
      return speech
    },
  })

  provide(container, filesCoreKey, {
    dependsOn: { central: centralApiSdkKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const files = options.createFiles(dependsOn.central, dependsOn.mainIpc)
      on("stop", () => files.close())
      return files
    },
  })

  provide(container, localChannelsCoreKey, {
    dependsOn: { central: httpCentralSystemKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const localChannels = options.createLocalChannels(dependsOn.central, dependsOn.mainIpc)
      on("stop", () => localChannels.close())
      return localChannels
    },
  })

  provide(container, muxChannelsCoreKey, {
    dependsOn: { central: centralApiSdkKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const muxChannels = options.createMuxChannels(dependsOn.central, dependsOn.mainIpc)
      on("stop", () => muxChannels.close())
      return muxChannels
    },
  })

  provide(container, notificationSettingsCoreKey, {
    dependsOn: { central: httpCentralSystemKey },
    build: () => options.createNotificationSettings(),
  })

  provide(container, notificationsCoreKey, {
    dependsOn: { central: centralApiSdkKey, notificationSettings: notificationSettingsCoreKey },
    build({ dependsOn, on }) {
      const notifications = options.createNotifications(dependsOn.central, dependsOn.notificationSettings)
      on("stop", () => notifications.close())
      return notifications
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
      mainIpc: mainIpcCoreKey,
    },
    async build({ dependsOn, on }) {
      // Unregister IPC on stop while leaving controller.close() to non-update exits
      // so UpdateController.beforeInstall() (which stops containers) can still finish installing.
      const bound = await options.createUpdates(dependsOn)
      on("stop", bound.dispose)
      try { bound.value.settings?.get() }
      catch (error) { console.error(error) }
      return bound.value
    },
  })

  provide(container, hostSettingsCoreKey, {
    dependsOn: { central: httpCentralSystemKey },
    build: () => options.createHostSettings(),
  })

  provide(container, linuxKeyringSettingsCoreKey, {
    dependsOn: { central: httpCentralSystemKey },
    build: () => options.createLinuxKeyringSettings?.(),
  })

  provide(container, settingsCoreKey, {
    dependsOn: {
      localAgent: localAgentCoreKey,
      keepAwake: keepAwakeCoreKey,
      notificationSettings: notificationSettingsCoreKey,
      hostSettings: hostSettingsCoreKey,
      updates: updatesCoreKey,
      linuxKeyring: linuxKeyringSettingsCoreKey,
      mainIpc: mainIpcCoreKey,
    },
    build({ dependsOn, on }) {
      const unbind = options.bindSettings({
        localAgent: dependsOn.localAgent,
        keepAwake: dependsOn.keepAwake,
        notificationSettings: dependsOn.notificationSettings,
        hostSettings: dependsOn.hostSettings,
        updateSettings: dependsOn.updates.settings,
        linuxKeyring: dependsOn.linuxKeyring,
        mainIpc: dependsOn.mainIpc,
      })
      on("stop", unbind)
      return true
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
      return result.kind === "resolved" ? result.value.controller : undefined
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
