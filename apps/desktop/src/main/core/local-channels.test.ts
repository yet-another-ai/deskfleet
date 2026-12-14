import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, expect, test, vi } from "vitest"
import type { CentralEvent } from "@deskfleet/client/central"
import { RelayConnectionError } from "@deskfleet/client/relay"
import type { LocalChannelAuthority, LocalChannelDelivery } from "./local-channels-controller.ts"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const mocks = await vi.hoisted(async () => ({
  ipcMain: new (await import("node:events")).EventEmitter(),
  managers: [] as Array<{ open: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; acknowledge: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; emit: (e: LocalChannelDelivery) => void }>,
}))
vi.mock("electron", () => ({ ipcMain: mocks.ipcMain }))
vi.mock("./daemon-client.ts", () => ({ DaemonClient: { connect: vi.fn() } }))
vi.mock("./local-channels-controller.ts", () => ({
  WindowLocalChannels: class {
    open = vi.fn(async () => {}); send = vi.fn(async () => {}); acknowledge = vi.fn(async () => {})
    close = vi.fn(async () => {}); dispose = vi.fn(async () => {}); emit: (e: LocalChannelDelivery) => void
    constructor(_c: unknown, _conn: unknown, emit: (e: LocalChannelDelivery) => void) { this.emit = emit; mocks.managers.push(this) }
  },
}))
import { createContainer, provide, start, stop } from "injeca"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { invokeLocalChannels } from "./local-channels.ts"

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => { mocks.managers.length = 0; await Promise.all(closers.splice(0).map(fn => fn())); resetDesktopIpc(); mocks.ipcMain.removeAllListeners() })

function connect() {
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  const client = createDesktopRendererClient({
    platform: "linux", locale: "en-US", includeCentral: false,
    send: (ch, p) => { mocks.ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
    on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
  }, () => {})
  closers.push(() => client.dispose())
  return { sender, api: client.api.localChannels! }
}

test("local channels IPC validates requests, scopes deliveries and errors, and releases document authority", async () => {
  let accountEvent!: (event: CentralEvent) => void
  const central = { onEvent: (listener: typeof accountEvent) => { accountEvent = listener; return vi.fn() } } as unknown as LocalChannelAuthority & { onEvent(listener: typeof accountEvent): () => void }
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  provide(container, httpCentralSystemKey, () => central as never)
  invokeLocalChannels(container)
  await start(container)
  closers.push(() => stop(container))
  const first = connect(), second = connect(), firstEvents = vi.fn(), secondEvents = vi.fn()
  first.api.onEvent(firstEvents); second.api.onEvent(secondEvents)

  const request = { connectionId: "view", teamId: "team", machineId: "machine", purpose: "agent" as const }
  await first.api.open(request)
  const manager = mocks.managers.at(-1)!
  expect(manager.open).toHaveBeenCalledExactlyOnceWith(request)
  await expect(first.api.open({ ...request, purpose: "desktop" as never })).rejects.toThrow("Unsupported")
  await expect(first.api.send("view", {} as never)).rejects.toThrow("Invalid")
  await first.api.send("view", new Uint8Array([1]))
  expect(manager.send).toHaveBeenCalledWith("view", new Uint8Array([1]))

  manager.emit({ connectionId: "view", kind: "message", data: new Uint8Array([0, 255]), sequence: 1 })
  await vi.waitFor(() => expect(firstEvents).toHaveBeenCalledExactlyOnceWith({ connectionId: "view", kind: "message", data: new Uint8Array([0, 255]) }))
  await vi.waitFor(() => expect(manager.acknowledge).toHaveBeenCalledWith("view", 1))
  expect(secondEvents).not.toHaveBeenCalled()
  manager.open.mockRejectedValueOnce(new RelayConnectionError("free_plan"))
  await expect(first.api.open(request)).rejects.toBeInstanceOf(RelayConnectionError)

  first.sender.emit("did-start-navigation", {}, "https://deskfleet.test", false, true)
  expect(manager.dispose).toHaveBeenCalledOnce()
  const count = mocks.managers.length
  await first.api.close("view")
  expect(mocks.managers).toHaveLength(count)
  await first.api.open(request); const next = mocks.managers.at(-1)!
  accountEvent({ type: "accountChanged" }); expect(next.dispose).toHaveBeenCalledOnce()
  await first.api.open(request); const crashed = mocks.managers.at(-1)!
  first.sender.emit("render-process-gone"); expect(crashed.dispose).toHaveBeenCalledOnce()
  await stop(container); expect(first.sender.listenerCount("did-start-navigation")).toBe(0)
})
