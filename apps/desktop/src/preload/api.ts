import type { CentralBridge } from "@deskfleet/client/central-bridge"
import { ipcRenderer } from "electron"
import { DESKTOP_MEDIA_CHANNEL, DESKTOP_MEDIA_EVENT, isDesktopErrorReason, type DesktopEvent, type DesktopMediaResult, type IceCandidate } from "@deskfleet/client/desktop-media"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { DesktopPreloadApi } from "../shared/preload-api.ts"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import { TERMINAL_SESSION_EVENT, type TerminalSessionEvent } from "@deskfleet/client/terminal"
import { CATALOG_CHANGED_EVENT } from "@deskfleet/client/catalog"
import { PROVIDERS_CHANGED_EVENT } from "@deskfleet/client/providers"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import { SETTINGS_CHANNEL, SETTINGS_CHANGED_EVENT, type SettingsResult } from "@deskfleet/client/settings"
import { filesApi } from "./files.ts"
import { onboardingApi } from "./onboarding.ts"
import { appearanceApi } from "./appearance.ts"
import { portsApi } from "./ports.ts"
import { applicationsApi } from "./applications.ts"
import { networkDiagnosticsApi } from "./network-diagnostics.ts"
import { speechApi } from "./speech.ts"
import { updatesApi } from "./updates.ts"
import { localChannelsApi } from "./local-channels.ts"
import { muxChannelsApi } from "./mux-channels.ts"
import { windowsDesktopServiceApi } from "./windows-desktop-service.ts"
import { NATIVE_DESKTOP_CHANNEL } from "@deskfleet/client/native-desktop"
import { APPLICATION_DEVTOOLS_CHANGED_EVENT, APPLICATION_DEVTOOLS_CHANNEL, APPLICATION_EDIT_CHANNEL, APPLICATION_RESTART_CHANNEL, type ApplicationEditAction } from "@deskfleet/client/application"
import { GOOGLE_TAG_CHANNEL } from "../shared/google-tag-bridge.ts"

const locale = process.argv
  .find((argument) => argument.startsWith(LOCALE_ARGUMENT_PREFIX))
  ?.slice(LOCALE_ARGUMENT_PREFIX.length)

async function invokeDesktop<T>(method: string, params?: unknown): Promise<T> {
  const result = await ipcRenderer.invoke(DESKTOP_MEDIA_CHANNEL, method, params) as DesktopMediaResult<T>
  if (!result.ok) {
    const error = new Error(result.error)
    if (isDesktopErrorReason(result.reason)) Object.assign(error, { reason: result.reason })
    throw error
  }
  return result.value
}

async function invokeSettings<T>(method: "get" | "setLocalAgentEnabled" | "getLaunchAtStartup" | "setLaunchAtStartup" | "getKeepAwake" | "setKeepAwake" | "getLinuxKeyring" | "setLinuxKeyring" | "getAutoDownloadUpdates" | "setAutoDownloadUpdates" | "setPauseUpdatesOnMetered" | "setInstallUpdatesOnQuit" | "getWorktreeRoot" | "setWorktreeRoot" | "chooseWorktreeRoot" | "getWorktreePreferences" | "setWorktreePreferences" | "getNotifications" | "setNotifications" | "getNotificationPermission" | "requestNotificationPermission" | "getRemoteAgentSettings" | "setRemoteAgentSettings", value?: unknown): Promise<T> {
  const result = await ipcRenderer.invoke(SETTINGS_CHANNEL, method, value) as SettingsResult<T>
  if (!result.ok) throw new Error(result.error)
  return result.value
}

const peerSignaling = {
  candidate: (sessionId: string, candidate: IceCandidate) => invokeDesktop<void>("candidate", { sessionId, candidate }),
  close: (sessionId: string) => invokeDesktop<void>("close", { sessionId }),
  onEvent: (listener: (event: DesktopEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: DesktopEvent) => listener(event)
    ipcRenderer.on(DESKTOP_MEDIA_EVENT, handler)
    return () => ipcRenderer.removeListener(DESKTOP_MEDIA_EVENT, handler)
  },
}

export function desktopApi(central?: CentralBridge): DesktopPreloadApi {
return {
  ...(central ? { centralBridge: central, onboarding: onboardingApi() } : {}),
  onOpenNotificationSession: listener => {
    const handler = (_event: Electron.IpcRendererEvent, target: { teamId: string; machineId: string; sessionId: string }) => listener(target)
    ipcRenderer.on("deskfleet:open-notification-session", handler)
    return () => ipcRenderer.removeListener("deskfleet:open-notification-session", handler)
  },
  platform: process.platform as DeskfleetDesktopApi["platform"],
  locale: isAppLocale(locale) ? locale : DEFAULT_LOCALE,
  application: {
    restart: () => ipcRenderer.invoke(APPLICATION_RESTART_CHANNEL) as Promise<void>,
    edit: (action: ApplicationEditAction) => ipcRenderer.invoke(APPLICATION_EDIT_CHANNEL, action) as Promise<void>,
    devtools: {
      isOpen: () => ipcRenderer.invoke(APPLICATION_DEVTOOLS_CHANNEL, "isOpen") as Promise<boolean>,
      toggle: (point?: { x: number; y: number }) => ipcRenderer.invoke(APPLICATION_DEVTOOLS_CHANNEL, "toggle", point ? { x: point.x, y: point.y } : undefined) as Promise<boolean>,
      inspect: (point: { x: number; y: number }) => ipcRenderer.invoke(APPLICATION_DEVTOOLS_CHANNEL, "inspect", { x: point.x, y: point.y }) as Promise<void>,
      onChanged: (listener) => {
        const handler = (_event: Electron.IpcRendererEvent, open: boolean) => listener(open)
        ipcRenderer.on(APPLICATION_DEVTOOLS_CHANGED_EVENT, handler)
        return () => ipcRenderer.removeListener(APPLICATION_DEVTOOLS_CHANGED_EVENT, handler)
      },
    },
  },
  googleTag: { send: message => ipcRenderer.invoke(GOOGLE_TAG_CHANNEL, message) as Promise<void> },
  appearance: appearanceApi(),
  applications: applicationsApi(),
  networkDiagnostics: networkDiagnosticsApi(),
  ...(process.platform === "darwin" || process.platform === "win32" ? { speech: speechApi() } : {}),
  updates: updatesApi(),
  ...(process.platform === "win32" ? { windowsDesktopService: windowsDesktopServiceApi() } : {}),
  ...(process.platform === "linux" || process.platform === "win32" || process.platform === "darwin" ? { nativeDesktop: { open: (request: import("@deskfleet/client/native-desktop").NativeDesktopRequest) => ipcRenderer.invoke(NATIVE_DESKTOP_CHANNEL, request) as Promise<void> } } : {}),
  files: filesApi(),
  ports: portsApi(),
  localChannels: localChannelsApi(),
  muxChannels: muxChannelsApi(),
  settings: {
    get: () => invokeSettings("get"),
    setLocalAgentEnabled: (enabled) => invokeSettings("setLocalAgentEnabled", enabled),
    getLaunchAtStartup: () => invokeSettings("getLaunchAtStartup"),
    setLaunchAtStartup: (enabled) => invokeSettings("setLaunchAtStartup", enabled),
    getKeepAwake: () => invokeSettings("getKeepAwake"),
    setKeepAwake: (enabled) => invokeSettings("setKeepAwake", enabled),
    ...(process.platform === "linux" ? {
      getLinuxKeyring: () => invokeSettings("getLinuxKeyring"),
      setLinuxKeyring: (useSystemKeyring: boolean) => invokeSettings("setLinuxKeyring", useSystemKeyring),
    } : {}),
    getAutoDownloadUpdates: () => invokeSettings("getAutoDownloadUpdates"),
    setAutoDownloadUpdates: (enabled) => invokeSettings("setAutoDownloadUpdates", enabled),
    setPauseUpdatesOnMetered: (enabled) => invokeSettings("setPauseUpdatesOnMetered", enabled),
    setInstallUpdatesOnQuit: (enabled) => invokeSettings("setInstallUpdatesOnQuit", enabled),
    getWorktreeRoot: () => invokeSettings("getWorktreeRoot"),
    getWorktreePreferences: () => invokeSettings("getWorktreePreferences"),
    setWorktreePreferences: (settings) => invokeSettings("setWorktreePreferences", settings),
    getRemoteAgentSettings: () => invokeSettings("getRemoteAgentSettings"),
    setRemoteAgentSettings: (settings) => invokeSettings("setRemoteAgentSettings", settings),
    setWorktreeRoot: (root) => invokeSettings("setWorktreeRoot", root),
    chooseWorktreeRoot: () => invokeSettings("chooseWorktreeRoot"),
    getNotifications: () => invokeSettings("getNotifications"),
    setNotifications: (settings) => invokeSettings("setNotifications", settings),
    getNotificationPermission: () => invokeSettings("getNotificationPermission"),
    requestNotificationPermission: () => invokeSettings("requestNotificationPermission"),
    onChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: LocalAgentState) => listener(state)
      ipcRenderer.on(SETTINGS_CHANGED_EVENT, handler)
      return () => ipcRenderer.removeListener(SETTINGS_CHANGED_EVENT, handler)
    },
  },
  catalog: {
    list: () => invokeDesktop("catalogList", {}),
    createWorkspace: (name, directories) => invokeDesktop("workspaceCreate", { name, directories }),
    updateWorkspace: (workspaceId, name, directories) => invokeDesktop("workspaceUpdate", { workspaceId, name, directories }),
    deleteWorkspace: (workspaceId) => invokeDesktop("workspaceDelete", { workspaceId }),
    onChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(CATALOG_CHANGED_EVENT, handler)
      return () => ipcRenderer.removeListener(CATALOG_CHANGED_EVENT, handler)
    },
  },
  filesystem: {
    listDirectories: (path) => invokeDesktop("directoryList", path === undefined ? {} : { path }),
  },
  system: { status: () => invokeDesktop("systemStatus", {}) },
  providers: {
    list: () => invokeDesktop("providerList", {}),
    create: (provider) => invokeDesktop("providerCreate", { provider }),
    update: (providerId, changes) => invokeDesktop("providerUpdate", { providerId, changes }),
    remove: (providerId) => invokeDesktop("providerRemove", { providerId }),
    test: (provider) => invokeDesktop("providerTest", { provider }),
    probe: (provider) => invokeDesktop("providerProbe", { provider }),
    discoverWorkspaces: (providerId) => invokeDesktop("providerDiscoverWorkspaces", { providerId }),
    discoverMcpServers: (providerId) => invokeDesktop("providerDiscoverMcpServers", { providerId }),
    install: (provider) => invokeDesktop("providerInstall", { provider }),
    login: (provider) => invokeDesktop("providerLogin", { provider }),
    onChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(PROVIDERS_CHANGED_EVENT, handler)
      return () => ipcRenderer.removeListener(PROVIDERS_CHANGED_EVENT, handler)
    },
  },
  agent: {
    offer: (options) => invokeDesktop("agentOffer", options),
    ...peerSignaling,
  },
  terminal: {
    list: () => invokeDesktop("terminalList", {}),
    dial: (options) => invokeDesktop("terminalDial", options),
    hangup: (terminalId) => invokeDesktop("terminalHangup", { terminalId }),
    onSessionEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, event: TerminalSessionEvent) => listener(event)
      ipcRenderer.on(TERMINAL_SESSION_EVENT, handler)
      return () => ipcRenderer.removeListener(TERMINAL_SESSION_EVENT, handler)
    },
    offer: (options) => invokeDesktop("terminalOffer", options),
    ...peerSignaling,
  },
  desktop: {
    target: () => invokeDesktop("target"),
    capabilities: () => invokeDesktop("capabilities"),
    offer: (options) => invokeDesktop("offer", options),
    start: (options) => invokeDesktop("start", options),
    ...peerSignaling,
  },
}
}
