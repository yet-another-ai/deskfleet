import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PluginDefinition } from "@deskfleet/client/sdk/index"
import { defineKey, type KeyReference } from "injeca"
import type { Component } from "vue"
import { createUiPluginViewHelper, type UiPluginSetup } from "../vue.ts"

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

export interface RemoteControlToolProps {
  readonly context: RemoteControlMachineContext
  readonly active: boolean
}

export type RemoteControlToolText = string | ((context: RemoteControlMachineContext) => string)

export interface RemoteControlToolRegistration {
  readonly id: string
  readonly title: RemoteControlToolText
  readonly tooltip?: RemoteControlToolText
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
  setup: UiPluginSetup,
): PluginDefinition {
  return {
    id,
    surface: "ui",
    builtin: true,
    setup(container) {
      setup(container, { view: createUiPluginViewHelper(container) })
    },
  }
}
