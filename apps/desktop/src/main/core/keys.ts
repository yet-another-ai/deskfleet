import type { BrowserWindow } from "electron"
import type { AutoDownloadUpdatesState } from "@deskfleet/client/settings"
import { defineKey, type KeyReference } from "injeca"
import type { AuvPermissionsController } from "./auv-permissions-controller.ts"
import type { ExitPrompt } from "./exit-prompt.ts"
import type { IncomingShareController } from "./incoming-share-controller.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { DesktopPreferencesStore } from "./preferences-store.ts"
import type { PrivacyScreenController } from "./privacy-screen.ts"
import type { UpdateController } from "./update-controller.ts"
import type { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

export interface UpdateSettingsAdapter {
  get(): AutoDownloadUpdatesState
  setEnabled(enabled: boolean): AutoDownloadUpdatesState
  setPauseOnMetered(enabled: boolean): AutoDownloadUpdatesState
  setInstallOnQuit(enabled: boolean): AutoDownloadUpdatesState
}

export interface DesktopUpdatesUnit {
  readonly controller: UpdateController
  readonly settings: UpdateSettingsAdapter | undefined
}

export const mainIpcCoreKey = defineKey<MainIpcContext>("deskfleet:desktop-main:core:main-ipc", { exclusive: true })
export const transferMiniIpcCoreKey = defineKey<() => MainIpcContext>("deskfleet:desktop-main:core:transfer-mini-ipc", { exclusive: true })
export const attachTransferMiniRendererCoreKey = defineKey<(window: BrowserWindow) => void>("deskfleet:desktop-main:core:attach-transfer-mini-renderer", { exclusive: true })
export const remoteControlMiniIpcCoreKey = defineKey<() => MainIpcContext>("deskfleet:desktop-main:core:remote-control-mini-ipc", { exclusive: true })
export const attachRemoteControlMiniRendererCoreKey = defineKey<(window: BrowserWindow) => void>("deskfleet:desktop-main:core:attach-remote-control-mini-renderer", { exclusive: true })
export const desktopPreferencesCoreKey = defineKey<DesktopPreferencesStore>("deskfleet:desktop-main:core:preferences", { exclusive: true })
export const keepAwakeCoreKey = defineKey<KeepAwakeController>("deskfleet:desktop-main:core:keep-awake", { exclusive: true })
export const privacyScreenCoreKey = defineKey<PrivacyScreenController>("deskfleet:desktop-main:core:privacy-screen", { exclusive: true })
export const windowsDesktopServiceCoreKey = defineKey<WindowsDesktopServiceController | undefined>("deskfleet:desktop-main:core:windows-desktop-service", { exclusive: true })
export const auvBinaryCoreKey = defineKey<string>("deskfleet:desktop-main:core:auv-binary", { exclusive: true })
export const auvPermissionsCoreKey = defineKey<AuvPermissionsController | undefined>("deskfleet:desktop-main:core:auv-permissions", { exclusive: true })
export const localAgentCoreKey = defineKey<LocalAgentController>("deskfleet:desktop-main:core:local-agent", { exclusive: true })
export const exitPromptCoreKey = defineKey<ExitPrompt>("deskfleet:desktop-main:core:exit-prompt", { exclusive: true })
export const updatesCoreKey = defineKey<DesktopUpdatesUnit>("deskfleet:desktop-main:core:updates", { exclusive: true })
export const incomingShareCoreKey = defineKey<IncomingShareController>("deskfleet:desktop-main:core:incoming-share", { exclusive: true })

/** Private main-process core keys isolated from every plugin container. */
export const DESKTOP_MAIN_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  mainIpcCoreKey,
  transferMiniIpcCoreKey,
  attachTransferMiniRendererCoreKey,
  remoteControlMiniIpcCoreKey,
  attachRemoteControlMiniRendererCoreKey,
  desktopPreferencesCoreKey,
  keepAwakeCoreKey,
  privacyScreenCoreKey,
  windowsDesktopServiceCoreKey,
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  localAgentCoreKey,
  exitPromptCoreKey,
  updatesCoreKey,
  incomingShareCoreKey,
]
