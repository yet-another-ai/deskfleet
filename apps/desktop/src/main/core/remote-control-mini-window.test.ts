import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineInvokes } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import type { RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { BUNDLED_REMOTE_CONTROL_MINI_URL } from "../../shared/renderer-security.ts"
import {
  REMOTE_CONTROL_MINI_IPC_CHANNEL,
  REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
  remoteControlMiniChangedEvent,
  remoteControlMiniEvents,
} from "../../shared/ipc-events.ts"

const { ipcMain, FakeWindow, appMock, screenMock, nativeThemeMock } = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events")
  class FakeWindow extends EventEmitter {
    static instances: FakeWindow[] = []
    static fromWebContents = () => null
    options: Record<string, unknown>
    webContents: EventEmitter & { mainFrame: { url: string }; setWindowOpenHandler: () => void; send: (channel: string, payload: unknown) => void; isDestroyed: () => boolean }
    bounds: { x: number; y: number; width: number; height: number }
    destroyed = false
    shownInactive = 0
    loadUrl = ""
    constructor(options: Record<string, unknown>) {
      super()
      this.options = options
      this.bounds = {
        x: options.x as number,
        y: options.y as number,
        width: options.width as number,
        height: options.height as number,
      }
      const contents = Object.assign(new EventEmitter(), {
        mainFrame: { url: BUNDLED_REMOTE_CONTROL_MINI_URL },
        setWindowOpenHandler: () => {},
        send: (channel: string, payload: unknown) => { contents.emit("ipc-send", channel, payload) },
        isDestroyed: () => this.destroyed,
      })
      this.webContents = contents
      FakeWindow.instances.push(this)
    }
    isDestroyed() { return this.destroyed }
    loadURL(url: string) {
      this.loadUrl = url
      queueMicrotask(() => {
        this.webContents.emit("did-finish-load")
        this.emit("ready-to-show")
      })
      return Promise.resolve()
    }
    showInactive() { this.shownInactive++ }
    getBounds() { return { ...this.bounds } }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...bounds }
      this.emit("moved")
    }
    close() { this.destroy() }
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit("closed")
    }
  }
  return {
    ipcMain: new EventEmitter(),
    FakeWindow,
    appMock: {
      isPackaged: false,
      getPath: (_name?: string): string => "",
      getPreferredSystemLanguages: () => ["en-US"],
    },
    screenMock: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
    },
    nativeThemeMock: { shouldUseDarkColors: false },
  }
})

vi.mock("electron", () => ({
  app: appMock,
  BrowserWindow: FakeWindow,
  ipcMain,
  nativeTheme: nativeThemeMock,
  screen: screenMock,
  shell: {},
}))

import { resetDesktopIpc } from "./ipc.ts"
import {
  clampRemoteControlMiniPosition,
  createRemoteControlMiniController,
  REMOTE_CONTROL_MINI_HEADER_HEIGHT,
  REMOTE_CONTROL_MINI_ROW_HEIGHT,
  REMOTE_CONTROL_MINI_WIDTH,
  remoteControlMiniHeight,
} from "./remote-control-mini-window.ts"

let stateDir = ""
const originalRendererUrl = process.env.DESKFLEET_RENDERER_URL
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "deskfleet-remote-mini-"))
  appMock.getPath = () => stateDir
  process.env.DESKFLEET_RENDERER_URL = "http://127.0.0.1:5173/"
  FakeWindow.instances.length = 0
})
afterEach(() => {
  resetDesktopIpc()
  ipcMain.removeAllListeners()
  rmSync(stateDir, { recursive: true, force: true })
  if (originalRendererUrl === undefined) delete process.env.DESKFLEET_RENDERER_URL
  else process.env.DESKFLEET_RENDERER_URL = originalRendererUrl
})

function connectMini(contents: EventEmitter & { mainFrame: unknown }) {
  const disposers = new Map<unknown, () => void>()
  const bridge = {
    platform: "linux",
    locale: "en-US",
    send(channel: string, payload: unknown) {
      ipcMain.emit(channel, { sender: contents, senderFrame: contents.mainFrame }, payload)
    },
    on(channel: string, listener: (event: unknown, payload: unknown) => void) {
      const handler = (eventChannel: string, payload: unknown) => {
        if (eventChannel === channel) listener({}, payload)
      }
      contents.on("ipc-send", handler)
      return () => { contents.off("ipc-send", handler) }
    },
  }
  const ipc: ElectronIpcRendererLike = {
    on(channel, listener) {
      const off = bridge.on(channel, (event, payload) => listener(event as never, payload))
      disposers.set(listener, off)
      return off
    },
    removeListener(_channel, listener) {
      disposers.get(listener)?.()
      disposers.delete(listener)
    },
    send(channel, ...args) { bridge.send(channel, args[0]) },
  }
  const context = createContext(ipc, {
    messageEventName: REMOTE_CONTROL_MINI_IPC_CHANNEL,
    errorEventName: REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
  }).context
  return { context, invokes: defineInvokes(context, remoteControlMiniEvents) as unknown as Record<string, (args: unknown[]) => Promise<unknown>> }
}

const alice: ActiveDesktopController = {
  peerId: "peer-1", teamId: "team-1", userId: "user-1", deviceId: "device-1", expiresAt: "2026-12-17T00:00:00.000Z",
}
const bob: ActiveDesktopController = {
  peerId: "peer-2", teamId: "team-1", userId: "user-2", deviceId: "device-2", expiresAt: "2026-12-17T00:00:00.000Z",
}

test("clamps the indicator inside a display work area", () => {
  expect(clampRemoteControlMiniPosition(-100, -50, 352, 72, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 0, y: 0 })
  expect(clampRemoteControlMiniPosition(2000, 900, 352, 72, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 848, y: 728 })
})

test("the real indicator window shows controller identity, resizes, and closes with control", async () => {
  const resolvePerson = vi.fn(async (controller: ActiveDesktopController) => controller.userId === "user-1"
    ? { name: "Ada Lovelace", email: "ada@example.test" }
    : { name: "Grace Hopper" })
  const controller = createRemoteControlMiniController({ resolvePerson })
  controller.update([alice])
  expect(FakeWindow.instances).toHaveLength(1)
  const window = FakeWindow.instances[0]!
  await vi.waitFor(() => expect(window.shownInactive).toBe(1))
  expect(window.options.frame).toBe(false)
  expect(window.options.transparent).toBe(true)
  expect(window.options.backgroundColor).toBe("#00000000")
  expect(window.options.alwaysOnTop).toBe(true)
  expect(window.options.focusable).toBe(false)
  expect(window.options.skipTaskbar).toBe(true)
  expect(window.options.width).toBe(REMOTE_CONTROL_MINI_WIDTH)
  expect(window.options.height).toBe(remoteControlMiniHeight(1))
  expect(window.loadUrl).toBe("http://127.0.0.1:5173/remote-control-mini.html")
  expect(window.webContents.mainFrame.url).toBe(BUNDLED_REMOTE_CONTROL_MINI_URL)
  expect((window.options.webPreferences as Record<string, unknown>).sandbox).toBe(true)
  expect(String((window.options.webPreferences as Record<string, unknown>).preload)).toContain("preload-remote-control-mini")

  await vi.waitFor(async () => {
    const mini = connectMini(window.webContents)
    const state = await mini.invokes.state!([]) as RemoteControlMiniState
    expect(state).toEqual({
      controllers: [{ peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" }],
    })
  })
  const mini = connectMini(window.webContents)
  const changed: RemoteControlMiniState[] = []
  mini.context.on(remoteControlMiniChangedEvent, event => { changed.push((event as { body: RemoteControlMiniState }).body) })

  controller.update([alice, bob])
  await vi.waitFor(() => expect(window.getBounds().height).toBe(REMOTE_CONTROL_MINI_HEADER_HEIGHT + 2 * REMOTE_CONTROL_MINI_ROW_HEIGHT))
  await vi.waitFor(() => expect(changed.at(-1)?.controllers.map(value => value.name)).toEqual(["Ada Lovelace", "Grace Hopper"]))

  window.setBounds({ ...window.getBounds(), x: 100, y: 120 })
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(JSON.parse(readFileSync(join(stateDir, "preferences.json"), "utf8"))).toEqual({
    miniWindows: { remoteControl: { x: 100, y: 120 } },
  })

  controller.update([])
  expect(window.isDestroyed()).toBe(true)
  controller.update([alice])
  expect(FakeWindow.instances).toHaveLength(2)
  controller.close()
  expect(FakeWindow.instances[1]!.isDestroyed()).toBe(true)
})

test("the indicator still appears immediately when resolving the person fails", async () => {
  const controller = createRemoteControlMiniController({ resolvePerson: async () => { throw new Error("offline") } })
  controller.update([alice])
  const window = FakeWindow.instances[0]!
  await vi.waitFor(() => expect(window.shownInactive).toBe(1))
  const mini = connectMini(window.webContents)
  await expect(mini.invokes.state!([])).resolves.toEqual({
    controllers: [{ peerId: "peer-1", userId: "user-1" }],
  })
  controller.close()
})
