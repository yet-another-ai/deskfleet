import { defineKey, type KeyReference } from "injeca"
import type { Component } from "vue"
import type { WindowHostContext, WindowTextGetter } from "../windows.ts"

export interface SystemStaticWindowPanelProps {
  readonly context: WindowHostContext
  readonly active: boolean
}

export interface SystemStaticWindowRegistration {
  readonly id: string
  readonly title: WindowTextGetter
  readonly tooltip?: WindowTextGetter
  readonly icon?: Component | string
  readonly kind?: "permanent" | "companion"
  readonly group?: "main" | "secondary"
  readonly initialWidth?: number
  readonly defaultActive?: boolean
  readonly lazy?: boolean
  readonly unopenedKind?: string
  readonly unopenedLabel?: WindowTextGetter
  readonly renderer?: "onlyWhenVisible" | "always"
  readonly scroll?: boolean
  readonly when: (context: WindowHostContext) => boolean
  readonly component: Component
}

export interface SystemWindowsSdk {
  registerStaticWindow(window: SystemStaticWindowRegistration): () => void
}

export const systemWindowsKey = defineKey<SystemWindowsSdk>(
  "deskfleet:ui:sdk:system:windows",
  { exclusive: true },
)

export const UI_SYSTEM_SDK_KEYS: readonly KeyReference[] = [
  systemWindowsKey,
]
