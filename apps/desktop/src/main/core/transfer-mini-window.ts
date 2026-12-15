import { app, BrowserWindow, nativeTheme, screen, type Rectangle, type WebContents } from "electron"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { FileConflict, FileTransfer } from "@deskfleet/client/files"
import { isTransferMiniRendererUrl, resolveRendererEntrypoint, resolveTransferMiniUrl } from "../../shared/renderer-security.ts"
import { transferMiniChangedEvent, transferMiniEvents } from "../../shared/ipc-events.ts"
import { attachTransferMiniRenderer, getTransferMiniIpc, handleApi, senderOf, targetWebContents, type MainIpcContext } from "./ipc.ts"
import { secureWebPreferences } from "./windows.ts"

export const TRANSFER_MINI_WIDTH = 360
export const TRANSFER_MINI_EXPANDED_HEIGHT = 272
export const TRANSFER_MINI_COLLAPSED_HEIGHT = 52
const EDGE_MARGIN = 24

export interface TransferMiniQueue {
  transfers(): Promise<FileTransfer[]>
  cancel(id: string): Promise<void>
  retry(id: string, conflict?: FileConflict): Promise<void>
}

export interface TransferMiniController {
  open(host: WebContents): Promise<void>
  publish(host: WebContents, transfers: FileTransfer[]): void
  closeForHost(host: WebContents): void
  closeAll(): void
}

interface MiniEntry {
  window: BrowserWindow
  contents: WebContents
  host: WebContents
  collapsed: boolean
  expanded: Rectangle
  saveTimer?: NodeJS.Timeout
}

/** Keeps a frameless window fully inside one display's work area. */
export function clampTransferMiniPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  workArea: Rectangle,
): { x: number; y: number } {
  return {
    x: Math.max(workArea.x, Math.min(x, Math.max(workArea.x, workArea.x + workArea.width - width))),
    y: Math.max(workArea.y, Math.min(y, Math.max(workArea.y, workArea.y + workArea.height - height))),
  }
}

function validIdentifier(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 32768 || value.includes("\0")) {
    throw new Error("Invalid transfer identifier")
  }
  return value
}

function validConflict(value: unknown): FileConflict | undefined {
  if (value === undefined) return undefined
  if (value === "ask" || value === "replace" || value === "rename" || value === "skip") return value
  throw new Error("Invalid conflict action")
}

function statePath(): string {
  return join(app.getPath("userData"), "transfer-mini-window.json")
}

function readPosition(): { x: number; y: number } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as { x?: unknown; y?: unknown }
    if (typeof parsed.x === "number" && Number.isFinite(parsed.x) && typeof parsed.y === "number" && Number.isFinite(parsed.y)) {
      return { x: parsed.x, y: parsed.y }
    }
  } catch { /* First run or an unreadable file falls back to the default corner. */ }
  return undefined
}

function writePosition(position: { x: number; y: number }): void {
  try {
    mkdirSync(dirname(statePath()), { recursive: true })
    writeFileSync(statePath(), JSON.stringify(position))
  } catch (error) {
    console.error("Could not save transfer mini window position", error)
  }
}

function initialBounds(host: WebContents): Rectangle {
  const saved = readPosition()
  if (saved) {
    const display = screen.getDisplayNearestPoint(saved)
    const position = clampTransferMiniPosition(saved.x, saved.y, TRANSFER_MINI_WIDTH, TRANSFER_MINI_EXPANDED_HEIGHT, display.workArea)
    return { ...position, width: TRANSFER_MINI_WIDTH, height: TRANSFER_MINI_EXPANDED_HEIGHT }
  }
  const hostWindow = BrowserWindow.fromWebContents(host)
  const reference = hostWindow && !hostWindow.isDestroyed()
    ? hostWindow.getBounds()
    : screen.getPrimaryDisplay().workArea
  const display = screen.getDisplayMatching(reference)
  const position = clampTransferMiniPosition(
    reference.x + reference.width - TRANSFER_MINI_WIDTH - EDGE_MARGIN,
    reference.y + reference.height - TRANSFER_MINI_EXPANDED_HEIGHT - EDGE_MARGIN,
    TRANSFER_MINI_WIDTH,
    TRANSFER_MINI_EXPANDED_HEIGHT,
    display.workArea,
  )
  return { ...position, width: TRANSFER_MINI_WIDTH, height: TRANSFER_MINI_EXPANDED_HEIGHT }
}

/**
 * A real frameless BrowserWindow for one file-transfer document. The window has
 * its own narrow preload and IPC channel and mirrors the host window's queue
 * instead of creating a second transfer manager.
 */
export function createTransferMiniController(options: {
  queueFor(host: WebContents): TransferMiniQueue
  /** Injected from the host's scoped DesktopIpc; defaults to the shared adapter for isolated tests. */
  transferMiniIpc?: () => MainIpcContext
  attachTransferMiniRenderer?: (window: BrowserWindow) => void
}): TransferMiniController {
  const byHost = new Map<WebContents, MiniEntry>()
  const byMini = new Map<WebContents, MiniEntry>()
  const getIpc = options.transferMiniIpc ?? getTransferMiniIpc
  const attachRenderer = options.attachTransferMiniRenderer ?? attachTransferMiniRenderer

  const entryForSender = (): MiniEntry => {
    const entry = byMini.get(senderOf())
    if (!entry || entry.window.isDestroyed()) throw new Error("Transfer mini window is unavailable")
    return entry
  }
  const queueForEntry = (entry: MiniEntry): TransferMiniQueue => options.queueFor(entry.host)

  let disposeIpc: (() => void) | undefined
  function ensureIpc(): void {
    if (disposeIpc) return
    disposeIpc = handleApi(getIpc(), transferMiniEvents, {
      transfers: () => queueForEntry(entryForSender()).transfers(),
      cancel: id => queueForEntry(entryForSender()).cancel(validIdentifier(id)),
      retry: (id, conflict) => queueForEntry(entryForSender()).retry(validIdentifier(id), validConflict(conflict)),
      setCollapsed: (collapsed) => {
        if (typeof collapsed !== "boolean") throw new Error("Invalid collapse state")
        setCollapsed(entryForSender(), collapsed)
      },
      close: () => {
        const entry = entryForSender()
        // Let the invoke response settle before the sender document is destroyed.
        setImmediate(() => { if (!entry.window.isDestroyed()) entry.window.close() })
      },
    })
  }

  function scheduleSave(entry: MiniEntry): void {
    if (entry.saveTimer) clearTimeout(entry.saveTimer)
    entry.saveTimer = setTimeout(() => {
      entry.saveTimer = undefined
      if (entry.window.isDestroyed()) return
      const bounds = entry.window.getBounds()
      entry.expanded = { ...entry.expanded, x: bounds.x, y: bounds.y }
      writePosition({ x: entry.expanded.x, y: entry.expanded.y })
    }, 150)
  }

  function resize(entry: MiniEntry, height: number): void {
    if (entry.window.isDestroyed()) return
    const current = entry.window.getBounds()
    const display = screen.getDisplayMatching(current)
    const next = clampTransferMiniPosition(
      current.x,
      current.y + current.height - height,
      TRANSFER_MINI_WIDTH,
      height,
      display.workArea,
    )
    entry.window.setBounds({ x: next.x, y: next.y, width: TRANSFER_MINI_WIDTH, height }, process.platform === "darwin")
    if (!entry.collapsed) entry.expanded = { x: next.x, y: next.y, width: TRANSFER_MINI_WIDTH, height }
  }

  function setCollapsed(entry: MiniEntry, collapsed: boolean): void {
    if (entry.collapsed === collapsed) return
    entry.collapsed = collapsed
    resize(entry, collapsed ? TRANSFER_MINI_COLLAPSED_HEIGHT : TRANSFER_MINI_EXPANDED_HEIGHT)
  }

  async function open(host: WebContents): Promise<void> {
    if (host.isDestroyed()) throw new Error("File transfer window has closed")
    const existing = byHost.get(host)
    if (existing && !existing.window.isDestroyed()) {
      if (existing.collapsed) setCollapsed(existing, false)
      existing.window.show()
      existing.window.focus()
      return
    }
    ensureIpc()
    const bounds = initialBounds(host)
    const window = new BrowserWindow({
      ...bounds,
      title: "DeskFleet Transfers",
      show: false,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#17191f" : "#fbfbfd",
      webPreferences: secureWebPreferences(join(import.meta.dirname, "../preload-mini/index.cjs")),
    })
    const contents = window.webContents
    const entry: MiniEntry = { window, contents, host, collapsed: false, expanded: bounds }
    byHost.set(host, entry)
    byMini.set(contents, entry)
    attachRenderer(window)
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("will-navigate", (event, target) => {
      if (!isTransferMiniRendererUrl(target)) event.preventDefault()
    })
    window.on("moved", () => {
      if (entry.collapsed || window.isDestroyed()) return
      const moved = window.getBounds()
      entry.expanded = { ...entry.expanded, x: moved.x, y: moved.y }
      scheduleSave(entry)
    })
    window.on("closed", () => {
      if (entry.saveTimer) clearTimeout(entry.saveTimer)
      if (byHost.get(host) === entry) byHost.delete(host)
      byMini.delete(contents)
    })
    window.once("ready-to-show", () => {
      if (window.isDestroyed()) return
      window.show()
      window.focus()
    })
    const entrypoint = resolveRendererEntrypoint(app.isPackaged, process.env.DESKFLEET_RENDERER_URL)
    void window.loadURL(resolveTransferMiniUrl(entrypoint)).catch(error => {
      if (!window.isDestroyed()) console.error("Could not load transfer mini window", error)
    })
  }

  function publish(host: WebContents, transfers: FileTransfer[]): void {
    const entry = byHost.get(host)
    if (!entry || entry.window.isDestroyed()) return
    void getIpc().emit(transferMiniChangedEvent, transfers, targetWebContents(entry.contents))
  }

  function closeForHost(host: WebContents): void {
    const entry = byHost.get(host)
    if (!entry) return
    byHost.delete(host)
    byMini.delete(entry.contents)
    if (!entry.window.isDestroyed()) entry.window.close()
  }

  return {
    open,
    publish,
    closeForHost,
    closeAll() {
      for (const entry of [...byHost.values()]) {
        if (entry.saveTimer) clearTimeout(entry.saveTimer)
        if (!entry.window.isDestroyed()) entry.window.destroy()
      }
      byHost.clear()
      byMini.clear()
      disposeIpc?.()
      disposeIpc = undefined
    },
  }
}
