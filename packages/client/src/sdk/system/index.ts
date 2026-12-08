import { defineKey, type KeyReference } from "injeca"
import type { CentralApi } from "../../central.ts"
import type { DeskfleetDesktopApi } from "../../desktop-api.ts"
import type { PluginDefinition } from "../../core/plugin-host.ts"

export interface ClientHostEnvironment {
  readonly platform: DeskfleetDesktopApi["platform"]
  readonly mobile: boolean
  readonly central?: CentralApi
}

/**
 * System-only client host metadata for built-in DeskFleet client plugins.
 * Physically isolated from user-level plugin containers via `injeca`'s `isolate` list.
 */
export const clientHostEnvironmentSystemKey = defineKey<ClientHostEnvironment>(
  "deskfleet:client:sdk:system:host-environment",
  { exclusive: true },
)

export const CLIENT_SYSTEM_SDK_KEYS: readonly KeyReference[] = [
  clientHostEnvironmentSystemKey,
]

export function defineSystemClientPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "client",
    builtin: true,
    setup,
  }
}
