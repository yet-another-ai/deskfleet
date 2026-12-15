import { EventEmitter } from "node:events"
import type { BrowserWindow, IpcMainEvent, WebContents } from "electron"
import { afterEach, expect, test, vi } from "vitest"
import { DEFAULT_APPEARANCE_SETTINGS } from "@deskfleet/client/appearance"
import { appearanceChangedEvent, appearanceEvents, applicationEvents, type DesktopIpcBridge } from "../../shared/ipc-events.ts"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({ ipcMain }))
import { attachMainRenderer, attachWindowRenderer, DocumentScope, getMainIpc, getWindowIpc, handleApi, isMainRendererSender, resetDesktopIpc } from "./ipc.ts"

const clients: Array<{ dispose(): void }> = []
afterEach(() => { for (const c of clients.splice(0)) c.dispose(); resetDesktopIpc(); ipcMain.removeAllListeners() })

function makeRenderer(url = BUNDLED_RENDERER_URL) {
  const mainFrame = { url }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  const client = (frame: unknown = mainFrame) => {
    const bridge: DesktopIpcBridge = {
      platform: "linux", locale: "en-US", includeCentral: false,
      send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: frame }, p) },
      on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
    }
    const c = createDesktopRendererClient(bridge, () => {}); clients.push(c); return c
  }
  return { sender, window: { webContents: sender } as unknown as BrowserWindow, client }
}

test("getMainIpc / getWindowIpc isolate senders, check frame trust, and clean up on destroy", async () => {
  const mainFrame = { url: BUNDLED_RENDERER_URL }, ev = { sender: { mainFrame }, senderFrame: mainFrame } as unknown as IpcMainEvent
  expect(isMainRendererSender(ev)).toBe(true)
  expect(isMainRendererSender({ ...ev, senderFrame: { ...mainFrame } } as IpcMainEvent)).toBe(false)
  expect(isMainRendererSender({ ...ev, senderFrame: null })).toBe(false)
  expect(isMainRendererSender({ sender: { mainFrame: { url: "https://example.org/" } }, senderFrame: { url: "https://example.org/" } } as unknown as IpcMainEvent)).toBe(false)

  const restart = vi.fn()
  handleApi(getMainIpc(), { restart: applicationEvents.restart }, { restart })
  handleApi(getWindowIpc(), appearanceEvents, { get: () => DEFAULT_APPEARANCE_SETTINGS, set: v => v })
  const main = makeRenderer(), aux = makeRenderer(`${BUNDLED_RENDERER_URL}#/preview`)
  const mainApi = main.client().api, auxApi = aux.client().api, subApi = main.client({ url: BUNDLED_RENDERER_URL }).api
  const onChanged = vi.fn(); auxApi.appearance!.onChanged(onChanged)

  attachWindowRenderer(aux.window)
  await expect(auxApi.appearance!.get()).resolves.toEqual(DEFAULT_APPEARANCE_SETTINGS)
  void mainApi.application!.restart().catch(() => {}); void auxApi.application!.restart().catch(() => {})
  attachMainRenderer(main.window)
  void subApi.application!.restart().catch(() => {})
  await new Promise(r => setTimeout(r, 10))
  expect(restart).not.toHaveBeenCalled()

  await expect(mainApi.application!.restart()).resolves.toBeUndefined()
  expect(restart).toHaveBeenCalledOnce()
  await expect(mainApi.updates!.get()).rejects.toThrow("No handler registered for 'deskfleet:updates:get'")
  await getWindowIpc().emit(appearanceChangedEvent, { ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark" })
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark" }))

  main.sender.destroyed = true; main.sender.emit("destroyed")
  aux.sender.destroyed = true; aux.sender.emit("destroyed")
  void mainApi.application!.restart().catch(() => {})
  await getWindowIpc().emit(appearanceChangedEvent, DEFAULT_APPEARANCE_SETTINGS)
  await new Promise(r => setTimeout(r, 10))
  expect(restart).toHaveBeenCalledOnce()
  expect(onChanged).toHaveBeenCalledOnce()
})

test("DocumentScope retires owners on navigation, crash, destroy, and close", async () => {
  let id = 0; const disposed: number[] = []
  const scope = new DocumentScope<number>({ create: () => ++id, dispose: async v => { disposed.push(v) }, closedError: "gone" })
  const a = makeRenderer().sender as unknown as WebContents & EventEmitter & { destroyed: boolean }
  const b = makeRenderer().sender as unknown as WebContents & EventEmitter & { destroyed: boolean }
  const first = scope.ensure(a); expect(scope.ensure(a)).toBe(first)
  a.emit("did-start-navigation", {}, `${BUNDLED_RENDERER_URL}#/s`, true, true)
  a.emit("did-start-navigation", {}, "https://frame.test/", false, false)
  expect(disposed).toEqual([])
  a.emit("did-start-navigation", {}, BUNDLED_RENDERER_URL, false, true)
  const second = scope.ensure(a); a.emit("render-process-gone")
  const third = scope.ensure(a); a.destroyed = true; a.emit("destroyed")
  expect(disposed).toEqual([first, second, third])
  expect(a.listenerCount("did-start-navigation")).toBe(0)
  expect(() => scope.ensure(a)).toThrow("gone")
  const fourth = scope.ensure(b); await scope.close()
  expect(disposed).toEqual([first, second, third, fourth])
  expect(b.listenerCount("did-start-navigation")).toBe(0)
  expect(() => scope.ensure(b)).toThrow("gone")
})
