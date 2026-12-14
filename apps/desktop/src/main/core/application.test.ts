import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, expect, test, vi } from "vitest"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({ ipcMain }))
import { createContainer, provide, start, stop } from "injeca"
import { desktopLifecycleSystemKey } from "../sdk/system/index.ts"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { invokeApplication } from "./application.ts"
import { mainIpcCoreKey } from "./keys.ts"

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => { await Promise.all(closers.splice(0).map(fn => fn())); resetDesktopIpc(); ipcMain.removeAllListeners() })

test("only a registered main renderer can restart, edit, or toggle DevTools", async () => {
  const lifecycle = { restart: vi.fn() } as unknown as BackgroundLifecycle
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  provide(container, desktopLifecycleSystemKey, () => lifecycle)
  invokeApplication(container)
  await start(container)
  closers.push(() => stop(container))

  let opened = false
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const openDevTools = vi.fn(() => { opened = true }), closeDevTools = vi.fn(() => { opened = false }), inspectElement = vi.fn()
  const editFns = { undo: vi.fn(), redo: vi.fn(), cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn() }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, {
    mainFrame, destroyed: false, isDestroyed() { return this.destroyed },
    isDevToolsOpened: () => opened, openDevTools, closeDevTools, inspectElement, ...editFns,
    send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) },
  })
  const makeClient = (frame: unknown = mainFrame) => {
    const c = createDesktopRendererClient({
      platform: "linux", locale: "en-US", includeCentral: false,
      send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: frame }, p) },
      on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
    }, () => {})
    closers.push(() => c.dispose())
    return c.api.application!
  }
  const appApi = makeClient(), subApi = makeClient({ url: BUNDLED_RENDERER_URL })
  const onChanged = vi.fn(); appApi.devtools!.onChanged(onChanged)

  void appApi.restart().catch(() => {})
  void appApi.edit!("paste").catch(() => {})
  await new Promise(r => setTimeout(r, 10))
  expect(lifecycle.restart).not.toHaveBeenCalled()
  expect(editFns.paste).not.toHaveBeenCalled()

  attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  void subApi.restart().catch(() => {})
  await new Promise(r => setTimeout(r, 10))
  expect(lifecycle.restart).not.toHaveBeenCalled()

  await expect(appApi.edit!("delete" as never)).rejects.toThrow("Unknown edit operation")
  for (const action of ["undo", "redo", "cut", "copy", "paste", "selectAll"] as const) {
    await appApi.edit!(action)
    expect(editFns[action]).toHaveBeenCalledOnce()
  }
  await expect(appApi.restart()).resolves.toBeUndefined()
  expect(lifecycle.restart).toHaveBeenCalledOnce()

  await expect(appApi.devtools!.toggle({ x: 210.6, y: 120.2 })).resolves.toBe(true)
  expect(openDevTools).toHaveBeenCalledWith({ mode: "detach", activate: true })
  expect(inspectElement).toHaveBeenCalledWith(211, 120)
  sender.emit("devtools-opened")
  await vi.waitFor(() => expect(onChanged).toHaveBeenLastCalledWith(true))

  await expect(appApi.devtools!.inspect!({ x: 42.4, y: 88.9 })).resolves.toBeUndefined()
  expect(openDevTools).toHaveBeenCalledTimes(1)
  expect(inspectElement).toHaveBeenLastCalledWith(42, 89)

  await expect(appApi.devtools!.toggle()).resolves.toBe(false)
  expect(closeDevTools).toHaveBeenCalledOnce()
  sender.emit("devtools-closed")
  await vi.waitFor(() => expect(onChanged).toHaveBeenLastCalledWith(false))

  sender.destroyed = true; sender.emit("destroyed")
  expect(sender.listenerCount("devtools-opened")).toBe(0)
  expect(sender.listenerCount("devtools-closed")).toBe(0)
})
