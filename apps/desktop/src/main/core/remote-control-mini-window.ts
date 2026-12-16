import { app, BrowserWindow, nativeTheme, screen, type Rectangle, type WebContents } from "electron"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import type { RemoteControlMiniState } from "@deskfleet/client/remote-control"
import {
  isRemoteControlMiniRendererUrl,
  resolveRendererEntrypoint,
  resolveRemoteControlMiniUrl,
} from "../../shared/renderer-security.ts"
import { remoteControlMiniChangedEvent, remoteControlMiniEvents } from "../../shared/ipc-events.ts"
import {
  attachRemoteControlMiniRenderer,
  getRemoteControlMiniIpc,
  handleApi,
  senderOf,
  targetWebContents,
  type MainIpcContext,
} from "./ipc.ts"
import { secureWebPreferences } from "./windows.ts"

export const REMOTE_CONTROL_MINI_WIDTH = 352
export const REMOTE_CONTROL_MINI_HEADER_HEIGHT = 28
export const REMOTE_CONTROL_MINI_ROW_HEIGHT = 44
const MAX_VISIBLE_CONTROLLERS = 4
const EDGE_MARGIN = 24

export interface ResolvedRemoteControlPerson {
  name?: string
  email?: string | null
}

export interface RemoteControlMiniController {
  update(controllers: ActiveDesktopController[]): void
  close(): void
}

export function remoteControlMiniHeight(count: number): number {
  return REMOTE_CONTROL_MINI_HEADER_HEIGHT + Math.max(1, Math.min(MAX_VISIBLE_CONTROLLERS, count)) * REMOTE_CONTROL_MINI_ROW_HEIGHT
}

/** Keeps a frameless window fully inside one display's work area. */
export function clampRemoteControlMiniPosition(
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

function statePath(): string {
  return join(app.getPath("userData"), "remote-control-mini-window.json")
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
    console.error("Could not save remote control mini window position", error)
  }
}

function initialBounds(height: number): Rectangle {
  const saved = readPosition()
  if (saved) {
    const display = screen.getDisplayNearestPoint(saved)
    const position = clampRemoteControlMiniPosition(saved.x, saved.y, REMOTE_CONTROL_MINI_WIDTH, height, display.workArea)
    return { ...position, width: REMOTE_CONTROL_MINI_WIDTH, height }
  }
  const workArea = screen.getPrimaryDisplay().workArea
  const position = clampRemoteControlMiniPosition(
    workArea.x + workArea.width - REMOTE_CONTROL_MINI_WIDTH - EDGE_MARGIN,
    workArea.y + EDGE_MARGIN,
    REMOTE_CONTROL_MINI_WIDTH,
    height,
    workArea,
  )
  return { ...position, width: REMOTE_CONTROL_MINI_WIDTH, height }
}

function personKey(controller: Pick<ActiveDesktopController, "teamId" | "userId">): string {
  return `${controller.teamId}\0${controller.userId}`
}

/**
 * A real frameless BrowserWindow that shows who is driving this computer while
 * a remote-control peer holds input. It never takes focus from the controlled
 * desktop and disappears as soon as the last controlling session ends.
 */
export function createRemoteControlMiniController(options: {
  resolvePerson?(controller: ActiveDesktopController): Promise<ResolvedRemoteControlPerson | undefined>
  /** Injected from the host's scoped IPC; defaults to the shared adapter for isolated tests. */
  remoteControlMiniIpc?: () => MainIpcContext
  attachRenderer?: (window: BrowserWindow) => void
} = {}): RemoteControlMiniController {
  const getIpc = options.remoteControlMiniIpc ?? getRemoteControlMiniIpc
  const attachRenderer = options.attachRenderer ?? attachRemoteControlMiniRenderer
  const people = new Map<string, ResolvedRemoteControlPerson>()
  const resolving = new Set<string>()
  let active: ActiveDesktopController[] = []
  let entry: { window: BrowserWindow; contents: WebContents; saveTimer?: NodeJS.Timeout } | undefined
  let disposeIpc: (() => void) | undefined

  function currentState(): RemoteControlMiniState {
    return {
      controllers: active.map(controller => {
        const person = people.get(personKey(controller))
        return {
          peerId: controller.peerId,
          userId: controller.userId,
          ...(person?.name ? { name: person.name } : {}),
          ...(person && person.email !== undefined ? { email: person.email } : {}),
        }
      }),
    }
  }

  function publish(): void {
    if (!entry || entry.window.isDestroyed()) return
    void getIpc().emit(remoteControlMiniChangedEvent, currentState(), targetWebContents(entry.contents))
  }

  function ensureIpc(): void {
    if (disposeIpc) return
    disposeIpc = handleApi(getIpc(), remoteControlMiniEvents, {
      state: () => {
        if (!entry || senderOf() !== entry.contents) throw new Error("Remote control indicator is unavailable")
        return currentState()
      },
    })
  }

  function scheduleSave(current: NonNullable<typeof entry>): void {
    if (current.saveTimer) clearTimeout(current.saveTimer)
    current.saveTimer = setTimeout(() => {
      current.saveTimer = undefined
      if (current.window.isDestroyed()) return
      const bounds = current.window.getBounds()
      writePosition({ x: bounds.x, y: bounds.y })
    }, 150)
  }

  function resize(count: number): void {
    if (!entry || entry.window.isDestroyed()) return
    const current = entry.window.getBounds()
    const height = remoteControlMiniHeight(count)
    if (current.height === height) return
    const display = screen.getDisplayMatching(current)
    const next = clampRemoteControlMiniPosition(current.x, current.y, REMOTE_CONTROL_MINI_WIDTH, height, display.workArea)
    entry.window.setBounds({ x: next.x, y: next.y, width: REMOTE_CONTROL_MINI_WIDTH, height }, process.platform === "darwin")
  }

  function closeWindow(): void {
    const current = entry
    if (!current) return
    entry = undefined
    if (current.saveTimer) clearTimeout(current.saveTimer)
    disposeIpc?.()
    disposeIpc = undefined
    if (!current.window.isDestroyed()) current.window.destroy()
  }

  function ensureWindow(): void {
    if (entry && !entry.window.isDestroyed()) return
    ensureIpc()
    const bounds = initialBounds(remoteControlMiniHeight(active.length))
    const window = new BrowserWindow({
      ...bounds,
      title: "DeskFleet Remote Control",
      show: false,
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // A passive status surface must never steal keyboard focus from the remote controller.
      focusable: false,
      hasShadow: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#17191f" : "#fbfbfd",
      webPreferences: secureWebPreferences(join(import.meta.dirname, "../preload-remote-control-mini/index.cjs")),
    })
    const contents = window.webContents
    const current: NonNullable<typeof entry> = { window, contents }
    entry = current
    attachRenderer(window)
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("will-navigate", (event, target) => {
      if (!isRemoteControlMiniRendererUrl(target)) event.preventDefault()
    })
    contents.on("did-finish-load", () => {
      if (entry !== current) return
      publish()
    })
    window.on("moved", () => {
      if (entry !== current || window.isDestroyed()) return
      scheduleSave(current)
    })
    window.on("closed", () => {
      if (entry === current) {
        entry = undefined
        disposeIpc?.()
        disposeIpc = undefined
      }
      if (current.saveTimer) clearTimeout(current.saveTimer)
    })
    window.once("ready-to-show", () => {
      if (entry !== current || window.isDestroyed() || !active.length) return
      window.showInactive()
    })
    const entrypoint = resolveRendererEntrypoint(app.isPackaged, process.env.DESKFLEET_RENDERER_URL)
    void window.loadURL(resolveRemoteControlMiniUrl(entrypoint)).catch(error => {
      if (!window.isDestroyed()) console.error("Could not load remote control mini window", error)
    })
  }

  function resolvePeople(controllers: ActiveDesktopController[]): void {
    if (!options.resolvePerson) return
    for (const controller of controllers) {
      const key = personKey(controller)
      if (people.has(key) || resolving.has(key)) continue
      resolving.add(key)
      void options.resolvePerson(controller).then(person => {
        if (person) people.set(key, person)
      }).catch(() => {}).finally(() => {
        resolving.delete(key)
        if (active.some(value => personKey(value) === key)) publish()
      })
    }
  }

  return {
    update(controllers) {
      const next = controllers.map(controller => ({
        peerId: controller.peerId,
        teamId: controller.teamId,
        userId: controller.userId,
        deviceId: controller.deviceId,
        expiresAt: controller.expiresAt,
      }))
      const changed = JSON.stringify(next) !== JSON.stringify(active)
      active = next
      if (!active.length) {
        closeWindow()
        return
      }
      ensureWindow()
      if (changed) resize(active.length)
      resolvePeople(active)
      publish()
    },
    close() {
      active = []
      closeWindow()
      disposeIpc?.()
      disposeIpc = undefined
    },
  }
}
