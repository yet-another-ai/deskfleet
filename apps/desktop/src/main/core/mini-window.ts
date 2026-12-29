import { BrowserWindow, screen, type Rectangle, type WebContents } from "electron"
import { join } from "node:path"
import { isRemoteControlMiniRendererUrl, isTransferMiniRendererUrl } from "../../shared/renderer-security.ts"
import type { DesktopPreferencesStore } from "./preferences-store.ts"
import { secureWebPreferences } from "./windows.ts"

const EDGE_MARGIN = 24
type PositionKey = "miniWindows.remoteControl" | "miniWindows.transfer"

export function clampMiniPosition(x: number, y: number, width: number, height: number, area: Rectangle) {
  return {
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
  }
}

function initialPosition(preferences: DesktopPreferencesStore, key: PositionKey, width: number, height: number, host?: WebContents) {
  let saved
  try { saved = preferences.get(key) } catch { /* Fall back to the default corner. */ }
  if (saved) return clampMiniPosition(saved.x, saved.y, width, height, screen.getDisplayNearestPoint(saved).workArea)

  const owner = host && BrowserWindow.fromWebContents(host)
  const reference = owner && !owner.isDestroyed() ? owner.getBounds() : screen.getPrimaryDisplay().workArea
  const area = host ? screen.getDisplayMatching(reference).workArea : reference
  return clampMiniPosition(
    reference.x + reference.width - width - EDGE_MARGIN,
    host ? reference.y + reference.height - height - EDGE_MARGIN : reference.y + EDGE_MARGIN,
    width, height, area,
  )
}

/** Transfers belong to a host document. The passive control indicator never takes focus. */
export function createMiniWindow(options: {
  preferences: () => DesktopPreferencesStore
  width: number
  height: number
  host?: WebContents
  rememberPosition(): boolean
}): BrowserWindow {
  const { preferences, width, height, host } = options
  const key = host ? "miniWindows.transfer" : "miniWindows.remoteControl"
  const preload = host ? "../preload-mini/index.cjs" : "../preload-remote-control-mini/index.cjs"
  const validUrl = host ? isTransferMiniRendererUrl : isRemoteControlMiniRendererUrl
  const window = new BrowserWindow({
    ...initialPosition(preferences(), key, width, height, host),
    width, height,
    title: host ? "DeskFleet Transfers" : "DeskFleet Remote Control",
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: !!host,
    hasShadow: true,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: secureWebPreferences(join(import.meta.dirname, preload)),
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.on("will-navigate", (event, target) => {
    if (!validUrl(target)) event.preventDefault()
  })

  let saveTimer: NodeJS.Timeout | undefined
  window.on("moved", () => {
    if (window.isDestroyed() || !options.rememberPosition()) return
    // A transfer window can collapse while the write is pending.
    const { x, y } = window.getBounds()
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try { preferences().set(key, { x, y }) }
      catch (error) { console.error(`Could not save ${key} position`, error) }
    }, 150)
  })
  window.on("closed", () => clearTimeout(saveTimer))
  return window
}
