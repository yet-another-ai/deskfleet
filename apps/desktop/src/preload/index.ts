import { contextBridge, webUtils } from "electron"
import { isMainRendererUrl, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, type DesktopIpcBridge } from "../shared/renderer-security.ts"
import { createRendererBridge } from "./bridge.ts"

if (isMainRendererUrl(globalThis.location.href)) {
  contextBridge.exposeInMainWorld("__deskfleetIpc", {
    ...createRendererBridge(MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL),
    includeCentral: true,
    pathForFile: file => webUtils.getPathForFile(file),
  } satisfies DesktopIpcBridge)
}
