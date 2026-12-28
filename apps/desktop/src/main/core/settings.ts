import { join } from "node:path"
import { BrowserWindow, dialog, Notification } from "electron"
import { checkNotificationAccess, requestNotificationAccess } from "@deskfleet/native"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import { validateNotificationSettings } from "@deskfleet/client/settings"
import { getHostSettingValue, HOST_SETTING_BY_KEY, isHostSettingKey, validateHostSettingsPatch } from "@deskfleet/protocol/host-settings"
import { optional, provide, type Container } from "injeca"
import { settingsChangedEvent, settingsEvents } from "../../shared/ipc-events.ts"
import { t } from "./i18n.ts"
import { handleApi, senderOf, type MainIpcContext } from "./ipc.ts"
import { HostSettingsController } from "./host-settings-controller.ts"
import { desktopPreferencesCoreKey, keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, privacyScreenCoreKey, updatesCoreKey } from "./keys.ts"
import { getLaunchAtStartup, setLaunchAtStartup } from "./launch-at-startup.ts"
import { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"

const requireBool = (value: unknown, message: string): boolean => {
  if (typeof value !== "boolean") throw new Error(message)
  return value
}

export function publishLocalAgentState(state: LocalAgentState, ctx: MainIpcContext): void {
  void ctx.emit(settingsChangedEvent, state)
}

export function provideSettings(
  container: Container,
  options: {
    daemonDirectory?: string
    workspaceDirectory?: string
    platform?: NodeJS.Platform
    linuxKeyring?: { appliedUseSystemKeyring: boolean; overriddenExternally: boolean }
  } = {},
) {
  const hostSettings = provide(container, "deskfleet:desktop-main:core:host-settings", () => {
    const dir = options.daemonDirectory ?? ""
    const ws = options.workspaceDirectory ?? dir
    return new HostSettingsController(dir, ws === dir ? dir : join(ws, "worktrees"))
  })
  const linuxKeyring = provide(container, "deskfleet:desktop-main:core:linux-keyring", {
    dependsOn: { preferences: optional(desktopPreferencesCoreKey) },
    build: ({ dependsOn }) => (options.platform ?? process.platform) === "linux" && options.linuxKeyring && dependsOn.preferences
      ? new LinuxKeyringSettingsController(dependsOn.preferences.value, options.linuxKeyring.appliedUseSystemKeyring, options.linuxKeyring.overriddenExternally)
      : undefined,
  })
  const ipc = provide(container, "deskfleet:desktop-main:core:settings", {
    dependsOn: {
      controller: localAgentCoreKey, keepAwake: keepAwakeCoreKey, privacyScreen: privacyScreenCoreKey,
      preferences: desktopPreferencesCoreKey,
      hostSettings, linuxKeyring, updates: optional(updatesCoreKey), ctx: mainIpcCoreKey,
    },
    build({ dependsOn: { controller, keepAwake, privacyScreen, preferences, hostSettings: host, linuxKeyring: keyring, updates, ctx }, on, effect }) {
      let updateSettings = updates?.value.settings
      on("dependency-change", ({ dependsOn: next, decide }) => {
        updateSettings = next.updates?.value.settings
        return decide.handled()
      })
      const needUpdates = () => { if (!updateSettings) throw new Error("Automatic update settings are unavailable"); return updateSettings }
      const needKeyring = () => { if (!keyring) throw new Error("Linux keyring settings are unavailable"); return keyring }

      effect(() => handleApi(ctx, settingsEvents, {
        get: () => controller.state,
        setLocalAgentEnabled: v => controller.setEnabled(requireBool(v, "Local Agent setting must be a boolean")),
        getHostSettings: () => host.get(),
        patchHostSettings: v => host.patch(validateHostSettingsPatch(v)),
        chooseHostSettingDirectory: async key => {
          if (typeof key !== "string" || !isHostSettingKey(key)) throw new Error(`Unknown host setting key: ${String(key)}`)
          const definition = HOST_SETTING_BY_KEY[key]
          if (definition.kind !== "directory") throw new Error(`Host setting ${key} does not accept a directory selection`)
          const window = BrowserWindow.fromWebContents(senderOf())
          if (!window) throw new Error("Settings window is unavailable")
          const snapshot = await host.get()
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
        getPrivacyScreen: () => privacyScreen.get(),
        setPrivacyScreen: v => privacyScreen.setEnabled(requireBool(v, "Privacy screen setting must be a boolean")),
        getLinuxKeyring: () => needKeyring().get(),
        setLinuxKeyring: v => needKeyring().setUseSystemKeyring(requireBool(v, "Linux keyring setting must be a boolean")),
        getAutoDownloadUpdates: () => needUpdates().get(),
        setAutoDownloadUpdates: v => needUpdates().setEnabled(requireBool(v, "Automatic update setting must be a boolean")),
        setPauseUpdatesOnMetered: v => needUpdates().setPauseOnMetered(requireBool(v, "Metered network update setting must be a boolean")),
        setInstallUpdatesOnQuit: v => needUpdates().setInstallOnQuit(requireBool(v, "Install updates on quit setting must be a boolean")),
        getNotifications: () => preferences.get("notifications"),
        setNotifications: v => preferences.set("notifications", validateNotificationSettings(v)),
        getNotificationPermission: async () => Notification.isSupported() ? (await checkNotificationAccess()) ?? "granted" : "unsupported",
        requestNotificationPermission: async () => Notification.isSupported() ? (await requestNotificationAccess()) ?? "granted" : "unsupported",
      }))
    },
  })
  return { hostSettings, linuxKeyring, ipc }
}
