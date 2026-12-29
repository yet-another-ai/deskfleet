import { app, screen, type BrowserWindow, type WebContents } from "electron"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import type { RemoteControlMiniState } from "@deskfleet/client/remote-control"
import {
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
import { DesktopPreferencesStore } from "./preferences-store.ts"
import { clampMiniPosition, createMiniWindow } from "./mini-window.ts"

export const REMOTE_CONTROL_MINI_WIDTH = 352
export const REMOTE_CONTROL_MINI_HEADER_HEIGHT = 28
export const REMOTE_CONTROL_MINI_ROW_HEIGHT = 44
const MAX_VISIBLE_CONTROLLERS = 4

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

function personKey(controller: Pick<ActiveDesktopController, "teamId" | "userId">): string {
  return `${controller.teamId}\0${controller.userId}`
}

/**
 * A real frameless BrowserWindow that shows who is driving this computer while
 * a remote-control peer holds input. It never takes focus from the controlled
 * desktop and disappears as soon as the last controlling session ends.
 */
export function createRemoteControlMiniController(options: {
  preferences?: DesktopPreferencesStore
  resolvePerson?(controller: ActiveDesktopController): Promise<ResolvedRemoteControlPerson | undefined>
  /** Injected from the host's scoped IPC; defaults to the shared adapter for isolated tests. */
  remoteControlMiniIpc?: () => MainIpcContext
  attachRenderer?: (window: BrowserWindow) => void
} = {}): RemoteControlMiniController {
  const getPreferences = () => options.preferences ?? new DesktopPreferencesStore(app.getPath("userData"))
  const getIpc = options.remoteControlMiniIpc ?? getRemoteControlMiniIpc
  const attachRenderer = options.attachRenderer ?? attachRemoteControlMiniRenderer
  const people = new Map<string, ResolvedRemoteControlPerson>()
  const resolving = new Set<string>()
  let active: ActiveDesktopController[] = []
  let entry: { window: BrowserWindow; contents: WebContents } | undefined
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

  function resize(count: number): void {
    if (!entry || entry.window.isDestroyed()) return
    const current = entry.window.getBounds()
    const height = remoteControlMiniHeight(count)
    if (current.height === height) return
    const display = screen.getDisplayMatching(current)
    const next = clampMiniPosition(current.x, current.y, REMOTE_CONTROL_MINI_WIDTH, height, display.workArea)
    entry.window.setBounds({ x: next.x, y: next.y, width: REMOTE_CONTROL_MINI_WIDTH, height }, process.platform === "darwin")
  }

  function closeWindow(): void {
    const current = entry
    if (!current) return
    entry = undefined
    disposeIpc?.()
    disposeIpc = undefined
    if (!current.window.isDestroyed()) current.window.destroy()
  }

  function ensureWindow(): void {
    if (entry && !entry.window.isDestroyed()) return
    ensureIpc()
    const window = createMiniWindow({
      preferences: getPreferences, width: REMOTE_CONTROL_MINI_WIDTH, height: remoteControlMiniHeight(active.length),
      rememberPosition: () => entry?.window === window,
    })
    const contents = window.webContents
    const current: NonNullable<typeof entry> = { window, contents }
    entry = current
    attachRenderer(window)
    contents.on("did-finish-load", () => {
      if (entry !== current) return
      publish()
    })
    window.on("closed", () => {
      if (entry === current) {
        entry = undefined
        disposeIpc?.()
        disposeIpc = undefined
      }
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
