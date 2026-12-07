import { BrowserWindow, dialog, Notification } from "electron"
import { checkNotificationAccess, requestNotificationAccess } from "@deskfleet/native"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import { remoteAgentSettings } from "@deskfleet/protocol/remote-agent-settings"
import { validateWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { settingsChangedEvent, settingsEvents } from "../shared/ipc-events.ts"
import { t } from "./i18n.ts"
import { getMainIpc, handleApi, senderOf, type MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import { getLaunchAtStartup, setLaunchAtStartup } from "./launch-at-startup.ts"
import type { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import { validateNotificationSettings, type NotificationSettingsController } from "./notification-settings.ts"
import type { RemoteAgentSettingsController } from "./remote-agent-settings.ts"
import type { UpdateSettingsController } from "./update-settings.ts"
import type { WorktreeRootSettingsController } from "./worktree-root-settings.ts"

const requireBool = (value: unknown, message: string): boolean => {
  if (typeof value !== "boolean") throw new Error(message)
  return value
}

export function publishLocalAgentState(state: LocalAgentState, ctx: MainIpcContext = getMainIpc()): void {
  void ctx.emit(settingsChangedEvent, state)
}

export function installSettings(
  controller: LocalAgentController,
  keepAwake: KeepAwakeController,
  notifications: NotificationSettingsController,
  worktrees: WorktreeRootSettingsController,
  updates?: Pick<UpdateSettingsController, "get" | "setEnabled" | "setPauseOnMetered" | "setInstallOnQuit">,
  remoteAgents?: RemoteAgentSettingsController,
  linuxKeyring?: Pick<LinuxKeyringSettingsController, "get" | "setUseSystemKeyring">,
  ctx: MainIpcContext = getMainIpc(),
): () => void {
  const needUpdates = () => { if (!updates) throw new Error("Automatic update settings are unavailable"); return updates }
  const needRemote = () => { if (!remoteAgents) throw new Error("Remote Agent settings are unavailable"); return remoteAgents }
  const needKeyring = () => { if (!linuxKeyring) throw new Error("Linux keyring settings are unavailable"); return linuxKeyring }

  return handleApi(ctx, settingsEvents, {
    get: () => controller.state,
    setLocalAgentEnabled: v => controller.setEnabled(requireBool(v, "Local Agent setting must be a boolean")),
    getRemoteAgentSettings: () => needRemote().get(),
    setRemoteAgentSettings: v => needRemote().set(remoteAgentSettings(v)),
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
    getWorktreeRoot: () => worktrees.get(),
    setWorktreeRoot: v => { if (v !== null && typeof v !== "string") throw new Error("Worktree root must be an absolute path or null"); return worktrees.set(v) },
    chooseWorktreeRoot: async () => {
      const window = BrowserWindow.fromWebContents(senderOf())
      if (!window) throw new Error("Settings window is unavailable")
      const state = await worktrees.get()
      const result = await dialog.showOpenDialog(window, { title: t("settings.worktreeRoot"), defaultPath: state.root ?? state.defaultRoot, properties: ["openDirectory", "createDirectory"] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    getWorktreePreferences: () => worktrees.getPreferences(),
    setWorktreePreferences: v => worktrees.setPreferences(validateWorktreePreferences(v)),
    getNotifications: () => notifications.get(),
    setNotifications: v => notifications.set(validateNotificationSettings(v)),
    getNotificationPermission: async () => Notification.isSupported() ? (await checkNotificationAccess()) ?? "granted" : "unsupported",
    requestNotificationPermission: async () => Notification.isSupported() ? (await requestNotificationAccess()) ?? "granted" : "unsupported",
  })
}
