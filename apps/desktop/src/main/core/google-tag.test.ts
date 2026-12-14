import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GoogleTagMessage } from "@deskfleet/client/google-tag"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain, createdHosts } = await vi.hoisted(async () => ({
  ipcMain: new (await import("node:events")).EventEmitter(),
  createdHosts: [] as Array<{ send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
}))
vi.mock("electron", () => ({ ipcMain }))
vi.mock("./google-tag-host.ts", () => ({
  DesktopGoogleTagHost: class { send = vi.fn().mockResolvedValue(undefined); close = vi.fn(); constructor() { createdHosts.push(this) } },
}))
import { createContainer, provide, start, stop } from "injeca"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { invokeGoogleTag } from "./google-tag.ts"
import { mainIpcCoreKey } from "./keys.ts"

const closers: Array<() => Promise<void> | void> = []
beforeEach(() => { vi.clearAllMocks(); createdHosts.length = 0 })
afterEach(async () => { await Promise.all(closers.splice(0).map(fn => fn())); resetDesktopIpc(); ipcMain.removeAllListeners() })

function renderer(attach = true) {
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  const window = { webContents: sender } as unknown as BrowserWindow
  if (attach) attachMainRenderer(window)
  const makeClient = (frame: unknown = mainFrame) => {
    const c = createDesktopRendererClient({
      platform: "linux", locale: "en-US", includeCentral: false,
      send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: frame }, p) },
      on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
    }, () => {})
    closers.push(() => c.dispose()); return c
  }
  return { sender, mainFrame, window, client: makeClient(), makeClient }
}

test("only a registered main renderer can send Google Tag commands", async () => {
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  invokeGoogleTag(container)
  await start(container)
  closers.push(() => stop(container))
  const r = renderer(false)
  const message: GoogleTagMessage = { type: "gtag", args: ["event", "app_opened", { app_platform: "windows" }] }
  void r.client.sendGoogleTag(message).catch(() => {})
  attachMainRenderer(r.window)
  void r.makeClient(null).sendGoogleTag(message).catch(() => {})
  void r.makeClient({ ...r.mainFrame }).sendGoogleTag(message).catch(() => {})
  r.mainFrame.url = "https://example.test/"
  void r.client.sendGoogleTag(message).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(createdHosts).toHaveLength(0)

  r.mainFrame.url = `${BUNDLED_RENDERER_URL}#/sessions/session-1`
  await r.client.sendGoogleTag(structuredClone(message))
  expect(createdHosts[0]!.send).toHaveBeenCalledExactlyOnceWith(message)
  r.sender.destroyed = true; r.sender.emit("destroyed")
  expect(createdHosts[0]!.close).toHaveBeenCalledOnce()
})

test("closes only the owning tag host on document navigation, renderer exit, or destruction", async () => {
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  invokeGoogleTag(container)
  await start(container)
  closers.push(() => stop(container))
  const first = renderer(), second = renderer()
  const message: GoogleTagMessage = { type: "gtag", args: ["event", "app_opened"] }
  await first.client.sendGoogleTag(message); await second.client.sendGoogleTag(message)
  const [firstHost, secondHost] = createdHosts

  first.sender.emit("did-start-navigation", {}, `${BUNDLED_RENDERER_URL}#/settings`, true, true)
  first.sender.emit("did-start-navigation", {}, "https://example.test/", false, false)
  expect(firstHost!.close).not.toHaveBeenCalled()
  first.sender.emit("did-start-navigation", {}, BUNDLED_RENDERER_URL, false, true)
  expect(firstHost!.close).toHaveBeenCalledOnce()
  await first.client.sendGoogleTag(message)
  first.sender.emit("render-process-gone", {}, { reason: "crashed" })
  expect(createdHosts[2]!.close).toHaveBeenCalledOnce()
  expect(secondHost!.close).not.toHaveBeenCalled()
  second.sender.destroyed = true; second.sender.emit("destroyed")
  expect(secondHost!.close).toHaveBeenCalledOnce()
})
