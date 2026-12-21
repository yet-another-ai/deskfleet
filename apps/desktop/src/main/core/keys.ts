import type { BrowserWindow } from "electron"
import { defineKey, type KeyReference } from "injeca"
import type { AuvPermissionsController } from "./auv-permissions-controller.ts"
import type { ExitPrompt } from "./exit-prompt.ts"
import type { IncomingShareController } from "./incoming-share-controller.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { NotificationSettingsController } from "./notification-settings.ts"
import type { PrivacyScreenController } from "./privacy-screen.ts"
import type { UpdateController } from "./update-controller.ts"
import type { UpdateSettingsController } from "./update-settings.ts"
import type { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

export interface DesktopUpdatesUnit {
  readonly controller: UpdateController
  readonly settings: Pick<UpdateSettingsController, "get" | "setEnabled" | "setPauseOnMetered" | "setInstallOnQuit"> | undefined
}

export const mainIpcCoreKey = defineKey<MainIpcContext>("deskfleet:desktop-main:core:main-ipc", { exclusive: true })
export const windowIpcCoreKey = defineKey<MainIpcContext>("deskfleet:desktop-main:core:window-ipc", { exclusive: true })
export const transferMiniIpcCoreKey = defineKey<() => MainIpcContext>("deskfleet:desktop-main:core:transfer-mini-ipc", { exclusive: true })
export const attachTransferMiniRendererCoreKey = defineKey<(window: BrowserWindow) => void>("deskfleet:desktop-main:core:attach-transfer-mini-renderer", { exclusive: true })
export const remoteControlMiniIpcCoreKey = defineKey<() => MainIpcContext>("deskfleet:desktop-main:core:remote-control-mini-ipc", { exclusive: true })
export const attachRemoteControlMiniRendererCoreKey = defineKey<(window: BrowserWindow) => void>("deskfleet:desktop-main:core:attach-remote-control-mini-renderer", { exclusive: true })
export const keepAwakeCoreKey = defineKey<KeepAwakeController>("deskfleet:desktop-main:core:keep-awake", { exclusive: true })
export const privacyScreenCoreKey = defineKey<PrivacyScreenController>("deskfleet:desktop-main:core:privacy-screen", { exclusive: true })
export const windowsDesktopServiceCoreKey = defineKey<WindowsDesktopServiceController | undefined>("deskfleet:desktop-main:core:windows-desktop-service", { exclusive: true })
export const auvBinaryCoreKey = defineKey<string>("deskfleet:desktop-main:core:auv-binary", { exclusive: true })
export const auvPermissionsCoreKey = defineKey<AuvPermissionsController | undefined>("deskfleet:desktop-main:core:auv-permissions", { exclusive: true })
export const localAgentCoreKey = defineKey<LocalAgentController>("deskfleet:desktop-main:core:local-agent", { exclusive: true })
export const notificationSettingsCoreKey = defineKey<NotificationSettingsController>("deskfleet:desktop-main:core:notification-settings", { exclusive: true })
export const exitPromptCoreKey = defineKey<ExitPrompt>("deskfleet:desktop-main:core:exit-prompt", { exclusive: true })
export const updatesCoreKey = defineKey<DesktopUpdatesUnit>("deskfleet:desktop-main:core:updates", { exclusive: true })
export const incomingShareCoreKey = defineKey<IncomingShareController>("deskfleet:desktop-main:core:incoming-share", { exclusive: true })

/** Private main-process core keys isolated from every plugin container. */
export const DESKTOP_MAIN_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  mainIpcCoreKey,
  windowIpcCoreKey,
  transferMiniIpcCoreKey,
  attachTransferMiniRendererCoreKey,
  remoteControlMiniIpcCoreKey,
  attachRemoteControlMiniRendererCoreKey,
  keepAwakeCoreKey,
  privacyScreenCoreKey,
  windowsDesktopServiceCoreKey,
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  localAgentCoreKey,
  notificationSettingsCoreKey,
  exitPromptCoreKey,
  updatesCoreKey,
  incomingShareCoreKey,
]
