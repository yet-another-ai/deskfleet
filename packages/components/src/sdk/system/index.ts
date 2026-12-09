import { defineKey, type KeyReference } from "injeca"
import type { Component, ComputedRef, VNode } from "vue"
import type { WindowAction, WindowItem } from "../../components/chrome/window-manager-types.ts"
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

export interface SystemDynamicWindowMountContext {
  readonly hostContext: ComputedRef<WindowHostContext | undefined>
  readonly storageKey: ComputedRef<string | undefined>
  readonly focusPanel: (panelId: string) => void
}

export interface SystemDynamicWindowBinding {
  readonly windows: ComputedRef<readonly WindowItem[]>
  readonly actions?: ComputedRef<readonly WindowAction[]>
  handleCloseWindow(panelId: string): boolean
  renderPanel(props: {
    readonly panelId: string
    readonly params: Record<string, unknown>
    readonly active: boolean
    readonly activated: boolean
  }): VNode | null
  dispose(): void
}

export interface SystemDynamicWindowHostRegistration {
  readonly id: string
  mountHost(context: SystemDynamicWindowMountContext): SystemDynamicWindowBinding
}

export interface SystemWindowsSdk {
  registerStaticWindow(window: SystemStaticWindowRegistration): () => void
  registerDynamicHost(host: SystemDynamicWindowHostRegistration): () => void
}

export const systemWindowsKey = defineKey<SystemWindowsSdk>(
  "deskfleet:ui:sdk:system:windows",
  { exclusive: true },
)

export const UI_SYSTEM_SDK_KEYS: readonly KeyReference[] = [
  systemWindowsKey,
]
