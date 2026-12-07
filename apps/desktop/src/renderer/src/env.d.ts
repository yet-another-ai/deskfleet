/// <reference types="vite/client" />
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { DesktopIpcBridge } from "../../shared/ipc-events.ts"

declare global {
  interface Window {
    __deskfleetIpc: DesktopIpcBridge
    deskfleet?: DeskfleetDesktopApi
  }
}

export {}
