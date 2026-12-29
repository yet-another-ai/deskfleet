import { contextBridge } from "electron"
import { isTransferMiniRendererUrl, TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL } from "../shared/renderer-security.ts"
import { createRendererBridge } from "./bridge.ts"

if (isTransferMiniRendererUrl(globalThis.location.href)) {
  contextBridge.exposeInMainWorld("__deskfleetTransferMini", createRendererBridge(TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL))
}
