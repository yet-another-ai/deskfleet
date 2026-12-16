/// <reference types="vite/client" />
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { DesktopIpcBridge, RemoteControlMiniIpcBridge, TransferMiniIpcBridge } from "../../shared/ipc-events.ts"

declare global {
  interface Window {
    __deskfleetIpc: DesktopIpcBridge
    __deskfleetTransferMini: TransferMiniIpcBridge
    __deskfleetRemoteControlMini: RemoteControlMiniIpcBridge
    deskfleet?: HostApi
  }
}

export {}
