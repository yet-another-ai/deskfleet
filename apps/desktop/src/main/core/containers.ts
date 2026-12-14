import { desktopAccountOwner, desktopCoreOwner, requirePluginOwner } from "@deskfleet/client/core/owner"
import { mountPlugin, startPluginContainers, type PluginBoundary, type PluginDefinition } from "@deskfleet/client/core/plugin-host"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { TaskNotificationMonitor } from "@deskfleet/client/task-notification-monitor"
import type { UpdateState } from "@deskfleet/client/updates"
import { app, powerSaveBlocker, type PowerSaveBlocker } from "electron"
import { createContainer, createNoopLogger, dispose, invoke, peek, provide, start, stop, type Container, type Logger } from "injeca"
import { join } from "node:path"
import { applicationExitPromptChangedEvent, type NotificationSessionTarget } from "../../shared/ipc-events.ts"
import { builtinDesktopAccountPlugins, builtinDesktopCorePlugins } from "../plugins/index.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createScopedPluginMainEventa, pluginMainEventaKey } from "../sdk/eventa.ts"
import { DESKTOP_MAIN_SYSTEM_SDK_KEYS, desktopLifecycleSystemKey, httpCentralSystemKey, mainIpcSystemKey, windowIpcSystemKey } from "../sdk/system/index.ts"
import { AppearanceSettingsController } from "./appearance-settings.ts"
import { invokeAppearance } from "./appearance.ts"
import { invokeApplication, type ApplicationExitHost } from "./application.ts"
import { invokeLocalApplications } from "./applications.ts"
import { AuvPermissionsController } from "./auv-permissions-controller.ts"
import { prepareAuv } from "./auv.ts"
import { provideCentralAccount } from "./central-account.ts"
import { desktopDaemonDirectory } from "./daemon-directory.ts"
import { createExitPrompt, type ExitPrompt } from "./exit-prompt.ts"
import { invokeFiles } from "./files.ts"
import { invokeGoogleTag } from "./google-tag.ts"
import { HostSettingsController } from "./host-settings-controller.ts"
import { t } from "./i18n.ts"
import type { MainIpcContext } from "./ipc.ts"
import { KeepAwakeController } from "./keep-awake.ts"
import {
  auvBinaryCoreKey, auvPermissionsCoreKey, DESKTOP_MAIN_CORE_PRIVATE_KEYS, exitPromptCoreKey,
  keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, notificationSettingsCoreKey, updatesCoreKey, windowIpcCoreKey,
} from "./keys.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import { LocalAgentController, type LocalAgentRuntime } from "./local-agent-controller.ts"
import { createLocalAgentRuntime } from "./local-agent-runtime.ts"
import { invokeLocalChannels } from "./local-channels.ts"
import { invokeMuxChannels } from "./mux-channels.ts"
import { invokeNativeDesktop } from "./native-desktop.ts"
import { invokeNetworkDiagnostics } from "./network-diagnostics.ts"
import { NotificationSettingsController } from "./notification-settings.ts"
import { DesktopNotifications } from "./notifications.ts"
import { invokeOnboarding } from "./onboarding.ts"
import { invokeRendererSecurity } from "./renderer-protocol.ts"
import { invokeSettings, publishLocalAgentState } from "./settings.ts"
import { invokeSpeech } from "./speech.ts"
import type { UpdateController } from "./update-controller.ts"
import { provideUpdates } from "./updates.ts"
import { provideWindowsDesktopService } from "./windows-desktop-service.ts"

export const DESKTOP_MAIN_PLUGIN_BOUNDARY: PluginBoundary = {
  corePrivateKeys: DESKTOP_MAIN_CORE_PRIVATE_KEYS,
  systemSdkKeys: DESKTOP_MAIN_SYSTEM_SDK_KEYS,
}

export interface DesktopCoreContainerOptions {
  readonly lifecycle: BackgroundLifecycle
  readonly mainIpc: MainIpcContext
  readonly windowIpc: MainIpcContext
  readonly userData: string
  readonly daemonDirectory?: string
  readonly workspaceDirectory?: string
  readonly platform?: NodeJS.Platform
  readonly application?: { requestRestart?: () => void | Promise<void>; exit?: ApplicationExitHost }
  readonly onAppearanceReady?: () => void
  readonly configureRendererSecurity?: boolean
  readonly powerSaveBlocker?: Pick<PowerSaveBlocker, "start" | "stop">
  readonly auvPath?: string | Promise<string>
  readonly localAgentRuntime?: LocalAgentRuntime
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

export function createDesktopCoreContainer(options: DesktopCoreContainerOptions): DesktopCoreContainerHandle {
  const logger = options.logger ?? createNoopLogger()
  const container = createContainer({ owner: desktopCoreOwner(), logger })
  const platform = options.platform ?? process.platform
  const daemonDirectory = options.daemonDirectory ?? (options.userData ? join(options.userData, "daemon") : desktopDaemonDirectory())
  const workspaceDirectory = options.workspaceDirectory ?? daemonDirectory

  provide(container, mainIpcCoreKey, () => options.mainIpc)
  provide(container, windowIpcCoreKey, () => options.windowIpc)
  provide(container, desktopLifecycleSystemKey, () => options.lifecycle)
  provide(container, mainIpcSystemKey, { dependsOn: { ipc: mainIpcCoreKey }, build: ({ dependsOn }) => dependsOn.ipc })
  provide(container, windowIpcSystemKey, { dependsOn: { ipc: windowIpcCoreKey }, build: ({ dependsOn }) => dependsOn.ipc })
  provide(container, pluginMainEventaKey, {
    instances: "per-container",
    dependsOn: { mainIpc: mainIpcCoreKey },
    build({ consumer, dependsOn, effect }) {
      const scoped = createScopedPluginMainEventa(dependsOn.mainIpc, requirePluginOwner(consumer).pluginId)
      effect(() => () => scoped.dispose())
      return scoped.channel
    },
  })

  invokeApplication(container, options.application)
  invokeAppearance(container, new AppearanceSettingsController(join(options.userData, "appearance.json")), options.onAppearanceReady)
  if (options.configureRendererSecurity) invokeRendererSecurity(container)

  provide(container, keepAwakeCoreKey, ({ on }) => {
    const keepAwake = new KeepAwakeController(join(options.userData, "keep-awake.json"), options.powerSaveBlocker ?? powerSaveBlocker)
    on("start", () => { try { keepAwake.get() } catch (error) { console.error(error) } })
    on("stop", () => keepAwake.close())
    return keepAwake
  })

  invokeGoogleTag(container)
  provideWindowsDesktopService(container, { platform })
  provide(container, auvBinaryCoreKey, () => options.auvPath !== undefined
    ? Promise.resolve(options.auvPath)
    : prepareAuv({ isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath }))
  provide(container, auvPermissionsCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const auv = platform === "linux" ? new AuvPermissionsController(dependsOn.auvBinary) : undefined
      on("stop", () => auv?.close())
      return auv
    },
  })
  provide(container, localAgentCoreKey, {
    dependsOn: { keepAwake: keepAwakeCoreKey, mainIpc: mainIpcCoreKey, auvBinary: auvBinaryCoreKey },
    build({ dependsOn, on }) {
      const localAgent = new LocalAgentController(
        join(options.userData, "settings.json"),
        options.localAgentRuntime ?? createLocalAgentRuntime({ directory: daemonDirectory, workspaceDirectory, auvPath: dependsOn.auvBinary }),
        state => publishLocalAgentState(state, dependsOn.mainIpc),
      )
      on("stop", () => localAgent.close())
      return localAgent
    },
  })
  invokeOnboarding(container, { userData: options.userData, platform })

  const pluginContainers = (options.plugins ?? builtinDesktopCorePlugins).map(plugin =>
    mountPlugin(container, plugin, DESKTOP_MAIN_PLUGIN_BOUNDARY, { logger }))
  const readUnit = <T>(key: Parameters<typeof peek>[1], label: string): T => {
    const r = peek(container, key)
    if (r.kind !== "resolved") throw new Error(`DesktopCoreContainer unit '${label}' is not running (${r.kind})`)
    return r.value as T
  }

  return {
    container,
    pluginContainers,
    keepAwake: () => readUnit<KeepAwakeController>(keepAwakeCoreKey, "keepAwake"),
    localAgent: () => readUnit<LocalAgentController>(localAgentCoreKey, "localAgent"),
    async start() { await start(container); await startPluginContainers(container, pluginContainers) },
    stop: () => stop(container),
    dispose: () => dispose(container),
  }
}

export interface DesktopAccountContainerOptions {
  readonly core: DesktopCoreContainerHandle
  readonly userData: string
  readonly daemonDirectory?: string
  readonly workspaceDirectory?: string
  readonly platform?: NodeJS.Platform
  readonly closeServices?: () => Promise<void>
  readonly onUpdateState?: (state: UpdateState) => void
  readonly onNotificationSession?: (target: NotificationSessionTarget) => void
  readonly linuxKeyring?: { path: string; appliedUseSystemKeyring: boolean; overriddenExternally: boolean }
  readonly exitPrompt?: { showWindow: () => Promise<void>; continuePrompt?: () => string }
  readonly openCentralAccount?: (ctx: MainIpcContext) => Promise<HttpCentralClient>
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

export function createDesktopAccountContainer(options: DesktopAccountContainerOptions): DesktopAccountContainerHandle {
  const logger = options.logger ?? options.core.container.logger ?? createNoopLogger()
  const container = createContainer({ parent: options.core.container, owner: desktopAccountOwner(), logger })
  const platform = options.platform ?? process.platform
  const daemonDirectory = options.daemonDirectory ?? join(options.userData, "daemon")
  const workspaceDirectory = options.workspaceDirectory ?? daemonDirectory

  provideCentralAccount(container, { open: options.openCentralAccount })
  invokeNativeDesktop(container)
  invokeLocalApplications(container)
  invokeNetworkDiagnostics(container)
  invokeSpeech(container)
  invokeFiles(container)
  invokeLocalChannels(container)
  invokeMuxChannels(container)

  provide(container, notificationSettingsCoreKey, () => new NotificationSettingsController(join(options.userData, "notifications.json")))
  invoke(container, {
    dependsOn: { central: centralApiSdkKey, notificationSettings: notificationSettingsCoreKey },
    callback({ central, notificationSettings }, { on }) {
      const notifications = new DesktopNotifications(notificationSettings, event => options.onNotificationSession?.(event))
      const monitor = new TaskNotificationMonitor(central, n => notifications.notify(n), console.error)
      if (platform === "win32") app.setAppUserModelId("io.github.yet-another-ai.deskfleet")
      void monitor.start().catch(console.error)
      on("stop", () => { monitor.close(); notifications.close() })
    },
  })

  provide(container, exitPromptCoreKey, {
    dependsOn: { central: httpCentralSystemKey, localAgent: localAgentCoreKey, mainIpc: mainIpcCoreKey },
    build({ dependsOn, on }) {
      const prompt = createExitPrompt({
        registrations: () => dependsOn.localAgent.registrations,
        central: () => dependsOn.central,
        showWindow: () => options.exitPrompt?.showWindow() ?? Promise.resolve(),
        continuePrompt: () => options.exitPrompt?.continuePrompt ? options.exitPrompt.continuePrompt() : t("exitPrompt.continuePrompt"),
        publish: value => { void dependsOn.mainIpc.emit(applicationExitPromptChangedEvent, value) },
      })
      on("stop", () => prompt.abort())
      return prompt
    },
  })

  provideUpdates(container, { userData: options.userData, beforeInstall: options.closeServices, onStateChange: options.onUpdateState })
  invokeSettings(container, {
    hostSettings: new HostSettingsController(daemonDirectory, workspaceDirectory === daemonDirectory ? daemonDirectory : join(workspaceDirectory, "worktrees")),
    linuxKeyring: platform === "linux" && options.linuxKeyring
      ? new LinuxKeyringSettingsController(options.linuxKeyring.path, options.linuxKeyring.appliedUseSystemKeyring, options.linuxKeyring.overriddenExternally)
      : undefined,
  })

  const pluginContainers = (options.plugins ?? builtinDesktopAccountPlugins).map(plugin =>
    mountPlugin(container, plugin, DESKTOP_MAIN_PLUGIN_BOUNDARY, { logger }))

  return {
    container,
    pluginContainers,
    updates: () => { const r = peek(container, updatesCoreKey); return r.kind === "resolved" ? r.value.controller : undefined },
    exitPrompt: () => { const r = peek(container, exitPromptCoreKey); return r.kind === "resolved" ? r.value : undefined },
    async start() { await start(container); await startPluginContainers(container, pluginContainers) },
    stop: () => stop(container),
    dispose: () => dispose(container),
  }
}
