import { defineEventa, defineInvokeEventa, type InvokeEventa } from "@moeru/eventa"
import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { AppearanceApi, AppearanceSettings } from "@deskfleet/client/appearance"
import type { ApplicationEditAction, ApplicationExitDecision, ApplicationExitPrompt } from "@deskfleet/client/application"
import type { LocalApplicationsApi } from "@deskfleet/client/applications"
import type { CatalogApi } from "@deskfleet/client/catalog"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import { CENTRAL_METHODS } from "@deskfleet/client/central-bridge"
import type { DesktopEvent, DesktopMediaApi } from "@deskfleet/client/desktop-media"
import type { DesktopErrorReportingContext } from "@deskfleet/client/error-reporting-context"
import type {
  FileAttachmentUploadRequest, FileAttachmentUploadResult, FileReadResourceProgress,
  FileResourceRequest, FilesApi, FileTransfer,
} from "@deskfleet/client/files"
import type { FilesystemApi } from "@deskfleet/client/filesystem"
import type { GoogleTagMessage } from "@deskfleet/client/google-tag"
import type { LocalAgentState } from "@deskfleet/client/local-agent"
import type { LocalChannelEvent, LocalChannelOpen } from "@deskfleet/client/local-channels"
import type { NativeDesktopRequest } from "@deskfleet/client/native-desktop"
import type { NetworkDiagnosticsApi } from "@deskfleet/client/network-diagnostics"
import type { OnboardingApi } from "@deskfleet/client/onboarding"
import type { ProvidersApi } from "@deskfleet/client/providers"
import type { SettingsApi } from "@deskfleet/client/settings"
import type { SpeechApi, SpeechEvent } from "@deskfleet/client/speech"
import type { SystemApi } from "@deskfleet/client/system"
import type { TerminalSessionEvent, TerminalSignalingApi } from "@deskfleet/client/terminal"
import type { UpdateApi, UpdateState } from "@deskfleet/client/updates"
import type { WindowsDesktopServiceApi, WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"

export {
  MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL,
  type DesktopIpcBridge,
} from "./renderer-security.ts"

export type MethodEvents<T, K extends keyof T> = {
  [P in K]-?: NonNullable<T[P]> extends (...args: infer A) => Promise<infer R> ? InvokeEventa<R, A> : never
}

export function defineApiEvents<T, const K extends readonly (keyof T)[]>(prefix: string, methods: K): MethodEvents<T, K[number]> {
  return Object.fromEntries(methods.map(m => [m, defineInvokeEventa(`${prefix}:${String(m)}`)])) as unknown as MethodEvents<T, K[number]>
}

export type FileStreamChunk<T> = { kind: "progress"; progress: FileReadResourceProgress } | { kind: "result"; value: T }
export interface NotificationSessionTarget { teamId: string; machineId: string; sessionId: string }
export type LocalChannelDeliveryEvent = LocalChannelEvent & { sequence?: number }

interface MessageChannelOps {
  open(request: LocalChannelOpen): Promise<void>
  send(connectionId: string, data: string | Uint8Array): Promise<void>
  ack(connectionId: string, sequence: number): Promise<void>
  close(connectionId: string): Promise<void>
}
const createChannelEvents = (prefix: string) => ({
  invokes: defineApiEvents<MessageChannelOps, ["open", "send", "ack", "close"]>(prefix, ["open", "send", "ack", "close"]),
  delivery: defineEventa<LocalChannelDeliveryEvent>(`${prefix}:delivery`),
})
export type MessageChannelEvents = ReturnType<typeof createChannelEvents>

export const appearanceEvents = defineApiEvents<AppearanceApi, ["get", "set"]>("deskfleet:appearance", ["get", "set"])
export const appearanceChangedEvent = defineEventa<AppearanceSettings>("deskfleet:appearance:changed")

export const applicationEvents = {
  restart: defineInvokeEventa<void, []>("deskfleet:application:restart"),
  edit: defineInvokeEventa<void, [ApplicationEditAction]>("deskfleet:application:edit"),
  devtoolsIsOpen: defineInvokeEventa<boolean, []>("deskfleet:application:devtools:isOpen"),
  devtoolsToggle: defineInvokeEventa<boolean, [{ x: number; y: number }?]>("deskfleet:application:devtools:toggle"),
  devtoolsInspect: defineInvokeEventa<void, [{ x: number; y: number }]>("deskfleet:application:devtools:inspect"),
  exitGetPrompt: defineInvokeEventa<ApplicationExitPrompt | null, []>("deskfleet:application:exit:getPrompt"),
  exitRespond: defineInvokeEventa<void, [ApplicationExitDecision]>("deskfleet:application:exit:respond"),
}
export const applicationDevtoolsChangedEvent = defineEventa<boolean>("deskfleet:application:devtools:changed")
export const applicationExitPromptChangedEvent = defineEventa<ApplicationExitPrompt | null>("deskfleet:application:exit:changed")

export const googleTagEvents = { send: defineInvokeEventa<void, [GoogleTagMessage]>("deskfleet:google-tag:send") }
export const applicationsEvents = defineApiEvents<LocalApplicationsApi, ["scan", "openWorkspace"]>("deskfleet:applications", ["scan", "openWorkspace"])
export const networkDiagnosticsEvents = defineApiEvents<NetworkDiagnosticsApi, ["testNat"]>("deskfleet:network-diagnostics", ["testNat"])
export const onboardingEvents = defineApiEvents<OnboardingApi, [
  "get", "advanceAccount", "setMachineControlEnabled", "permissions", "requestPermission", "openLocalNetworkSettings", "advancePermission",
]>("deskfleet:onboarding", ["get", "advanceAccount", "setMachineControlEnabled", "permissions", "requestPermission", "openLocalNetworkSettings", "advancePermission"])
export const updatesEvents = defineApiEvents<UpdateApi, ["get", "check", "install"]>("deskfleet:updates", ["get", "check", "install"])
export const updatesChangedEvent = defineEventa<UpdateState>("deskfleet:updates:changed")
export const windowsDesktopServiceEvents = defineApiEvents<WindowsDesktopServiceApi, ["get", "setEnabled", "update"]>("deskfleet:windows-service", ["get", "setEnabled", "update"])
export const windowsDesktopServiceChangedEvent = defineEventa<WindowsDesktopServiceState>("deskfleet:windows-service:changed")
export const nativeDesktopEvents = { open: defineInvokeEventa<void, [NativeDesktopRequest]>("deskfleet:native-desktop:open") }
export const speechEvents = defineApiEvents<SpeechApi, ["status", "start", "stop", "cancel"]>("deskfleet:speech", ["status", "start", "stop", "cancel"])
export const speechEvent = defineEventa<SpeechEvent>("deskfleet:speech:event")

export const settingsEvents = defineApiEvents<SettingsApi, [
  "get", "setLocalAgentEnabled", "getHostSettings", "patchHostSettings", "chooseHostSettingDirectory",
  "getLaunchAtStartup", "setLaunchAtStartup", "getKeepAwake", "setKeepAwake",
  "getLinuxKeyring", "setLinuxKeyring", "getAutoDownloadUpdates", "setAutoDownloadUpdates",
  "setPauseUpdatesOnMetered", "setInstallUpdatesOnQuit",
  "getNotifications", "setNotifications", "getNotificationPermission", "requestNotificationPermission",
]>("deskfleet:settings", [
  "get", "setLocalAgentEnabled", "getHostSettings", "patchHostSettings", "chooseHostSettingDirectory",
  "getLaunchAtStartup", "setLaunchAtStartup", "getKeepAwake", "setKeepAwake",
  "getLinuxKeyring", "setLinuxKeyring", "getAutoDownloadUpdates", "setAutoDownloadUpdates",
  "setPauseUpdatesOnMetered", "setInstallUpdatesOnQuit",
  "getNotifications", "setNotifications", "getNotificationPermission", "requestNotificationPermission",
])
export const settingsChangedEvent = defineEventa<LocalAgentState>("deskfleet:settings:changed")

export const filesEvents = defineApiEvents<FilesApi, [
  "list", "chooseLocalDirectory", "enqueue", "transfers", "cancel", "retry",
  "resolveResource", "saveResource", "openResource", "revealResource",
]>("deskfleet:files", [
  "list", "chooseLocalDirectory", "enqueue", "transfers", "cancel", "retry",
  "resolveResource", "saveResource", "openResource", "revealResource",
])
export const filesReadResourceEvent = defineInvokeEventa<FileStreamChunk<Awaited<ReturnType<FilesApi["readResource"]>>>, FileResourceRequest>("deskfleet:files:readResource")
export const filesUploadAttachmentEvent = defineInvokeEventa<FileStreamChunk<FileAttachmentUploadResult>, FileAttachmentUploadRequest>("deskfleet:files:uploadAttachment")
export const filesChangedEvent = defineEventa<FileTransfer[]>("deskfleet:files:changed")

export const localChannelEvents = createChannelEvents("deskfleet:local-channel")
export const muxChannelEvents = createChannelEvents("deskfleet:mux-channel")

export const desktopEvents = defineApiEvents<DesktopMediaApi, ["target", "capabilities", "offer", "start", "candidate", "close"]>("deskfleet:desktop", ["target", "capabilities", "offer", "start", "candidate", "close"])
export const desktopMediaEvent = defineEventa<DesktopEvent>("deskfleet:desktop:event")
export const agentEvents = defineApiEvents<AgentSignalingApi, ["offer"]>("deskfleet:agent", ["offer"])
export const terminalEvents = defineApiEvents<TerminalSignalingApi, ["list", "dial", "hangup", "offer"]>("deskfleet:terminal", ["list", "dial", "hangup", "offer"])
export const terminalSessionEvent = defineEventa<TerminalSessionEvent>("deskfleet:terminal:session")
export const catalogEvents = defineApiEvents<CatalogApi, ["list", "createWorkspace", "updateWorkspace", "deleteWorkspace"]>("deskfleet:catalog", ["list", "createWorkspace", "updateWorkspace", "deleteWorkspace"])
export const catalogChangedEvent = defineEventa<void>("deskfleet:catalog:changed")
export const filesystemEvents = defineApiEvents<FilesystemApi, ["listDirectories"]>("deskfleet:filesystem", ["listDirectories"])
export const systemEvents = defineApiEvents<SystemApi, ["status"]>("deskfleet:system", ["status"])
export const providersEvents = defineApiEvents<ProvidersApi, [
  "list", "create", "update", "remove", "test", "probe", "discoverWorkspaces", "discoverMcpServers", "install", "login",
]>("deskfleet:providers", [
  "list", "create", "update", "remove", "test", "probe", "discoverWorkspaces", "discoverMcpServers", "install", "login",
])
export const providersChangedEvent = defineEventa<void>("deskfleet:providers:changed")

export const centralEvents = defineApiEvents<CentralApi, typeof CENTRAL_METHODS>("deskfleet:central", CENTRAL_METHODS)
export const centralContextEvent = defineInvokeEventa<DesktopErrorReportingContext, []>("deskfleet:central:context")
export const centralEvent = defineEventa<CentralEvent>("deskfleet:central:event")
export const openNotificationSessionEvent = defineEventa<NotificationSessionTarget>("deskfleet:open-notification-session")
