import { defineKey, type KeyReference } from "injeca"
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import type { AuvPermissionsController } from "./auv-permissions-controller.ts"
import type { ExitPrompt } from "./exit-prompt.ts"
import type { HostSettingsController } from "./host-settings-controller.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { KeepAwakeController } from "./keep-awake.ts"
import type { LinuxKeyringSettingsController } from "./linux-keyring-settings.ts"
import type { LocalAgentController } from "./local-agent-controller.ts"
import type { NotificationSettingsController } from "./notification-settings.ts"
import type { OnboardingController } from "./onboarding-controller.ts"
import type { UpdateController } from "./update-controller.ts"
import type { UpdateSettingsController } from "./update-settings.ts"
import type { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"

export interface ClosableResource {
  close(): void | Promise<void>
}

export interface DisposableIpcBinding<T> {
  readonly value: T
  readonly dispose: () => void
}

export interface DesktopUpdatesUnit {
  readonly controller: UpdateController
  readonly settings: Pick<UpdateSettingsController, "get" | "setEnabled" | "setPauseOnMetered" | "setInstallOnQuit"> | undefined
}

// --- Stage 1: DesktopCoreContainer keys (started before safeStorage) ---

export const mainIpcCoreKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:core:main-ipc",
  { exclusive: true },
)

export const windowIpcCoreKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:core:window-ipc",
  { exclusive: true },
)

export const applicationCoreKey = defineKey<boolean>(
  "deskfleet:desktop-main:core:application",
  { exclusive: true },
)

export const appearanceCoreKey = defineKey<AppearanceSettingsController | undefined>(
  "deskfleet:desktop-main:core:appearance",
  { exclusive: true },
)

export const rendererSecurityCoreKey = defineKey<boolean>(
  "deskfleet:desktop-main:core:renderer-security",
  { exclusive: true },
)

export const keepAwakeCoreKey = defineKey<KeepAwakeController>(
  "deskfleet:desktop-main:core:keep-awake",
  { exclusive: true },
)

export const googleTagCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:google-tag",
  { exclusive: true },
)

export const windowsDesktopServiceCoreKey = defineKey<WindowsDesktopServiceController | undefined>(
  "deskfleet:desktop-main:core:windows-desktop-service",
  { exclusive: true },
)

export const auvBinaryCoreKey = defineKey<string>(
  "deskfleet:desktop-main:core:auv-binary",
  { exclusive: true },
)

export const auvPermissionsCoreKey = defineKey<AuvPermissionsController | undefined>(
  "deskfleet:desktop-main:core:auv-permissions",
  { exclusive: true },
)

export const localAgentCoreKey = defineKey<LocalAgentController>(
  "deskfleet:desktop-main:core:local-agent",
  { exclusive: true },
)

export const onboardingCoreKey = defineKey<OnboardingController>(
  "deskfleet:desktop-main:core:onboarding",
  { exclusive: true },
)

// --- Stage 2: DesktopAccountContainer keys (started after Stage 1, touches safeStorage) ---

export const nativeDesktopCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:native-desktop",
  { exclusive: true },
)

export const localApplicationsCoreKey = defineKey<boolean>(
  "deskfleet:desktop-main:core:local-applications",
  { exclusive: true },
)

export const networkDiagnosticsCoreKey = defineKey<boolean>(
  "deskfleet:desktop-main:core:network-diagnostics",
  { exclusive: true },
)

export const speechCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:speech",
  { exclusive: true },
)

export const filesCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:files",
  { exclusive: true },
)

export const localChannelsCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:local-channels",
  { exclusive: true },
)

export const muxChannelsCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:mux-channels",
  { exclusive: true },
)

export const notificationSettingsCoreKey = defineKey<NotificationSettingsController>(
  "deskfleet:desktop-main:core:notification-settings",
  { exclusive: true },
)

export const notificationsCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:notifications",
  { exclusive: true },
)

export const exitPromptCoreKey = defineKey<ExitPrompt>(
  "deskfleet:desktop-main:core:exit-prompt",
  { exclusive: true },
)

export const updatesCoreKey = defineKey<DesktopUpdatesUnit>(
  "deskfleet:desktop-main:core:updates",
  { exclusive: true },
)

export const hostSettingsCoreKey = defineKey<HostSettingsController>(
  "deskfleet:desktop-main:core:host-settings",
  { exclusive: true },
)

export const linuxKeyringSettingsCoreKey = defineKey<
  Pick<LinuxKeyringSettingsController, "get" | "setUseSystemKeyring"> | undefined
>(
  "deskfleet:desktop-main:core:linux-keyring-settings",
  { exclusive: true },
)

export const settingsCoreKey = defineKey<boolean>(
  "deskfleet:desktop-main:core:settings",
  { exclusive: true },
)

/** Private main-process core keys isolated from every plugin container. */
export const DESKTOP_MAIN_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  mainIpcCoreKey,
  windowIpcCoreKey,
  applicationCoreKey,
  appearanceCoreKey,
  rendererSecurityCoreKey,
  keepAwakeCoreKey,
  googleTagCoreKey,
  windowsDesktopServiceCoreKey,
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  localAgentCoreKey,
  onboardingCoreKey,
  nativeDesktopCoreKey,
  localApplicationsCoreKey,
  networkDiagnosticsCoreKey,
  speechCoreKey,
  filesCoreKey,
  localChannelsCoreKey,
  muxChannelsCoreKey,
  notificationSettingsCoreKey,
  notificationsCoreKey,
  exitPromptCoreKey,
  updatesCoreKey,
  hostSettingsCoreKey,
  linuxKeyringSettingsCoreKey,
  settingsCoreKey,
]
