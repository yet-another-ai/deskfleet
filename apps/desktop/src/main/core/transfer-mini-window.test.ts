import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineInvokes } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { FileTransfer } from "@deskfleet/client/files"
import { BUNDLED_TRANSFER_MINI_URL } from "../../shared/renderer-security.ts"
import { TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL, transferMiniChangedEvent, transferMiniEvents } from "../../shared/ipc-events.ts"

const { ipcMain, FakeWindow, appMock, screenMock, nativeThemeMock } = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events")
  class FakeWindow extends EventEmitter {
    static instances: FakeWindow[] = []
    static fromWebContents = () => null
    options: Record<string, unknown>
    webContents: EventEmitter & { mainFrame: { url: string } }
    bounds: { x: number; y: number; width: number; height: number }
    destroyed = false
    show = () => {}
    focus = () => {}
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
        mainFrame: { url: "http://127.0.0.1:5173/transfer-mini.html" },
        setWindowOpenHandler: () => {},
        loadURL: () => {
          queueMicrotask(() => this.emit("ready-to-show"))
          return Promise.resolve()
        },
        send: (channel: string, payload: unknown) => { contents.emit("ipc-send", channel, payload) },
        isDestroyed: () => this.destroyed,
      })
      this.webContents = contents
      FakeWindow.instances.push(this)
    }
    isDestroyed() { return this.destroyed }
    loadURL() {
      queueMicrotask(() => this.emit("ready-to-show"))
      return Promise.resolve()
    }
    getBounds() { return { ...this.bounds } }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...bounds }
      this.emit("moved")
    }
    close() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit("closed")
    }
    destroy() { this.close() }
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
}))

import { resetDesktopIpc } from "./ipc.ts"
import { createTransferMiniController, clampTransferMiniPosition, TRANSFER_MINI_COLLAPSED_HEIGHT, TRANSFER_MINI_EXPANDED_HEIGHT } from "./transfer-mini-window.ts"

let stateDir = ""
const originalRendererUrl = process.env.DESKFLEET_RENDERER_URL
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "deskfleet-mini-state-"))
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
    messageEventName: TRANSFER_MINI_IPC_CHANNEL,
    errorEventName: TRANSFER_MINI_IPC_ERROR_CHANNEL,
  }).context
  return { context, invokes: defineInvokes(context, transferMiniEvents) as unknown as Record<string, (args: unknown[]) => Promise<unknown>> }
}

function hostContents() {
  return Object.assign(new EventEmitter(), {
    mainFrame: { url: BUNDLED_TRANSFER_MINI_URL },
    destroyed: false,
    isDestroyed() { return this.destroyed },
  })
}

test("clamps the real window position inside a display work area", () => {
  expect(clampTransferMiniPosition(-100, -50, 360, 272, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 0, y: 0 })
  expect(clampTransferMiniPosition(2000, 900, 360, 272, { x: 0, y: 0, width: 1200, height: 800 })).toEqual({ x: 840, y: 528 })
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
  expect(window.show).toBeDefined()
  const mini = connectMini(window.webContents)
  const changed: FileTransfer[][] = []
  mini.context.on(transferMiniChangedEvent, event => { changed.push((event as { body: FileTransfer[] }).body) })

  await expect(mini.invokes.transfers!([])).resolves.toEqual([transfer])
  await mini.invokes.cancel!(["transfer-1"])
  expect(queue.cancel).toHaveBeenCalledWith("transfer-1")
  await mini.invokes.retry!(["transfer-1", "rename"])
  expect(queue.retry).toHaveBeenCalledWith("transfer-1", "rename")
  await expect(mini.invokes.cancel!(["bad\0id"])).rejects.toThrow("Invalid transfer identifier")

  controller.publish(host, [transfer])
  await vi.waitFor(() => expect(changed).toHaveLength(1))

  await mini.invokes.setCollapsed!([true])
  expect(window.getBounds().height).toBe(TRANSFER_MINI_COLLAPSED_HEIGHT)
  await mini.invokes.setCollapsed!([false])
  expect(window.getBounds().height).toBe(TRANSFER_MINI_EXPANDED_HEIGHT)

  await mini.invokes.close!([])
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
  window.setBounds({ ...window.getBounds(), x: 140, y: 160 })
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
