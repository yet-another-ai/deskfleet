import { BrowserWindow, dialog, Notification } from "electron"
import { checkNotificationAccess, requestNotificationAccess } from "@deskfleet/native"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import { getHostSettingValue, HOST_SETTING_BY_KEY, isHostSettingKey, validateHostSettingsPatch } from "@deskfleet/protocol/host-settings"
import { invoke, peek, type Container } from "injeca"
import { settingsChangedEvent, settingsEvents } from "../../shared/ipc-events.ts"
import { t } from "./i18n.ts"
import { handleApi, senderOf, type MainIpcContext } from "./ipc.ts"
import type { HostSettingsController } from "./host-settings-controller.ts"
import { keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, notificationSettingsCoreKey, updatesCoreKey } from "./keys.ts"
import { getLaunchAtStartup, setLaunchAtStartup } from "./launch-at-startup.ts"
import type { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import { validateNotificationSettings } from "./notification-settings.ts"
import type { UpdateSettingsController } from "./update-settings.ts"

const requireBool = (value: unknown, message: string): boolean => {
  if (typeof value !== "boolean") throw new Error(message)
  return value
}

export function publishLocalAgentState(state: LocalAgentState, ctx: MainIpcContext): void {
  void ctx.emit(settingsChangedEvent, state)
}

export interface InvokeSettingsOptions {
  readonly hostSettings: HostSettingsController
  readonly updateSettings?: Pick<UpdateSettingsController, "get" | "setEnabled" | "setPauseOnMetered" | "setInstallOnQuit">
  readonly linuxKeyring?: Pick<LinuxKeyringSettingsController, "get" | "setUseSystemKeyring">
}

export function invokeSettings(container: Container, options: InvokeSettingsOptions): void {
  invoke(container, {
    dependsOn: { controller: localAgentCoreKey, keepAwake: keepAwakeCoreKey, notifications: notificationSettingsCoreKey, ctx: mainIpcCoreKey },
    callback({ controller, keepAwake, notifications, ctx }, { effect }) {
      const needUpdates = () => {
        const resolved = options.updateSettings ?? (() => { const u = peek(container, updatesCoreKey); return u.kind === "resolved" ? u.value.settings : undefined })()
        if (!resolved) throw new Error("Automatic update settings are unavailable")
        return resolved
      }
      const needKeyring = () => { if (!options.linuxKeyring) throw new Error("Linux keyring settings are unavailable"); return options.linuxKeyring }

      effect(() => handleApi(ctx, settingsEvents, {
        get: () => controller.state,
        setLocalAgentEnabled: v => controller.setEnabled(requireBool(v, "Local Agent setting must be a boolean")),
        getHostSettings: () => options.hostSettings.get(),
        patchHostSettings: v => options.hostSettings.patch(validateHostSettingsPatch(v)),
        chooseHostSettingDirectory: async key => {
          if (typeof key !== "string" || !isHostSettingKey(key)) throw new Error(`Unknown host setting key: ${String(key)}`)
          const definition = HOST_SETTING_BY_KEY[key]
          if (definition.kind !== "directory") throw new Error(`Host setting ${key} does not accept a directory selection`)
          const window = BrowserWindow.fromWebContents(senderOf())
          if (!window) throw new Error("Settings window is unavailable")
          const snapshot = await options.hostSettings.get()
          const current = getHostSettingValue(snapshot.values, key) as string | null
          const defaultPath = current ?? (key === "worktrees.root" ? snapshot.context.defaultWorktreeRoot : undefined)
          const result = await dialog.showOpenDialog(window, {
            title: t(key === "worktrees.root" ? "settings.worktreeRoot" : `settings.${key}`),
            ...(defaultPath ? { defaultPath } : {}),
            properties: ["openDirectory", "createDirectory"],
          })
          return result.canceled ? null : result.filePaths[0] ?? null
        },
        getLaunchAtStartup: () => getLaunchAtStartup(),
        setLaunchAtStartup: v => setLaunchAtStartup(requireBool(v, "Launch at startup setting must be a boolean")),
        getKeepAwake: () => keepAwake.get(),
        setKeepAwake: v => keepAwake.setEnabled(requireBool(v, "Keep Awake setting must be a boolean")),
        getLinuxKeyring: () => needKeyring().get(),
        setLinuxKeyring: v => needKeyring().setUseSystemKeyring(requireBool(v, "Linux keyring setting must be a boolean")),
        getAutoDownloadUpdates: () => needUpdates().get(),
        setAutoDownloadUpdates: v => needUpdates().setEnabled(requireBool(v, "Automatic update setting must be a boolean")),
        setPauseUpdatesOnMetered: v => needUpdates().setPauseOnMetered(requireBool(v, "Metered network update setting must be a boolean")),
        setInstallUpdatesOnQuit: v => needUpdates().setInstallOnQuit(requireBool(v, "Install updates on quit setting must be a boolean")),
        getNotifications: () => notifications.get(),
        setNotifications: v => notifications.set(validateNotificationSettings(v)),
        getNotificationPermission: async () => Notification.isSupported() ? (await checkNotificationAccess()) ?? "granted" : "unsupported",
        requestNotificationPermission: async () => Notification.isSupported() ? (await requestNotificationAccess()) ?? "granted" : "unsupported",
      }))
    },
  })
}
