import type { ApplicationExitPrompt } from "@deskfleet/client/application"
import { desktopAccountOwner, desktopCoreOwner, requirePluginOwner } from "@deskfleet/client/core/owner"
import { mountPlugin, startPluginContainers, type PluginBoundary, type PluginDefinition } from "@deskfleet/client/core/plugin-host"
import { TaskNotificationMonitor } from "@deskfleet/client/task-notification-monitor"
import type { UpdateState } from "@deskfleet/client/updates"
import { setKeepAwake as nativeSetKeepAwake } from "@deskfleet/native"
import type { ShutdownParams } from "@deskfleet/protocol/control"
import { app, nativeTheme, powerSaveBlocker, type BrowserWindow, type PowerSaveBlocker } from "electron"
import {
  createContainer, createNoopLogger, dispose, peek, provide, resolve, start, stop,
  type KeyReference, type Logger, type ProvidedKey,
} from "injeca"
import { join } from "node:path"
import type { NotificationSessionTarget } from "../../shared/ipc-events.ts"
import { builtinDesktopAccountPlugins, builtinDesktopCorePlugins } from "../plugins/index.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createScopedPluginMainEventa, pluginMainEventaKey } from "../sdk/eventa.ts"
import { desktopThemeSdkKey } from "../sdk/themes.ts"
import { DESKTOP_MAIN_SYSTEM_SDK_KEYS, desktopLifecycleSystemKey, httpCentralSystemKey, mainIpcSystemKey } from "../sdk/system/index.ts"
import { provideAppearance } from "./appearance.ts"
import { provideApplication } from "./application.ts"
import { provideLocalApplications } from "./applications.ts"
import { AuvPermissionsController } from "./auv-permissions-controller.ts"
import { prepareAuv } from "./auv.ts"
import { provideCentralAccount } from "./central-account.ts"
import { desktopDaemonDirectory } from "./daemon-directory.ts"
import { createExitPrompt } from "./exit-prompt.ts"
import { provideFiles } from "./files.ts"
import { provideGoogleTag } from "./google-tag.ts"
import { t } from "./i18n.ts"
import { provideIncomingShare } from "./incoming-share.ts"
import { attachRemoteControlMiniRenderer, attachTransferMiniRenderer, getRemoteControlMiniIpc, getTransferMiniIpc, type MainIpcContext } from "./ipc.ts"
import { KeepAwakeController, type KeepAwakeNativeBridge } from "./keep-awake.ts"
import {
  auvBinaryCoreKey, auvPermissionsCoreKey, DESKTOP_MAIN_CORE_PRIVATE_KEYS, desktopPreferencesCoreKey, exitPromptCoreKey,
  attachRemoteControlMiniRendererCoreKey, attachTransferMiniRendererCoreKey, keepAwakeCoreKey, localAgentCoreKey,
  mainIpcCoreKey, privacyScreenCoreKey, remoteControlMiniIpcCoreKey, transferMiniIpcCoreKey, updatesCoreKey,
} from "./keys.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { LocalAgentController, type LocalAgentRuntime } from "./local-agent-controller.ts"
import { createLocalAgentRuntime } from "./local-agent-runtime.ts"
import { provideLocalChannels } from "./local-channels.ts"
import { provideMuxChannels } from "./mux-channels.ts"
import { provideNativeDesktop } from "./native-desktop.ts"
import {
  showFallbackExitMessageBox, spawnNativeExitPrompt,
  type ExitPromptDialogHandle, type ExitPromptOutcome,
} from "./native-exit-prompt.ts"
import { resolveNativeUiExecutable } from "./native-ui-executable.ts"
import { provideNetworkDiagnostics } from "./network-diagnostics.ts"
import { DesktopNotifications } from "./notifications.ts"
import { DesktopPreferencesStore } from "./preferences-store.ts"
import { createElectronPrivacyScreenHost, PrivacyScreenController, type PrivacyScreenHost } from "./privacy-screen.ts"
import { provideOnboarding } from "./onboarding.ts"
import { provideRemoteControl } from "./remote-control.ts"
import { provideRendererSecurity } from "./renderer-protocol.ts"
import { createDesktopThemeSdk } from "./seasonal-icon.ts"
import { provideSettings, publishLocalAgentState } from "./settings.ts"
import { provideSpeech } from "./speech.ts"
import { provideUpdates } from "./updates.ts"
import { provideWindowsDesktopService } from "./windows-desktop-service.ts"

function pickKeys<U extends Record<string, ProvidedKey<string, any, any>>>(units: U, names: readonly (keyof U)[]): Partial<U> {
  const picked: Partial<U> = {}
  for (const name of names) picked[name] = units[name]
  return picked
}

export interface DesktopCoreContainerOptions {
  readonly lifecycle: BackgroundLifecycle
  readonly mainIpc: MainIpcContext
  readonly transferMiniIpc?: () => MainIpcContext
  readonly attachTransferMiniRenderer?: (window: BrowserWindow) => void
  readonly remoteControlMiniIpc?: () => MainIpcContext
  readonly attachRemoteControlMiniRenderer?: (window: BrowserWindow) => void
  readonly userData: string
  readonly preferences?: DesktopPreferencesStore
  readonly daemonDirectory?: string
  readonly workspaceDirectory?: string
  readonly platform?: NodeJS.Platform
  readonly application?: { requestRestart?: () => void | Promise<void> }
  readonly onAppearanceReady?: () => void
  readonly configureRendererSecurity?: boolean
  readonly powerSaveBlocker?: Pick<PowerSaveBlocker, "start" | "stop">
  readonly keepAwakeNative?: KeepAwakeNativeBridge | null
  readonly privacyScreenHost?: PrivacyScreenHost
  readonly auvPath?: string | Promise<string>
  readonly localAgentRuntime?: LocalAgentRuntime
  readonly onExternalShutdown?: (params: ShutdownParams) => void
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export function createDesktopCoreContainer(options: DesktopCoreContainerOptions) {
  const logger = options.logger ?? createNoopLogger()
  const container = createContainer({ owner: desktopCoreOwner(), logger })
  const platform = options.platform ?? process.platform
  const daemonDirectory = options.daemonDirectory ?? (options.userData ? join(options.userData, "daemon") : desktopDaemonDirectory())
  const workspaceDirectory = options.workspaceDirectory ?? daemonDirectory

  const mainIpc = provide(container, mainIpcCoreKey, () => options.mainIpc)
  provide(container, transferMiniIpcCoreKey, () => options.transferMiniIpc ?? (() => getTransferMiniIpc()))
  provide(container, attachTransferMiniRendererCoreKey, () => options.attachTransferMiniRenderer ?? attachTransferMiniRenderer)
  provide(container, remoteControlMiniIpcCoreKey, () => options.remoteControlMiniIpc ?? (() => getRemoteControlMiniIpc()))
  provide(container, attachRemoteControlMiniRendererCoreKey, () => options.attachRemoteControlMiniRenderer ?? attachRemoteControlMiniRenderer)
  const lifecycle = provide(container, desktopLifecycleSystemKey, () => options.lifecycle)
  provide(container, mainIpcSystemKey, { dependsOn: { ipc: mainIpcCoreKey }, build: ({ dependsOn }) => dependsOn.ipc })
  provide(container, pluginMainEventaKey, {
    instances: "per-container",
    dependsOn: { mainIpc: mainIpcCoreKey },
    build({ consumer, dependsOn, effect }) {
      const scoped = createScopedPluginMainEventa(dependsOn.mainIpc, requirePluginOwner(consumer).pluginId)
      effect(() => () => scoped.dispose())
      return scoped.channel
    },
  })

  provide(container, desktopThemeSdkKey, () => createDesktopThemeSdk())

  const preferences = provide(container, desktopPreferencesCoreKey, () => {
    const store = options.preferences ?? new DesktopPreferencesStore(options.userData)
    try { store.migrateLegacy() } catch (error) { console.warn("Could not migrate legacy desktop preferences", error) }
    return store
  })

  const application = provideApplication(container, options.application)
  const appearance = provideAppearance(container, options.onAppearanceReady)
  const rendererSecurity = options.configureRendererSecurity ? provideRendererSecurity(container) : undefined

  const keepAwake = provide(container, keepAwakeCoreKey, {
    dependsOn: { preferences: desktopPreferencesCoreKey },
    build({ dependsOn, on }) {
      const native = options.keepAwakeNative === undefined
        ? { setKeepAwake: nativeSetKeepAwake }
        : options.keepAwakeNative ?? undefined
      const ctrl = new KeepAwakeController(dependsOn.preferences, options.powerSaveBlocker ?? powerSaveBlocker, native)
      on("start", async () => { try { await ctrl.get() } catch (error) { console.error(error) } })
      on("stop", () => ctrl.close())
      return ctrl
    },
  })

  const privacyScreen = provide(container, privacyScreenCoreKey, {
    dependsOn: { preferences: desktopPreferencesCoreKey },
    build({ dependsOn, on }) {
      const ctrl = new PrivacyScreenController(
        dependsOn.preferences,
        options.privacyScreenHost ?? createElectronPrivacyScreenHost(platform),
        platform,
      )
      on("start", () => { try { ctrl.get() } catch (error) { console.error(error) } })
      on("stop", () => ctrl.close())
      return ctrl
    },
  })

  const googleTag = provideGoogleTag(container)
  const windowsDesktopService = provideWindowsDesktopService(container, platform)
  const auvBinary = provide(container, auvBinaryCoreKey, () => options.auvPath !== undefined
    ? Promise.resolve(options.auvPath)
    : prepareAuv({ isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath }))
  const auvPermissions = provide(container, auvPermissionsCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const auv = platform === "linux" ? new AuvPermissionsController(dependsOn.auvBinary) : undefined
      on("stop", () => auv?.close())
      return auv
    },
  })
  const localAgent = provide(container, localAgentCoreKey, {
    dependsOn: { preferences: desktopPreferencesCoreKey, keepAwake: keepAwakeCoreKey, mainIpc: mainIpcCoreKey, auvBinary: auvBinaryCoreKey, privacyScreen: privacyScreenCoreKey },
    build({ dependsOn, on }) {
      const ctrl = new LocalAgentController(
        dependsOn.preferences,
        options.localAgentRuntime ?? createLocalAgentRuntime({
          directory: daemonDirectory,
          workspaceDirectory,
          auvPath: dependsOn.auvBinary,
          onExternalShutdown: options.onExternalShutdown ?? (() => options.lifecycle.quit()),
        }),
        state => publishLocalAgentState(state, dependsOn.mainIpc),
        active => dependsOn.privacyScreen.setRemoteDesktopActive(active > 0),
      )
      dependsOn.privacyScreen.setRemoteDesktopStopper(() => ctrl.disconnectDesktop())
      on("stop", () => ctrl.close())
      return ctrl
    },
  })
  const onboarding = provideOnboarding(container, { platform })

  const units = {
    mainIpc, lifecycle, preferences, application, appearance,
    keepAwake, privacyScreen, googleTag,
    windowsDesktopServiceController: windowsDesktopService.controller, windowsDesktopService: windowsDesktopService.ipc,
    auvBinary, auvPermissions, localAgent,
    onboardingController: onboarding.controller, onboarding: onboarding.ipc,
  }
  const { lifecycle: _systemLifecycle, ...privateCoreUnits } = units
  const corePrivateKeys: readonly KeyReference[] = [
    ...DESKTOP_MAIN_CORE_PRIVATE_KEYS,
    ...Object.values(privateCoreUnits),
    ...(rendererSecurity ? [rendererSecurity] : []),
  ]
  const boundary: PluginBoundary = { corePrivateKeys, systemSdkKeys: DESKTOP_MAIN_SYSTEM_SDK_KEYS }
  const pluginContainers = (options.plugins ?? builtinDesktopCorePlugins).map(plugin =>
    mountPlugin(container, plugin, boundary, { logger }))

  const readUnit = <T>(key: Parameters<typeof peek>[1], label: string): T => {
    const r = peek(container, key)
    if (r.kind !== "resolved") throw new Error(`DesktopCoreContainer unit '${label}' is not running (${r.kind})`)
    return r.value as T
  }

  return {
    container,
    units,
    corePrivateKeys,
    pluginContainers,
    keepAwake: () => readUnit<KeepAwakeController>(keepAwakeCoreKey, "keepAwake"),
    localAgent: () => readUnit<LocalAgentController>(localAgentCoreKey, "localAgent"),
    resolve: <K extends keyof typeof units>(...names: K[]) => resolve(container, pickKeys(units, names) as Pick<typeof units, K>),
    async start() { await start(container); await startPluginContainers(container, pluginContainers) },
    stop: () => stop(container),
    dispose: () => dispose(container),
  }
}

export type DesktopCoreContainerHandle = ReturnType<typeof createDesktopCoreContainer>

export interface DesktopAccountContainerOptions {
  readonly core: DesktopCoreContainerHandle
  readonly userData: string
  readonly daemonDirectory?: string
  readonly workspaceDirectory?: string
  readonly platform?: NodeJS.Platform
  readonly closeServices?: () => Promise<void>
  readonly onUpdateState?: (state: UpdateState) => void
  readonly onNotificationSession?: (target: NotificationSessionTarget) => void
  readonly onIncomingShare?: () => void
  readonly linuxKeyring?: { appliedUseSystemKeyring: boolean; overriddenExternally: boolean }
  readonly exitPrompt?: {
    onOpenSession?: (target: NotificationSessionTarget) => void
    continuePrompt?: () => string
    openDialog?: (prompt: ApplicationExitPrompt) => ExitPromptDialogHandle
    fallbackDialog?: (prompt: ApplicationExitPrompt) => Promise<ExitPromptOutcome>
  }
  readonly plugins?: readonly PluginDefinition[]
  readonly logger?: Logger
}

export function createDesktopAccountContainer(options: DesktopAccountContainerOptions) {
  const logger = options.logger ?? options.core.container.logger ?? createNoopLogger()
  const container = createContainer({ parent: options.core.container, owner: desktopAccountOwner(), logger })
  const platform = options.platform ?? process.platform
  const daemonDirectory = options.daemonDirectory ?? join(options.userData, "daemon")
  const workspaceDirectory = options.workspaceDirectory ?? daemonDirectory

  const centralAccount = provideCentralAccount(container)
  const nativeDesktop = provideNativeDesktop(container)
  const applications = provideLocalApplications(container)
  const networkDiagnostics = provideNetworkDiagnostics(container)
  const speech = provideSpeech(container)
  const files = provideFiles(container)
  const incomingShare = provideIncomingShare(container, { onChange: options.onIncomingShare })
  const remoteControl = provideRemoteControl(container)
  const localChannels = provideLocalChannels(container)
  const muxChannels = provideMuxChannels(container)

  const notifications = provide(container, "deskfleet:desktop-main:core:notifications", {
    dependsOn: { central: centralApiSdkKey, preferences: desktopPreferencesCoreKey },
    build({ dependsOn, on }) {
      const notifier = new DesktopNotifications({ get: () => dependsOn.preferences.get("notifications") }, event => options.onNotificationSession?.(event))
      const monitor = new TaskNotificationMonitor(dependsOn.central, n => notifier.notify(n), console.error)
      if (platform === "win32") app.setAppUserModelId("io.github.yet-another-ai.deskfleet")
      void monitor.start().catch(console.error)
      on("stop", () => { monitor.close(); notifier.close() })
    },
  })

  const exitPrompt = provide(container, exitPromptCoreKey, {
    dependsOn: { central: httpCentralSystemKey, localAgent: localAgentCoreKey },
    build({ dependsOn, on }) {
      const prompt = createExitPrompt({
        registrations: () => dependsOn.localAgent.registrations,
        central: () => dependsOn.central,
        continuePrompt: () => options.exitPrompt?.continuePrompt ? options.exitPrompt.continuePrompt() : t("exitPrompt.continuePrompt"),
        openDialog: options.exitPrompt?.openDialog ?? (value => spawnNativeExitPrompt(resolveNativeUiExecutable(), value, nativeTheme.shouldUseDarkColors ? "dark" : "light")),
        fallbackDialog: options.exitPrompt?.fallbackDialog ?? showFallbackExitMessageBox,
        onOpenSession: options.exitPrompt?.onOpenSession,
      })
      on("stop", () => prompt.abort())
      return prompt
    },
  })

  const updates = provideUpdates(container, { beforeInstall: options.closeServices, onStateChange: options.onUpdateState })
  const settings = provideSettings(container, { daemonDirectory, workspaceDirectory, platform, linuxKeyring: options.linuxKeyring })

  const units = {
    central: centralAccount.central, centralApi: centralAccount.api,
    nativeDesktop, applications, networkDiagnostics, speech, files, incomingShare, remoteControl, localChannels, muxChannels,
    notifications, exitPrompt,
    updates: updates.updates, updatesIpc: updates.ipc,
    hostSettings: settings.hostSettings, linuxKeyring: settings.linuxKeyring, settings: settings.ipc,
  }
  const { central: _systemCentral, centralApi: _publicApi, ...privateAccountUnits } = units
  const boundary: PluginBoundary = {
    corePrivateKeys: [...options.core.corePrivateKeys, ...Object.values(privateAccountUnits)],
    systemSdkKeys: DESKTOP_MAIN_SYSTEM_SDK_KEYS,
  }
  const pluginContainers = (options.plugins ?? builtinDesktopAccountPlugins).map(plugin =>
    mountPlugin(container, plugin, boundary, { logger }))

  return {
    container,
    units,
    pluginContainers,
    updates: () => { const r = peek(container, updatesCoreKey); return r.kind === "resolved" ? r.value.controller : undefined },
    exitPrompt: () => { const r = peek(container, exitPromptCoreKey); return r.kind === "resolved" ? r.value : undefined },
    resolve: <K extends keyof typeof units>(...names: K[]) => resolve(container, pickKeys(units, names) as Pick<typeof units, K>),
    async start() { await start(container); await startPluginContainers(container, pluginContainers) },
    stop: () => stop(container),
    dispose: () => dispose(container),
  }
}
