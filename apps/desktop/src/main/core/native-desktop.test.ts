import { createContext } from "@moeru/eventa"
import type { CentralApi } from "@deskfleet/client/central"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { MainIpcContext } from "./ipc.ts"
import type { ViewerCommand, ViewerEvent } from "./native-desktop-session.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { app, spawnViewer } = vi.hoisted(() => ({
  app: { isPackaged: true, getAppPath: () => "/checkout/apps/desktop" },
  spawnViewer: vi.fn(),
}))
vi.mock("electron", () => ({ app, ipcMain: {} }))
vi.mock("./native-desktop-process.ts", () => ({ spawnDesktopViewer: spawnViewer }))
import { createContainer, provide, start, stop } from "injeca"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { invokeNativeDesktop, nativeDesktopRequest } from "./native-desktop.ts"

const bridge = { platform: "darwin" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
const closing: Array<() => Promise<void>> = []
beforeEach(() => {
  vi.clearAllMocks()
  app.isPackaged = true
  vi.stubGlobal("process", { ...process, platform: "darwin", resourcesPath: "/Applications/DeskFleet.app/Contents/Resources" })
})
afterEach(async () => {
  await Promise.all(closing.splice(0).map(close => close()))
  vi.unstubAllGlobals()
})

async function fixture() {
  const ctx = createContext() as unknown as MainIpcContext
  const central = {
    onEvent: vi.fn(() => () => {}),
    machines: vi.fn(async () => [{ id: "machine", name: "Workstation" }]),
    rpc: vi.fn(async () => ({ displays: [{ id: 7, width: 1920, height: 1080, codecs: ["h264"] }] })),
    createPeer: vi.fn(async () => ({ peerId: "peer", authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() }, iceServers: [] })),
    offerPeer: vi.fn(async () => ({ sdp: "answer" })),
    candidatePeer: vi.fn(async () => {}), startPeer: vi.fn(async () => {}), closePeer: vi.fn(async () => {}),
  }
  const viewer = { send: vi.fn(), close: vi.fn(async () => {}) }
  spawnViewer.mockImplementation((_executable: string, receive: (event: ViewerEvent) => void) => {
    viewer.send.mockImplementation((command: ViewerCommand) => {
      if (command.type === "start") queueMicrotask(() => { receive({ type: "offer", sdp: "offer" }); receive({ type: "connected" }) })
      if (command.type === "answer") queueMicrotask(() => { receive({ type: "answerApplied" }); receive({ type: "inputReady" }); receive({ type: "videoReady" }) })
    })
    queueMicrotask(() => receive({ type: "capabilities", codecs: ["h264"] }))
    return viewer
  })
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx)
  provide(container, httpCentralSystemKey, () => central as unknown as CentralApi as never)
  invokeNativeDesktop(container)
  await start(container)
  const close = () => stop(container)
  closing.push(close)
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx })
  return { central, viewer, close, api }
}

test.each([true, false])("macOS exposes the native viewer and launches its executable (packaged=%s)", async packaged => {
  app.isPackaged = packaged
  const f = await fixture()
  const request = { target: { teamId: "team", machineId: "machine" }, displayId: 7, control: true }
  expect(f.api.nativeDesktop).toBeDefined()
  await f.api.nativeDesktop!.open(request)
  expect(spawnViewer).toHaveBeenCalledExactlyOnceWith(packaged
    ? join(process.resourcesPath, "native", "deskfleet-viewer")
    : resolve(app.getAppPath(), "../../target/debug/deskfleet-viewer"), expect.any(Function))
  await vi.waitFor(() => expect(f.central.startPeer).toHaveBeenCalledExactlyOnceWith("peer", { displayId: 7, control: true }))
  expect(f.viewer.close).not.toHaveBeenCalled()
  await f.close()
  expect(f.viewer.close).toHaveBeenCalledOnce()
  expect(f.central.closePeer).toHaveBeenCalledExactlyOnceWith("peer")
})

test("native desktop requests preserve validated locale and theme", () => {
  const request = { target: { teamId: "team", machineId: "machine" }, displayId: 7, control: true, locale: "zh-CN", theme: "light" }
  expect(nativeDesktopRequest(request)).toEqual(request)
  expect(() => nativeDesktopRequest({ ...request, theme: "system" })).toThrow("theme")
  expect(() => nativeDesktopRequest({ ...request, locale: "\0" })).toThrow("locale")
})
