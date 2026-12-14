import { afterEach, expect, test, vi } from "vitest"
import { EventEmitter } from "node:events"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import type { CentralApi, CentralEvent } from "@deskfleet/client/central"
import type { FileTarget, FileTransfer } from "@deskfleet/client/files"
import { FilesService } from "@deskfleet/daemon/files-service"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({ app: { getPath: vi.fn() }, BrowserWindow: { fromWebContents: vi.fn() }, dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() }, ipcMain, shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }))
vi.mock("./files-peer.ts", () => ({ createNativeFileEndpoint: vi.fn() }))
vi.mock("./daemon-client.ts", () => ({ DaemonClient: { connect: vi.fn() } }))
import { BrowserWindow as ElectronWindow, dialog, shell } from "electron"
import { createContainer, provide, start, stop } from "injeca"
import { centralApiSdkKey } from "../sdk/account.ts"
import { DaemonClient } from "./daemon-client.ts"
import { createNativeFileEndpoint } from "./files-peer.ts"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { invokeFiles, localSessionAttachmentDirectory, localSessionDirectory } from "./files.ts"
import { mainIpcCoreKey } from "./keys.ts"

const closers: Array<() => Promise<void> | void> = []
const fileRoots: string[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map(fn => fn()))
  await Promise.all(fileRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  resetDesktopIpc(); ipcMain.removeAllListeners(); vi.unstubAllEnvs()
})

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
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  provide(container, centralApiSdkKey, () => central)
  invokeFiles(container)
  await start(container)
  closers.push(() => stop(container))
  vi.mocked(ElectronWindow.fromWebContents).mockImplementation(contents => ({ webContents: contents }) as unknown as BrowserWindow)
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: false, filePaths: [root] })
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
  const choose = async (w: ReturnType<typeof connect>): Promise<FileTarget> => ({ kind: "local", grantId: (await w.api.chooseLocalDirectory())!.grantId })
  return { root, choose, accountChanged: () => accountEvent({ type: "accountChanged" }) }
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
  for (const method of ["openResource", "revealResource"] as const) {
    await expect(w.api[method]!({ ...resource, uri: "bad\0path" })).rejects.toThrow("path")
    await expect(w.api[method]!({ ...resource, basePath: "bad\0path" })).rejects.toThrow("path")
  }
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
