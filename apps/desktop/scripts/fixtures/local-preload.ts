import { exposeSmokePreload } from "./smoke-preload.ts"
import { contextBridge, ipcRenderer } from "electron"
import { agentManagementMethods } from "@deskfleet/client/remote"
import { isMainRendererUrl } from "../../src/shared/renderer-security.ts"

exposeSmokePreload(false)
if (isMainRendererUrl(location.href)) {
  contextBridge.exposeInMainWorld("smokeAgentControl", (method: string, params: unknown) =>
    agentManagementMethods.has(method) ? ipcRenderer.invoke("smoke:manage", method, params) : undefined)
}
