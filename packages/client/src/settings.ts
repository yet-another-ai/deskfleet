import type {
  HostSettingKey,
  HostSettings,
  HostSettingsContext,
  HostSettingsPatch,
  HostSettingsSnapshot,
  HostShellOption,
} from "@deskfleet/protocol/host-settings"
import type { BrowserNotificationPermission } from "./browser-notifications.ts"
import type { LocalAgentSettingsApi, PrivacyScreenState } from "./local-agent.ts"
import type { RemoteAgentSettings } from "@deskfleet/protocol/remote-agent-settings"
import type { WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"

export type {
  HostSettingKey,
  HostSettings,
  HostSettingsContext,
  HostSettingsPatch,
  HostSettingsSnapshot,
  HostShellOption,
  PrivacyScreenState,
  RemoteAgentSettings,
  WorktreePreferences,
}

export const SETTINGS_CHANNEL = "deskfleet:settings"
export const SETTINGS_CHANGED_EVENT = "deskfleet:settings-changed"

export interface LaunchAtStartupState {
  available: boolean
  enabled: boolean
}

export interface KeepAwakeState {
  enabled: boolean
}

export interface LinuxKeyringState {
  useSystemKeyring: boolean
  restartRequired: boolean
  overriddenExternally?: boolean
}

export type UpdateInstallSource =
  | "desktop_installer"
  | "package_manager"
  | "development"
  | "google_play"
  | "apk"
  | "web"

export interface AutoDownloadUpdatesState {
  enabled: boolean
  pauseOnMetered: boolean
  installOnQuit?: boolean
  installSource: UpdateInstallSource
}

export interface NotificationSettings {
  enabled: boolean
  taskCompleted: boolean
  taskNeedsInput: boolean
}

export function validateNotificationSettings(value: unknown): NotificationSettings {
  if (!value || typeof value !== "object"
    || !("enabled" in value) || typeof value.enabled !== "boolean"
    || !("taskCompleted" in value) || typeof value.taskCompleted !== "boolean"
    || !("taskNeedsInput" in value) || typeof value.taskNeedsInput !== "boolean") {
    throw new Error("Notification settings must contain boolean preferences")
  }
  return { enabled: value.enabled, taskCompleted: value.taskCompleted, taskNeedsInput: value.taskNeedsInput }
}

export type SettingsResult<T> = { ok: true; value: T } | { ok: false; error: string }

export interface SettingsApi extends LocalAgentSettingsApi {
  getHostSettings(): Promise<HostSettingsSnapshot>
  patchHostSettings(patch: HostSettingsPatch): Promise<HostSettingsSnapshot>
  chooseHostSettingDirectory(key: HostSettingKey): Promise<string | null>
  getLaunchAtStartup(): Promise<LaunchAtStartupState>
  setLaunchAtStartup(enabled: boolean): Promise<LaunchAtStartupState>
  getKeepAwake(): Promise<KeepAwakeState>
  setKeepAwake(enabled: boolean): Promise<KeepAwakeState>
  getPrivacyScreen?(): Promise<PrivacyScreenState>
  setPrivacyScreen?(enabled: boolean): Promise<PrivacyScreenState>
  getLinuxKeyring?(): Promise<LinuxKeyringState>
  setLinuxKeyring?(useSystemKeyring: boolean): Promise<LinuxKeyringState>
  getAutoDownloadUpdates(): Promise<AutoDownloadUpdatesState>
  setAutoDownloadUpdates(enabled: boolean): Promise<AutoDownloadUpdatesState>
  setPauseUpdatesOnMetered(enabled: boolean): Promise<AutoDownloadUpdatesState>
  setInstallUpdatesOnQuit?(enabled: boolean): Promise<AutoDownloadUpdatesState>
  getNotifications(): Promise<NotificationSettings>
  setNotifications(settings: NotificationSettings): Promise<NotificationSettings>
  getNotificationPermission?(): Promise<BrowserNotificationPermission>
  requestNotificationPermission?(): Promise<BrowserNotificationPermission>
}
