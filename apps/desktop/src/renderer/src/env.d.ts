/// <reference types="vite/client" />
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { DesktopIpcBridge, RendererIpcBridge } from "../../shared/ipc-events.ts"

declare global {
  interface Window {
    __deskfleetIpc: DesktopIpcBridge
    __deskfleetTransferMini: RendererIpcBridge
    __deskfleetRemoteControlMini: RendererIpcBridge
    deskfleet?: HostApi
  }
}

export {}
