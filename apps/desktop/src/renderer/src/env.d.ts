/// <reference types="vite/client" />
import type { HostApi } from "@deskfleet/client/desktop-api"
import type { DesktopIpcBridge, TransferMiniIpcBridge } from "../../shared/ipc-events.ts"

declare global {
  interface Window {
    __deskfleetIpc: DesktopIpcBridge
    __deskfleetTransferMini: TransferMiniIpcBridge
    deskfleet?: HostApi
  }
}

export {}
