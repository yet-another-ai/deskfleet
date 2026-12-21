import { defineKey, type KeyReference } from "injeca"
import type { ComputedRef, ShallowRef } from "vue"
import type { CommentOriginContribution } from "../sdk/comments.ts"
import type { UiThemeContribution } from "../sdk/themes.ts"
import type {
  SystemDynamicWindowHostRegistration,
  SystemStaticWindowRegistration,
} from "../sdk/system/index.ts"
import type {
  CustomWindowContribution,
  DispatchedCustomWindowRequest,
  WindowHostContext,
} from "../sdk/windows.ts"

export interface ActiveWindowHostRecord {
  readonly id: symbol
  readonly context: ComputedRef<WindowHostContext | undefined>
}

export interface UiShellRegistryState {
  readonly systemStaticWindows: ShallowRef<readonly SystemStaticWindowRegistration[]>
  readonly systemDynamicWindowHosts: ShallowRef<readonly SystemDynamicWindowHostRegistration[]>
  readonly customWindows: ShallowRef<readonly CustomWindowContribution[]>
  readonly activeWindowHosts: ShallowRef<readonly ActiveWindowHostRecord[]>
  readonly lastWindowOpenRequest: ShallowRef<DispatchedCustomWindowRequest | undefined>
  readonly commentOrigins: ShallowRef<readonly CommentOriginContribution[]>
  readonly themes: ShallowRef<readonly UiThemeContribution[]>
}

export const uiShellStateCoreKey = defineKey<UiShellRegistryState>(
  "deskfleet:ui:core:registry-state",
  { exclusive: true },
)

/** Private UI core keys isolated from every plugin container (system and user-level). */
export const UI_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  uiShellStateCoreKey,
]
