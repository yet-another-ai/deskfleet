import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from "electron"
import { APPLICATION_DEVTOOLS_CHANGED_EVENT, APPLICATION_DEVTOOLS_CHANNEL, APPLICATION_EDIT_CHANNEL, APPLICATION_RESTART_CHANNEL, type ApplicationEditAction } from "@deskfleet/client/application"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { isMainRendererUrl } from "../shared/renderer-security.ts"

const renderers = new Set<WebContents>()
const EDIT_ACTIONS = new Set<ApplicationEditAction>(["undo", "redo", "cut", "copy", "paste", "selectAll"])

function assertMainRenderer(event: IpcMainInvokeEvent): void {
  if (!renderers.has(event.sender) || event.senderFrame !== event.sender.mainFrame || !isMainRendererUrl(event.senderFrame.url)) {
    throw new Error("Application IPC is restricted to the main renderer")
  }
}

export function attachApplication(window: BrowserWindow): void {
  const contents = window.webContents
  renderers.add(contents)
  const onOpened = () => { if (!contents.isDestroyed()) contents.send(APPLICATION_DEVTOOLS_CHANGED_EVENT, true) }
  const onClosed = () => { if (!contents.isDestroyed()) contents.send(APPLICATION_DEVTOOLS_CHANGED_EVENT, false) }
  contents.on("devtools-opened", onOpened)
  contents.on("devtools-closed", onClosed)
  contents.once("destroyed", () => {
    contents.removeListener("devtools-opened", onOpened)
    contents.removeListener("devtools-closed", onClosed)
    renderers.delete(contents)
  })
}

export function installApplication(lifecycle: BackgroundLifecycle): void {
  ipcMain.handle(APPLICATION_RESTART_CHANNEL, event => {
    assertMainRenderer(event)
    return lifecycle.restart()
  })
  ipcMain.handle(APPLICATION_EDIT_CHANNEL, (event, action: unknown) => {
    assertMainRenderer(event)
    if (typeof action !== "string" || !EDIT_ACTIONS.has(action as ApplicationEditAction)) {
      throw new Error("Unknown edit operation")
    }
    event.sender[action as ApplicationEditAction]()
  })
  ipcMain.handle(APPLICATION_DEVTOOLS_CHANNEL, (event, method: unknown, point?: unknown) => {
    assertMainRenderer(event)
    if (method === "isOpen") return event.sender.isDevToolsOpened()
    if (method !== "toggle" && method !== "inspect") throw new Error("Unknown DevTools operation")
    if (method === "toggle" && event.sender.isDevToolsOpened()) {
      event.sender.closeDevTools()
      return false
    }
    if (!event.sender.isDevToolsOpened()) event.sender.openDevTools({ mode: "detach", activate: true })
    if (point && typeof point === "object" && !Array.isArray(point)) {
      const { x, y } = point as { x?: unknown; y?: unknown }
      if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
        event.sender.inspectElement(Math.max(0, Math.round(x)), Math.max(0, Math.round(y)))
      }
    }
    return true
  })
}
