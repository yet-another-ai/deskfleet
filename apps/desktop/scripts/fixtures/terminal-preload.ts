import { exposeSmokePreload } from "./smoke-preload.ts"
import { contextBridge, ipcRenderer } from "electron"

exposeSmokePreload()
contextBridge.exposeInMainWorld("terminalSmoke", {
  context: JSON.parse(process.argv.find(argument => argument.startsWith("--terminal-smoke-context="))?.slice("--terminal-smoke-context=".length) ?? "{}") as unknown,
  finish: (result: unknown) => ipcRenderer.send("terminal-smoke:result", result),
})
