import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRendererIpc, invokeApi, onEvent } from "../../renderer/src/ipc.ts"
import { createRendererBridge } from "../../preload/bridge.ts"
import type { FileTransfer } from "@deskfleet/client/files"
import { BUNDLED_TRANSFER_MINI_URL, MAIN_IPC_CHANNEL } from "../../shared/renderer-security.ts"
import { TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL, transferMiniChangedEvent, transferMiniEvents } from "../../shared/ipc-events.ts"
import { createTransferMiniController, TRANSFER_MINI_COLLAPSED_HEIGHT, TRANSFER_MINI_EXPANDED_HEIGHT } from "./transfer-mini-window.ts"
import { clampMiniPosition } from "./mini-window.ts"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import type { RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { BUNDLED_REMOTE_CONTROL_MINI_URL } from "../../shared/renderer-security.ts"
import {
  REMOTE_CONTROL_MINI_IPC_CHANNEL,
  REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
  remoteControlMiniChangedEvent,
  remoteControlMiniEvents,
} from "../../shared/ipc-events.ts"

const { ipcMain, ipcRenderer, FakeWindow, appMock, screenMock, nativeThemeMock } = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events")
  const ipcMain = new EventEmitter()
  const ipcRenderer = Object.assign(new EventEmitter(), { send(channel: string, payload: unknown) {
    const sender = FakeWindow.instances.at(-1)!.webContents
    ipcMain.emit(channel, { sender, senderFrame: sender.mainFrame }, payload)
  } })
  class FakeWindow extends EventEmitter {
    static instances: FakeWindow[] = []
    static fromWebContents = () => null
    options: Record<string, unknown>
    webContents: EventEmitter & { mainFrame: { url: string }; setWindowOpenHandler: () => void; send: (channel: string, payload: unknown) => void; isDestroyed: () => boolean }
    bounds: { x: number; y: number; width: number; height: number }
    destroyed = false
    show = vi.fn()
    focus = vi.fn()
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
        mainFrame: { url: options.focusable ? BUNDLED_TRANSFER_MINI_URL : BUNDLED_REMOTE_CONTROL_MINI_URL },
        setWindowOpenHandler: () => {},
        send: (channel: string, payload: unknown) => { ipcRenderer.emit(channel, { sender: contents }, payload) },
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
    ipcMain, ipcRenderer,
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
  ipcMain, ipcRenderer,
  nativeTheme: nativeThemeMock,
  screen: screenMock,
  shell: {},
}))

import { resetDesktopIpc } from "./ipc.ts"
import {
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
  ipcRenderer.removeAllListeners()
  rmSync(stateDir, { recursive: true, force: true })
  if (originalRendererUrl === undefined) delete process.env.DESKFLEET_RENDERER_URL
  else process.env.DESKFLEET_RENDERER_URL = originalRendererUrl
})

function connectMini(channel: string, error: string) {
  const bridge = createRendererBridge(channel, error)
  return createRendererIpc(bridge, channel, error).context
}

test("the mini preload only forwards its own channel pair and strips the privileged sender", () => {
  const bridge = createRendererBridge(TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL)
  expect(() => bridge.send(MAIN_IPC_CHANNEL, {})).toThrow("Disallowed IPC channel")
  expect(() => bridge.on(REMOTE_CONTROL_MINI_IPC_CHANNEL, vi.fn())).toThrow("Disallowed IPC channel")
  const receive = vi.fn()
  const off = bridge.on(TRANSFER_MINI_IPC_ERROR_CHANNEL, receive)
  ipcRenderer.emit(TRANSFER_MINI_IPC_ERROR_CHANNEL, { sender: {} }, "error")
  off()
  ipcRenderer.emit(TRANSFER_MINI_IPC_ERROR_CHANNEL, { sender: {} }, "after detach")
  expect(receive).toHaveBeenCalledExactlyOnceWith({}, "error")
})

const alice: ActiveDesktopController = {
  peerId: "peer-1", teamId: "team-1", userId: "user-1", deviceId: "device-1", expiresAt: "2026-12-17T00:00:00.000Z",
}
const bob: ActiveDesktopController = {
  peerId: "peer-2", teamId: "team-1", userId: "user-2", deviceId: "device-2", expiresAt: "2026-12-17T00:00:00.000Z",
}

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

  const context = connectMini(REMOTE_CONTROL_MINI_IPC_CHANNEL, REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL)
  const api = invokeApi(context, remoteControlMiniEvents)
  await vi.waitFor(async () => {
    const state = await api.state()
    expect(state).toEqual({
      controllers: [{ peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" }],
    })
  })
  const changed: RemoteControlMiniState[] = []
  onEvent(context, remoteControlMiniChangedEvent, state => changed.push(state))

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
  const context = connectMini(REMOTE_CONTROL_MINI_IPC_CHANNEL, REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL)
  await expect(invokeApi(context, remoteControlMiniEvents).state()).resolves.toEqual({
    controllers: [{ peerId: "peer-1", userId: "user-1" }],
  })
  controller.close()
})

function hostContents() {
  return Object.assign(new EventEmitter(), {
    mainFrame: { url: BUNDLED_TRANSFER_MINI_URL },
    destroyed: false,
    isDestroyed() { return this.destroyed },
  })
}

test("clamps the real window position inside a display work area", () => {
  expect(clampMiniPosition(-100, -50, 360, 272, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 0, y: 0 })
  expect(clampMiniPosition(2000, 900, 360, 272, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 840, y: 528 })
})

test("the real mini window mirrors the host queue and forwards actions", async () => {
  const transfer: FileTransfer = {
    id: "transfer-1",
    name: "assets",
    kind: "directory",
    source: { target: { kind: "local" }, path: "/source/assets" },
    destination: { target: { kind: "machine", machineId: "1", teamId: "1" }, path: "/dest/assets" },
    state: "transferring",
    transferredBytes: 16,
    totalBytes: 32,
    bytesPerSecond: 8,
  }
  const queue = {
    transfers: vi.fn(async () => [transfer]),
    cancel: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
  }
  const controller = createTransferMiniController({ queueFor: () => queue })
  const host = hostContents() as never
  await controller.open(host)
  expect(FakeWindow.instances).toHaveLength(1)
  const window = FakeWindow.instances[0]!
  await new Promise(resolve => setImmediate(resolve))
  expect(window.options.frame).toBe(false)
  expect(window.options.transparent).toBe(true)
  expect(window.options.backgroundColor).toBe("#00000000")
  expect(window.options.alwaysOnTop).toBe(true)
  expect(window.options.width).toBe(360)
  expect(window.show).toHaveBeenCalledOnce()
  const context = connectMini(TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL)
  const api = invokeApi(context, transferMiniEvents)
  const changed: FileTransfer[][] = []
  onEvent(context, transferMiniChangedEvent, transfers => changed.push(transfers))

  await expect(api.transfers()).resolves.toEqual([transfer])
  await api.cancel("transfer-1")
  expect(queue.cancel).toHaveBeenCalledWith("transfer-1")
  await api.retry("transfer-1", "rename")
  expect(queue.retry).toHaveBeenCalledWith("transfer-1", "rename")
  await expect(api.cancel("bad\0id")).rejects.toThrow("Invalid transfer identifier")

  controller.publish(host, [transfer])
  await vi.waitFor(() => expect(changed).toHaveLength(1))

  await api.setCollapsed(true)
  expect(window.getBounds().height).toBe(TRANSFER_MINI_COLLAPSED_HEIGHT)
  await api.setCollapsed(false)
  expect(window.getBounds().height).toBe(TRANSFER_MINI_EXPANDED_HEIGHT)

  await api.close()
  await vi.waitFor(() => expect(window.isDestroyed()).toBe(true))
  controller.closeForHost(host)
  controller.closeAll()
})

test("mini window restores legacy transfer-mini-window.json and persists moves to preferences.json", async () => {
  writeFileSync(join(stateDir, "transfer-mini-window.json"), JSON.stringify({ x: 80, y: 90 }))
  const queue = { transfers: vi.fn(async () => []), cancel: vi.fn(async () => {}), retry: vi.fn(async () => {}) }
  const controller = createTransferMiniController({ queueFor: () => queue })
  const host = hostContents() as never
  await controller.open(host)
  const window = FakeWindow.instances[0]!
  expect(window.getBounds()).toMatchObject({ x: 80, y: 90 })
  const context = connectMini(TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL)
  window.setBounds({ ...window.getBounds(), x: 140, y: 160 })
  await invokeApi(context, transferMiniEvents).setCollapsed(true)
  expect(window.getBounds().y).not.toBe(160)
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(JSON.parse(readFileSync(join(stateDir, "preferences.json"), "utf8"))).toEqual({
    miniWindows: { transfer: { x: 140, y: 160 } },
  })
  controller.closeAll()
})

test("closing the host document closes its mini window", async () => {
  const queue = { transfers: vi.fn(async () => []), cancel: vi.fn(async () => {}), retry: vi.fn(async () => {}) }
  const controller = createTransferMiniController({ queueFor: () => queue })
  const host = hostContents() as never
  await controller.open(host)
  const window = FakeWindow.instances[0]!
  controller.closeForHost(host)
  expect(window.isDestroyed()).toBe(true)
  controller.closeAll()
})
