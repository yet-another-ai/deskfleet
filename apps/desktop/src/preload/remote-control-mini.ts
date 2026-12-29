import { contextBridge } from "electron"
import { isRemoteControlMiniRendererUrl, REMOTE_CONTROL_MINI_IPC_CHANNEL, REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL } from "../shared/renderer-security.ts"
import { createRendererBridge } from "./bridge.ts"

if (isRemoteControlMiniRendererUrl(globalThis.location.href)) {
  contextBridge.exposeInMainWorld("__deskfleetRemoteControlMini", createRendererBridge(REMOTE_CONTROL_MINI_IPC_CHANNEL, REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL))
}
