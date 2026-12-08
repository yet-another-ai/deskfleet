import { defineKey, type KeyReference } from "injeca"
import type { ShallowRef } from "vue"
import type {
  RemoteControlToolRegistration,
  SessionSurfaceExtensionRegistration,
} from "../sdk/system/index.ts"

export interface UiShellRegistryState {
  readonly remoteControlTools: ShallowRef<readonly RemoteControlToolRegistration[]>
  readonly sessionSurfaceExtensions: ShallowRef<readonly SessionSurfaceExtensionRegistration[]>
}

export const uiShellStateCoreKey = defineKey<UiShellRegistryState>(
  "deskfleet:ui:core:registry-state",
  { exclusive: true },
)

/** Private UI core keys isolated from every plugin container (system and user-level). */
export const UI_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  uiShellStateCoreKey,
]
