import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PluginDefinition } from "@deskfleet/client/core/plugin-host"
import { defineKey, type KeyReference } from "injeca"
import type { Component } from "vue"

export interface RemoteControlMachineContext {
  readonly machineId: string
  readonly machineName: string
  readonly local: boolean
  readonly online: boolean
  readonly currentTarget: boolean
  readonly teamId?: string
  readonly platform: DeskfleetDesktopApi["platform"]
  readonly mobile: boolean
}

export interface RemoteControlToolRegistration {
  readonly id: string
  readonly labelKey: string
  readonly icon: Component
  readonly component: Component
  isAvailable(context: RemoteControlMachineContext): boolean
}

export interface RemoteControlToolsSystemSdk {
  registerTool(tool: RemoteControlToolRegistration): () => void
}

export interface SessionConversationLinkContext {
  readonly href: string
  readonly sessionId?: string
  readonly event?: MouseEvent
}

export interface SessionSurfaceExtensionRegistration {
  readonly id: string
  readonly interceptConversationLink?: (context: SessionConversationLinkContext) => boolean
  readonly overlayComponent?: Component
}

export interface SessionSurfaceSystemSdk {
  registerExtension(extension: SessionSurfaceExtensionRegistration): () => void
}

export const remoteControlToolsSystemKey = defineKey<RemoteControlToolsSystemSdk>(
  "deskfleet:ui:sdk:system:remote-control-tools",
  { exclusive: true },
)

export const sessionSurfaceSystemKey = defineKey<SessionSurfaceSystemSdk>(
  "deskfleet:ui:sdk:system:session-surface",
  { exclusive: true },
)

export const UI_SYSTEM_SDK_KEYS: readonly KeyReference[] = [
  remoteControlToolsSystemKey,
  sessionSurfaceSystemKey,
]

export function defineSystemUiPlugin(
  id: string,
  setup: PluginDefinition["setup"],
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: true,
    setup,
  }
}
