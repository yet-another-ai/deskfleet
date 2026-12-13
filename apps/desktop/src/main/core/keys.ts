import { defineKey, type KeyReference } from "injeca"
import type { AuvPermissionsController } from "../auv-permissions-controller.ts"
import type { MainIpcContext } from "../ipc.ts"
import type { KeepAwakeController } from "../keep-awake.ts"
import type { LocalAgentController } from "../local-agent-controller.ts"
import type { OnboardingController } from "../onboarding-controller.ts"
import type { UpdateController } from "../update-controller.ts"
import type { WindowsDesktopServiceController } from "../windows-desktop-service-controller.ts"
import type { ExitPrompt } from "./exit-prompt.ts"

export interface ClosableResource {
  close(): void | Promise<void>
}

export const mainIpcCoreKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:core:main-ipc",
  { exclusive: true },
)

export const windowIpcCoreKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:core:window-ipc",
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

export const desktopMediaCoreKey = defineKey<ClosableResource>(
  "deskfleet:desktop-main:core:desktop-media",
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

export const exitPromptCoreKey = defineKey<ExitPrompt>(
  "deskfleet:desktop-main:core:exit-prompt",
  { exclusive: true },
)

export const updatesCoreKey = defineKey<UpdateController>(
  "deskfleet:desktop-main:core:updates",
  { exclusive: true },
)

/** Private main-process core keys isolated from every plugin container. */
export const DESKTOP_MAIN_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  mainIpcCoreKey,
  windowIpcCoreKey,
  keepAwakeCoreKey,
  googleTagCoreKey,
  desktopMediaCoreKey,
  windowsDesktopServiceCoreKey,
  auvBinaryCoreKey,
  auvPermissionsCoreKey,
  localAgentCoreKey,
  onboardingCoreKey,
  exitPromptCoreKey,
  updatesCoreKey,
]
