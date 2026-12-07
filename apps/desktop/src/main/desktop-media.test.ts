import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, expect, test, vi } from "vitest"
import { BUNDLED_RENDERER_URL } from "../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../renderer/src/desktop-api.ts"

const { ipcMain, controllers } = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events")
  return {
    ipcMain: new EventEmitter(),
    controllers: [] as Array<{ invoke: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; emitDesktop: (e: unknown) => void; emitCatalog: () => void }>,
  }
})
vi.mock("electron", () => ({ ipcMain }))
vi.mock("./desktop-media-controller.ts", () => ({
  DesktopMediaController: class {
    invoke = vi.fn(async () => ({ ok: true })); dispose = vi.fn()
    emitDesktop: (e: unknown) => void; emitCatalog: () => void
    constructor(emitDesktop: (e: unknown) => void, _t: unknown, emitCatalog: () => void) {
      this.emitDesktop = emitDesktop; this.emitCatalog = emitCatalog; controllers.push(this)
    }
  },
}))
import { attachMainRenderer, resetDesktopIpc } from "./ipc.ts"
import { installDesktopMediaIpc } from "./desktop-media.ts"

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => { controllers.length = 0; await Promise.all(closers.splice(0).map(fn => fn())); resetDesktopIpc(); ipcMain.removeAllListeners() })

function connect() {
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  const client = createDesktopRendererClient({
    platform: "linux", locale: "en-US", includeCentral: false,
    send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
    on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
  }, () => {})
  closers.push(() => client.dispose())
  return { sender, api: client.api }
}

test("desktop media IPC isolates per-window controllers, events, error reasons, and cleanup", async () => {
  const host = installDesktopMediaIpc(); closers.push(() => host.close())
  const first = connect(), second = connect()
  const d1 = vi.fn(), d2 = vi.fn(), c1 = vi.fn()
  first.api.desktop.onEvent(d1); second.api.desktop.onEvent(d2); first.api.catalog.onChanged(c1)

  await first.api.desktop.target(); await second.api.catalog.list()
  expect(controllers).toHaveLength(2)
  expect(controllers[0]!.invoke).toHaveBeenCalledWith("target", undefined)
  expect(controllers[1]!.invoke).toHaveBeenCalledWith("catalogList", {})

  controllers[0]!.emitDesktop({ type: "closed", sessionId: "s1" }); controllers[0]!.emitCatalog()
  await vi.waitFor(() => expect(d1).toHaveBeenCalledExactlyOnceWith({ type: "closed", sessionId: "s1" }))
  await vi.waitFor(() => expect(c1).toHaveBeenCalledOnce())
  expect(d2).not.toHaveBeenCalled()

  controllers[0]!.invoke.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { reason: "permission_denied" }))
  expect(await first.api.desktop.capabilities().catch(e => e)).toMatchObject({ message: "Access denied", reason: "permission_denied" })

  first.sender.emit("did-start-navigation", {}, BUNDLED_RENDERER_URL, false, true)
  expect(controllers[0]!.dispose).toHaveBeenCalledOnce(); expect(controllers[1]!.dispose).not.toHaveBeenCalled()
  await host.close(); expect(controllers[1]!.dispose).toHaveBeenCalledOnce()
})
