import { afterEach, expect, test, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BeforeSendResponse, BrowserWindow, OnBeforeSendHeadersListenerDetails, Protocol, WebContents } from "electron"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import type { FileTarget, FileTransfer } from "@deskfleet/client/files"
import { FilesService } from "@deskfleet/daemon/files-service"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

type HeaderListener = (details: OnBeforeSendHeadersListenerDetails, callback: (response: BeforeSendResponse) => void) => void
const { ipcMain, defaultSession, contents } = await vi.hoisted(async () => {
  const contents = new Map<number, WebContents>()
  const defaultSession = {
    protocol: { handle: vi.fn<Protocol["handle"]>(), unhandle: vi.fn() },
    webRequest: { onBeforeSendHeaders: vi.fn<(filter: unknown, listener: HeaderListener) => void>() },
  }
  return { ipcMain: new (await import("node:events")).EventEmitter(), defaultSession, contents }
})
vi.mock("electron", () => ({
  app: { getPath: vi.fn() }, BrowserWindow: { fromWebContents: vi.fn() }, dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() }, ipcMain,
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() }, session: { defaultSession }, webContents: { fromId: (id: number) => contents.get(id) },
}))
vi.mock("./files-peer.ts", () => ({ createNativeFileEndpoint: vi.fn() }))
vi.mock("./daemon-client.ts", () => ({ DaemonClient: { connect: vi.fn() } }))
import { BrowserWindow as ElectronWindow, dialog, shell } from "electron"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createTestMainContainer } from "../test/container.ts"
import { DaemonClient } from "./daemon-client.ts"
import { createNativeFileEndpoint } from "./files-peer.ts"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { provideFiles, localSessionAttachmentDirectory, localSessionDirectory } from "./files.ts"

const closers: Array<() => Promise<void> | void> = []
const fileRoots: string[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map(fn => fn()))
  await Promise.all(fileRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  resetDesktopIpc(); ipcMain.removeAllListeners(); vi.unstubAllEnvs()
  contents.clear()
})

function connect() {
  const mainFrame = { url: BUNDLED_RENDERER_URL, origin: "deskfleet-app://bundle" }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { id: contents.size + 1, mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  contents.set(sender.id, sender as unknown as WebContents)
  attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  const client = createDesktopRendererClient({
    platform: "linux", locale: "en-US", includeCentral: false,
    send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
    on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
  }, () => {})
  closers.push(() => client.dispose())
  const api = client.api.files!
  const changed = vi.fn<(transfers: FileTransfer[]) => void>(); api.onChanged(changed)
  return { sender, api, changed }
}

async function hostFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-files-ipc-")))
  fileRoots.push(root); await writeFile(join(root, "visible.txt"), "selected")
  let accountEvent!: (event: CentralEvent) => void
  const central = {
    status: vi.fn(async () => ({ serverUrl: "https://fleet.example", user: { id: "user" }, siteAdmin: false })),
    onEvent: vi.fn((listener: (event: CentralEvent) => void) => { accountEvent = listener; return vi.fn() }),
  } as unknown as CentralApi
  const { container, resolve, stop } = createTestMainContainer({ ctx: getMainIpc(), provide: [[centralApiSdkKey, central]] })
  await resolve({ ipc: provideFiles(container) })
  vi.mocked(ElectronWindow.fromWebContents).mockImplementation(contents => ({ webContents: contents }) as unknown as BrowserWindow)
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [root] })
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
  const choose = async (w: ReturnType<typeof connect>): Promise<FileTarget> => ({ kind: "local", grantId: (await w.api.chooseLocalDirectory())!.grantId })
  return { root, choose, stop, accountChanged: () => accountEvent({ type: "accountChanged" }) }
}

test("files IPC validates write, grant, and resource requests", async () => {
  await hostFixture(); const w = connect()
  const request = { source: { target: { kind: "local" as const }, path: "/source" }, destination: { target: { kind: "machine" as const, machineId: "2", teamId: "1" }, path: "/destination" }, conflict: "rename" as const }
  await expect(w.api.enqueue({ ...request, conflict: "delete" as never })).rejects.toThrow("conflict")
  await expect(w.api.enqueue({ ...request, source: { target: { kind: "arbitrary" } as never, path: "/source" } })).rejects.toThrow("target")
  await expect(w.api.enqueue({ ...request, destination: { ...request.destination, path: "bad\0path" } })).rejects.toThrow("path")
  await expect(w.api.list({ kind: "local", grantId: {} as never }, "/selected")).rejects.toThrow("identifier")
  await expect(w.api.list({ kind: "local", grantId: "bad\0token" }, "/selected")).rejects.toThrow("identifier")
  const resource = { target: { kind: "machine" as const, teamId: "team", machineId: "machine" }, sessionId: "session", uri: "file:///work/report.docx", basePath: "/work/docs/README.md" }
  for (const method of ["openResource", "revealResource", "openMedia"] as const) {
    await expect(w.api[method]!({ ...resource, uri: "bad\0path" })).rejects.toThrow("path")
    await expect(w.api[method]!({ ...resource, basePath: "bad\0path" })).rejects.toThrow("path")
  }
  await expect(w.api.releaseMedia!("bad\0token")).rejects.toThrow("identifier")
})

test("IPC grants and transfer events stay with the requesting window", async () => {
  const f = await hostFixture(), first = connect(), second = connect(), target = await f.choose(first)
  await expect(second.api.list(target)).rejects.toThrow("Local file access has expired")
  expect((await first.api.list(target, f.root)).entries[0]?.name).toBe("visible.txt")
  const id = await first.api.enqueue({ source: { target, path: join(f.root, "visible.txt") }, destination: { target, path: f.root } })
  await vi.waitFor(() => expect(first.changed).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id })])))
  expect(second.changed).not.toHaveBeenCalled()
  await expect(second.api.cancel(id)).rejects.toThrow("Unknown file transfer")
  await expect(second.api.retry(id)).rejects.toThrow("Unknown file transfer")
})

async function mediaFixture() {
  const host = await hostFixture()
  const window = connect()
  await writeFile(join(host.root, "clip.webm"), "0123456789")
  vi.mocked(createNativeFileEndpoint).mockImplementation(() => new FilesService(async () => host.root) as unknown as ReturnType<typeof createNativeFileEndpoint>)
  vi.mocked(DaemonClient.connect).mockRejectedValue(new Error("No local registration"))
  const request = { target: { kind: "machine" as const, teamId: "team", machineId: "machine" }, sessionId: "session", uri: "clip.webm" }
  const media = (await window.api.openMedia!(request))!
  const [scheme, handle] = defaultSession.protocol.handle.mock.calls.at(-1)!
  const [filter, before] = defaultSession.webRequest.onBeforeSendHeaders.mock.calls.at(-1)!
  expect(scheme).toBe("deskfleet-media")
  expect(filter).toEqual({ urls: ["deskfleet-media://*/*"] })
  const route = (w = window, overrides = {}) => {
    const callback = vi.fn<(response: BeforeSendResponse) => void>()
    before({
      webContents: w.sender, frame: w.sender.mainFrame, initiatorOrigin: w.sender.mainFrame.origin,
      resourceType: "media", url: media.url, method: "GET", requestHeaders: { Range: "bytes=6-8" }, ...overrides,
    } as unknown as OnBeforeSendHeadersListenerDetails, callback)
    return callback.mock.calls[0]![0]
  }
  const serve = (route: BeforeSendResponse, url = media.url, initiatorOrigin = window.sender.mainFrame.origin) =>
    handle(Object.assign(new Request(url, { headers: route.requestHeaders as Record<string, string> }), { initiatorOrigin }))
  return { ...host, window, request, media, route, serve }
}

test("media IPC routes player requests only to the issuing document, and a release revokes the URL", async () => {
  const { window, request, media, route, serve } = await mediaFixture()
  expect(media).toEqual({ name: "clip.webm", mimeType: "video/webm", canOpen: false, id: expect.any(String), url: `deskfleet-media://preview/${media.id}` })
  expect(await window.api.openMedia!({ ...request, target: { kind: "local" } })).toBeNull()
  expect(await window.api.openMedia!({ ...request, uri: "visible.txt" })).toBeNull()
  const other = connect()
  await other.api.transfers()
  expect((await serve(route(other))).status).toBe(404)
  await other.api.releaseMedia!(media.id)
  const response = await serve(route())
  expect(response.status).toBe(206)
  expect(response.headers.get("Content-Range")).toBe("bytes 6-8/10")
  expect(await response.text()).toBe("678")
  await window.api.releaseMedia!(media.id)
  expect((await serve(route())).status).toBe(404)
})

test("media URLs reject navigation, sibling frames, non-media loads, and untrusted origins", async () => {
  const { window, media, route, serve } = await mediaFixture()
  for (const overrides of [
    { resourceType: "mainFrame" }, { resourceType: "subFrame" }, { resourceType: "xhr" }, { resourceType: "image" },
    { frame: { ...window.sender.mainFrame } }, { frame: null }, { webContents: undefined },
    { initiatorOrigin: "https://other.test" }, { initiatorOrigin: "null" }, { initiatorOrigin: undefined },
  ]) expect(route(window, overrides)).toEqual({ cancel: true })
  expect((await serve({})).status).toBe(403)
  expect((await serve(route(), media.url, "https://other.test")).status).toBe(403)
  expect((await serve(route(), media.url.replace("preview/", "other/"))).status).toBe(404)
  expect((await serve(route(), media.url + "?other")).status).toBe(404)
  window.sender.mainFrame.url = "deskfleet-app://bundle/transfer-mini.html"
  expect(route()).toEqual({ cancel: true })
})

test.each(["navigation", "account", "crash", "destroy"])("media access and requests already dispatched are revoked on %s", async cause => {
  const { window, media, route, serve, accountChanged } = await mediaFixture()
  const pending = route()
  const response = await serve(pending)
  expect(response.status).toBe(206)
  if (cause === "navigation") window.sender.emit("did-start-navigation", {}, BUNDLED_RENDERER_URL, false, true)
  else if (cause === "account") accountChanged()
  else if (cause === "crash") window.sender.emit("render-process-gone", {})
  else window.sender.emit("destroyed")
  await expect(response.text()).rejects.toThrow()
  expect(route()).toEqual({ cancel: true })
  if (cause !== "destroy") {
    await window.api.releaseMedia!(media.id)
    expect(route()).toEqual({ cancel: true })
    await window.api.transfers()
    expect((await serve(route(), media.url)).status).toBe(404)
  }
  expect((await serve(pending)).status).toBe(403)
})

test("disposing the account unregisters the streaming protocol and its request filter", async () => {
  const { stop, serve, route } = await mediaFixture()
  const pending = route()
  await stop()
  expect(defaultSession.protocol.unhandle).toHaveBeenLastCalledWith("deskfleet-media")
  expect(defaultSession.webRequest.onBeforeSendHeaders).toHaveBeenLastCalledWith(null)
  expect((await serve(pending)).status).toBe(403)
})

test("hash routing and hiding preserve grants, full document navigation revokes them", async () => {
  const f = await hostFixture(), w = connect(), target = await f.choose(w)
  w.sender.emit("did-start-navigation", {}, "deskfleet://app/#/files", true, true)
  w.sender.emit("did-start-navigation", {}, "https://frame.test", false, false)
  w.sender.emit("hide")
  await expect(w.api.list(target, f.root)).resolves.toMatchObject({ path: f.root })
  w.sender.emit("did-start-navigation", {}, "deskfleet://app/", false, true)
  await expect(w.api.list(target)).rejects.toThrow("Local file access has expired")
  await vi.waitFor(() => expect(w.changed).toHaveBeenCalledWith([]))
})

test("account changes revoke every window and old transfer identifiers", async () => {
  const f = await hostFixture(), first = connect(), second = connect()
  const firstTarget = await f.choose(first), secondTarget = await f.choose(second)
  const id = await first.api.enqueue({ source: { target: firstTarget, path: join(f.root, "visible.txt") }, destination: { target: firstTarget, path: f.root } })
  f.accountChanged()
  await expect(first.api.list(firstTarget)).rejects.toThrow("Local file access has expired")
  await expect(second.api.list(secondTarget)).rejects.toThrow("Local file access has expired")
  await expect(first.api.retry(id)).rejects.toThrow("Unknown file transfer")
})

test.each(["navigation", "account", "crash", "destroy"])("pending directory selection cannot survive %s", async cause => {
  const f = await hostFixture(), w = connect()
  let complete!: (result: Electron.OpenDialogReturnValue) => void
  vi.mocked(dialog.showOpenDialog).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  const rejected = expect(w.api.chooseLocalDirectory()).rejects.toThrow("expired")
  if (cause === "navigation") w.sender.emit("did-start-navigation", {}, "deskfleet://app/", false, true)
  else if (cause === "account") f.accountChanged()
  else if (cause === "crash") w.sender.emit("render-process-gone", {})
  else w.sender.emit("destroyed")
  complete({ canceled: false, filePaths: [f.root] })
  await rejected
  if (cause === "destroy") expect(w.sender.listenerCount("did-start-navigation")).toBe(0)
})

test("local Session resources require an explicit authorized Team and Machine target", async () => {
  await expect(localSessionDirectory("1")).rejects.toThrow("authorized Team and Machine")
  await expect(localSessionAttachmentDirectory("1")).rejects.toThrow("authorized Team and Machine")
  expect(DaemonClient.connect).not.toHaveBeenCalled()
})

test("native open verifies this daemon registration and forwards its resolved path to the OS", async () => {
  const f = await hostFixture(), w = connect()
  vi.mocked(createNativeFileEndpoint).mockReturnValue(new FilesService(async () => f.root) as unknown as ReturnType<typeof createNativeFileEndpoint>)
  const call = vi.fn(async () => ({ machineName: "This computer", registrations: [{
    configured: true, connected: true, revoked: false, serverUrl: "https://fleet.example", teamId: "team", machineId: "machine",
    identity: { originId: "origin", machineId: "local-database-id" }, machineName: "This computer",
  }] })), close = vi.fn()
  vi.mocked(DaemonClient.connect).mockResolvedValue({ call, close } as unknown as Awaited<ReturnType<typeof DaemonClient.connect>>)
  vi.mocked(shell.openPath).mockResolvedValueOnce("").mockResolvedValueOnce("No application is associated with this file")
  const request = { target: { kind: "machine" as const, teamId: "team", machineId: "machine" }, sessionId: "session", uri: "visible.txt:2" }
  await w.api.openResource!(request)
  expect(call).toHaveBeenCalledWith("centralStatus", {})
  expect(close).toHaveBeenCalledOnce()
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(join(f.root, "visible.txt"))
  await expect(w.api.openResource!(request)).rejects.toThrow("No application")
  expect(close).toHaveBeenCalledTimes(2)
  await w.api.revealResource!(request)
  expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(join(f.root, "visible.txt"))
  expect(close).toHaveBeenCalledTimes(3)
})
