import { EventEmitter } from "node:events"
import type { BrowserWindow, IpcMainInvokeEvent } from "electron"
import { beforeEach, expect, test, vi } from "vitest"
import type { BackgroundLifecycle } from "./lifecycle.ts"

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }))
vi.mock("electron", () => ({ ipcMain: { handle } }))
import { APPLICATION_DEVTOOLS_CHANGED_EVENT, APPLICATION_DEVTOOLS_CHANNEL, APPLICATION_EDIT_CHANNEL, APPLICATION_RESTART_CHANNEL } from "@deskfleet/client/application"
import { BUNDLED_RENDERER_URL } from "../shared/renderer-security.ts"
import { attachApplication, installApplication } from "./application.ts"

beforeEach(() => vi.clearAllMocks())

test("only a registered main renderer can restart the application or toggle DevTools", () => {
  const lifecycle = { restart: vi.fn() } as unknown as BackgroundLifecycle
  installApplication(lifecycle)
  const restart = handle.mock.calls.find(([ch]) => ch === APPLICATION_RESTART_CHANNEL)![1] as (e: IpcMainInvokeEvent) => void
  const edit = handle.mock.calls.find(([ch]) => ch === APPLICATION_EDIT_CHANNEL)![1] as (e: IpcMainInvokeEvent, action: unknown) => void
  const devtools = handle.mock.calls.find(([ch]) => ch === APPLICATION_DEVTOOLS_CHANNEL)![1] as (e: IpcMainInvokeEvent, m: unknown, arg?: unknown) => boolean

  let opened = false
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const send = vi.fn(), openDevTools = vi.fn(() => { opened = true }), closeDevTools = vi.fn(() => { opened = false }), inspectElement = vi.fn()
  const editFns = { undo: vi.fn(), redo: vi.fn(), cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn() }
  const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false, isDevToolsOpened: () => opened, openDevTools, closeDevTools, inspectElement, send, ...editFns })
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent

  expect(() => restart(event)).toThrow("restricted")
  expect(() => edit(event, "paste")).toThrow("restricted")
  expect(() => devtools(event, "isOpen")).toThrow("restricted")

  attachApplication({ webContents: sender } as unknown as BrowserWindow)
  expect(() => restart({ ...event, senderFrame: { ...mainFrame } } as IpcMainInvokeEvent)).toThrow("restricted")
  expect(() => edit(event, "delete")).toThrow("Unknown edit operation")
  for (const action of ["undo", "redo", "cut", "copy", "paste", "selectAll"] as const) {
    edit(event, action)
    expect(editFns[action]).toHaveBeenCalledOnce()
  }
  expect(restart(event)).toBeUndefined()
  expect(lifecycle.restart).toHaveBeenCalledOnce()

  expect(devtools(event, "toggle", { x: 210.6, y: 120.2 })).toBe(true)
  expect(openDevTools).toHaveBeenCalledWith({ mode: "detach", activate: true })
  expect(inspectElement).toHaveBeenCalledWith(211, 120)
  sender.emit("devtools-opened")
  expect(send).toHaveBeenLastCalledWith(APPLICATION_DEVTOOLS_CHANGED_EVENT, true)

  expect(devtools(event, "inspect", { x: 42.4, y: 88.9 })).toBe(true)
  expect(openDevTools).toHaveBeenCalledTimes(1)
  expect(inspectElement).toHaveBeenLastCalledWith(42, 89)

  expect(devtools(event, "toggle")).toBe(false)
  expect(closeDevTools).toHaveBeenCalledOnce()
  sender.emit("devtools-closed")
  expect(send).toHaveBeenLastCalledWith(APPLICATION_DEVTOOLS_CHANGED_EVENT, false)

  sender.emit("destroyed")
  expect(() => restart(event)).toThrow("restricted")
  expect(() => edit(event, "paste")).toThrow("restricted")
  expect(() => devtools(event, "isOpen")).toThrow("restricted")
})
