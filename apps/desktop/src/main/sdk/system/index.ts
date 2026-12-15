import type { PluginDefinition } from "@deskfleet/client/core/plugin-host"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { defineKey, type KeyReference } from "injeca"
import type { MainIpcContext } from "../../core/ipc.ts"
import type { BackgroundLifecycle } from "../../core/lifecycle.ts"

export const desktopLifecycleSystemKey = defineKey<BackgroundLifecycle>(
  "deskfleet:desktop-main:sdk:system:lifecycle",
  { exclusive: true },
)

export const mainIpcSystemKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:sdk:system:main-ipc",
  { exclusive: true },
)

export const windowIpcSystemKey = defineKey<MainIpcContext>(
  "deskfleet:desktop-main:sdk:system:window-ipc",
  { exclusive: true },
)

export const httpCentralSystemKey = defineKey<HttpCentralClient>(
  "deskfleet:desktop-main:sdk:system:http-central",
  { exclusive: true },
)

export const DESKTOP_MAIN_SYSTEM_SDK_KEYS: readonly KeyReference[] = [
  desktopLifecycleSystemKey,
  mainIpcSystemKey,
  windowIpcSystemKey,
  httpCentralSystemKey,
]

export function defineSystemDesktopMainPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "desktop-main",
    builtin: true,
    setup,
  }
}
