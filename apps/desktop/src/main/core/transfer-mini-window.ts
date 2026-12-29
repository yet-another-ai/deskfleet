import { app, screen, type BrowserWindow, type WebContents } from "electron"
import type { FileConflict, FileTransfer } from "@deskfleet/client/files"
import { resolveRendererEntrypoint, resolveTransferMiniUrl } from "../../shared/renderer-security.ts"
import { transferMiniChangedEvent, transferMiniEvents } from "../../shared/ipc-events.ts"
import { attachTransferMiniRenderer, getTransferMiniIpc, handleApi, senderOf, targetWebContents, type MainIpcContext } from "./ipc.ts"
import { DesktopPreferencesStore } from "./preferences-store.ts"
import { clampMiniPosition, createMiniWindow } from "./mini-window.ts"

export const TRANSFER_MINI_WIDTH = 360
export const TRANSFER_MINI_EXPANDED_HEIGHT = 272
export const TRANSFER_MINI_COLLAPSED_HEIGHT = 52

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

/**
 * A real frameless BrowserWindow for one file-transfer document. The window has
 * its own narrow preload and IPC channel and mirrors the host window's queue
 * instead of creating a second transfer manager.
 */
export function createTransferMiniController(options: {
  preferences?: DesktopPreferencesStore
  queueFor(host: WebContents): TransferMiniQueue
  /** Injected from the host's scoped DesktopIpc; defaults to the shared adapter for isolated tests. */
  transferMiniIpc?: () => MainIpcContext
  attachTransferMiniRenderer?: (window: BrowserWindow) => void
}): TransferMiniController {
  const getPreferences = () => options.preferences ?? new DesktopPreferencesStore(app.getPath("userData"))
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

  function resize(entry: MiniEntry, height: number): void {
    if (entry.window.isDestroyed()) return
    const current = entry.window.getBounds()
    const display = screen.getDisplayMatching(current)
    const next = clampMiniPosition(
      current.x,
      current.y + current.height - height,
      TRANSFER_MINI_WIDTH,
      height,
      display.workArea,
    )
    entry.window.setBounds({ x: next.x, y: next.y, width: TRANSFER_MINI_WIDTH, height }, process.platform === "darwin")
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
    const window = createMiniWindow({
      preferences: getPreferences, host, width: TRANSFER_MINI_WIDTH, height: TRANSFER_MINI_EXPANDED_HEIGHT,
      rememberPosition: () => !entry.collapsed,
    })
    const contents = window.webContents
    const entry: MiniEntry = { window, contents, host, collapsed: false }
    byHost.set(host, entry)
    byMini.set(contents, entry)
    attachRenderer(window)
    window.on("closed", () => {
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
        if (!entry.window.isDestroyed()) entry.window.destroy()
      }
      byHost.clear()
      byMini.clear()
      disposeIpc?.()
      disposeIpc = undefined
    },
  }
}
