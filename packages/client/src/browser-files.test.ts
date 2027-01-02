import { afterEach, expect, test, vi } from "vitest"
import { FILE_PREVIEW_BYTES } from "@deskfleet/protocol/files"
import { BrowserFilesEndpoint, createBrowserFiles, type LocalFilesEndpoint } from "./browser-files.ts"
import type { CentralApi, CentralEvent } from "./central.ts"
import { FilesRpcClient } from "./files-rpc.ts"

afterEach(() => vi.unstubAllGlobals())

test("local browser access starts with an explicit directory grant and cannot escape it", async () => {
  const file = new File(["hello"], "note.txt", { lastModified: 123 })
  const fileHandle = { kind: "file", name: "note.txt", getFile: async () => file }
  const directory = {
    kind: "directory", name: "chosen", isSameEntry: async () => true,
    async *entries() { yield ["note.txt", fileHandle] },
    async getFileHandle(name: string) { if (name !== "note.txt") throw new DOMException("Missing", "NotFoundError"); return fileHandle },
  }
  const choose = vi.fn(async () => directory)
  vi.stubGlobal("window", { showDirectoryPicker: choose })
  const endpoint = new BrowserFilesEndpoint()
  await expect(endpoint.call("list", {})).rejects.toThrow("Choose a local folder")
  const listing = await endpoint.choose()
  expect(choose).toHaveBeenCalledWith({ mode: "readwrite" })
  expect(listing).toMatchObject({ path: "/chosen", parentPath: null, entries: [{ name: "note.txt", size: 5 }] })
  const read = await endpoint.call("read", { path: "/chosen/note.txt", offset: 1, length: 3, modifiedAt: 123 })
  expect(new TextDecoder().decode(read.data)).toBe("ell")
  await expect(endpoint.call("read", { path: "/chosen/note.txt", offset: 0, length: 5, modifiedAt: 122 })).rejects.toThrow("changed")
  await expect(endpoint.call("stat", { path: "/chosen/../secret" })).rejects.toThrow("Invalid")
  await expect(endpoint.call("stat", { path: "/ungranted/file" })).rejects.toThrow("Choose a local folder")
  await endpoint.close()
})

test("unsupported browsers explain the directory-access requirement and cancellation is harmless", async () => {
  vi.stubGlobal("window", {})
  const endpoint = new BrowserFilesEndpoint()
  await expect(endpoint.choose()).rejects.toThrow("directory access support")
  vi.stubGlobal("window", { showDirectoryPicker: async () => { throw new DOMException("Cancelled", "AbortError") } })
  expect(await endpoint.choose()).toBeNull()
  await endpoint.close()
})

test("browsers without a folder picker keep Blob downloads up to the preview limit and stream larger media", async () => {
  const workers = Object.assign(new EventTarget(), {
    controller: { scriptURL: "https://example.test/deskfleet-media.js" },
    getRegistration: async () => undefined,
    register: vi.fn(),
  })
  vi.stubGlobal("window", new EventTarget())
  vi.stubGlobal("location", new URL("https://example.test/"))
  vi.stubGlobal("navigator", { serviceWorker: workers })
  vi.stubGlobal("isSecureContext", true)
  const file = { kind: "file", path: "/clip.mp4", name: "clip.mp4", size: FILE_PREVIEW_BYTES, modifiedAt: 1 } as const
  vi.spyOn(FilesRpcClient.prototype, "call")
    .mockResolvedValueOnce({ value: file })
    .mockResolvedValueOnce({ value: { ...file, size: FILE_PREVIEW_BYTES + 1 } })
    .mockResolvedValueOnce({ value: file })
  const files = createBrowserFiles({ onEvent: () => () => {} } as unknown as CentralApi, undefined, "/")
  const request = { target: { kind: "machine", machineId: "machine", teamId: "team" }, sessionId: "session", uri: file.path } as const
  try {
    await expect(files.openMedia!(request)).resolves.toBeNull()
    expect(workers.register).not.toHaveBeenCalled()
    await expect(files.openMedia!(request)).resolves.toMatchObject({ name: file.name })
    const picker = vi.fn()
    Object.assign(window, { showDirectoryPicker: picker })
    await expect(files.openMedia!(request)).resolves.toMatchObject({ name: file.name })
    expect(picker).not.toHaveBeenCalled()
  } finally {
    await files.close()
  }
})

test("browser read sessions retain the selected handle, bind its path, and validate changes before release", async () => {
  let file = new File(["hello"], "note.txt", { lastModified: 123 })
  const fileHandle = { kind: "file", name: "note.txt", getFile: async () => file }
  const getFileHandle = vi.fn(async () => fileHandle)
  const directory = { kind: "directory", name: "chosen", isSameEntry: async () => true, async *entries() {}, getFileHandle }
  vi.stubGlobal("window", { showDirectoryPicker: async () => directory })
  const endpoint = new BrowserFilesEndpoint()
  await endpoint.choose()
  const path = "/chosen/note.txt"
  const { readId } = (await endpoint.call("openRead", { path, modifiedAt: 123 })).value
  for (const offset of [0, 1]) {
    expect((await endpoint.call("read", { path, readId, offset, length: 1 })).data).toEqual(new Uint8Array(["hello".charCodeAt(offset)]))
  }
  expect(getFileHandle).toHaveBeenCalledOnce()
  await expect(endpoint.call("read", { path: "/chosen/another.txt", readId, offset: 0, length: 1 })).rejects.toThrow("path")
  file = new File(["world"], "note.txt", { lastModified: 124 })
  await expect(endpoint.call("read", { path, readId, offset: 0, length: 1 })).rejects.toThrow("changed")
  await expect(endpoint.call("closeRead", { readId })).rejects.toThrow("changed")
  await expect(endpoint.call("read", { path, readId, offset: 0, length: 1 })).rejects.toThrow("Unknown file read")
  await endpoint.close()
})

test("account changes and cached-page suspension discard local grants without breaking the wrapper", async () => {
  const directory = { kind: "directory", name: "chosen", isSameEntry: async () => true, async *entries() {} }
  const events = new Map<string, (event: { persisted: boolean }) => void>()
  vi.stubGlobal("window", {
    showDirectoryPicker: async () => directory,
    addEventListener: (name: string, listener: (event: { persisted: boolean }) => void) => events.set(name, listener),
    removeEventListener: (name: string) => events.delete(name),
  })
  let account!: (event: CentralEvent) => void
  const unsubscribe = vi.fn()
  const files = createBrowserFiles({ onEvent(listener: (event: CentralEvent) => void) { account = listener; return unsubscribe } } as unknown as CentralApi)
  await files.chooseLocalDirectory()
  expect((await files.list({ kind: "local" })).path).toBe("/chosen")
  account({ type: "accountChanged" })
  await expect(files.list({ kind: "local" })).rejects.toThrow("Choose a local folder")
  await files.chooseLocalDirectory()
  events.get("pagehide")!({ persisted: true })
  await expect(files.list({ kind: "local" })).rejects.toThrow("Choose a local folder")
  await files.chooseLocalDirectory()
  expect((await files.list({ kind: "local" })).path).toBe("/chosen")
  await files.close()
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(events.has("pagehide")).toBe(false)
})

function nativeLocal(path = "/Documents") {
  const listing = { path, homePath: path, parentPath: null, roots: [{ path, name: "Documents" }], entries: [] }
  return {
    choose: vi.fn(async () => listing),
    call: vi.fn(async () => ({ value: listing })) as LocalFilesEndpoint["call"],
    close: vi.fn(async () => {}),
  }
}

test("the page closes a native local endpoint used only by the chooser exactly once", async () => {
  vi.stubGlobal("window", new EventTarget())
  const local = nativeLocal()
  const unsubscribe = vi.fn()
  const files = createBrowserFiles({ onEvent: () => unsubscribe } as unknown as CentralApi, () => local)

  const choosing = files.chooseLocalDirectory()
  // Browser factories must still invoke their chooser in the user gesture.
  expect(local.choose).toHaveBeenCalledOnce()
  expect((await choosing)?.path).toBe("/Documents")
  expect(local.call).not.toHaveBeenCalled()
  await Promise.all([files.close(), files.close()])
  expect(local.close).toHaveBeenCalledOnce()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("native local factories reset account and cached-page access while keeping the wrapper usable", async () => {
  const events = new EventTarget()
  vi.stubGlobal("window", events)
  let account!: (event: CentralEvent) => void
  const locals: ReturnType<typeof nativeLocal>[] = []
  const files = createBrowserFiles({
    onEvent(listener: (event: CentralEvent) => void) { account = listener; return () => {} },
  } as unknown as CentralApi, () => {
    const local = nativeLocal(`/Documents-${locals.length + 1}`)
    locals.push(local)
    return local
  })

  await files.chooseLocalDirectory()
  account({ type: "accountChanged" })
  expect(locals[0]!.close).toHaveBeenCalledOnce()
  expect((await files.list({ kind: "local" })).path).toBe("/Documents-2")

  events.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
  expect((await files.list({ kind: "local" })).path).toBe("/Documents-3")
  await files.close()
  expect(locals).toHaveLength(3)
  for (const local of locals) expect(local.close).toHaveBeenCalledOnce()
})

test("dropped files and directory handles stage for reading without a prior folder grant", async () => {
  const endpoint = new BrowserFilesEndpoint()
  const raw = new File(["plain"], "plain.txt", { lastModified: 10 })
  const [rawPath] = await endpoint.stageDropped({ files: [raw] })
  expect((await endpoint.call("stat", { path: rawPath! })).value).toMatchObject({ name: "plain.txt", kind: "file", size: 5 })
  expect(new TextDecoder().decode((await endpoint.call("read", { path: rawPath!, offset: 0, length: 5 })).data)).toBe("plain")

  await expect(endpoint.stageDropped({
    files: [new File([], "dir")],
    items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) }],
  })).rejects.toThrow("dropped folders")

  const child = new File(["nested"], "nested.txt", { lastModified: 20 })
  const childHandle = { kind: "file", name: "nested.txt", getFile: async () => child }
  const dirHandle = {
    kind: "directory", name: "bundle",
    async *entries() { yield ["nested.txt", childHandle] },
    async getFileHandle(name: string) { if (name !== "nested.txt") throw new DOMException("Missing", "NotFoundError"); return childHandle },
  }
  const [dirPath] = await endpoint.stageDropped({
    files: [],
    items: [{ kind: "file", getAsFileSystemHandle: async () => dirHandle }],
  })
  const listing = (await endpoint.call("list", { path: dirPath })).value
  expect(listing).toMatchObject({ path: dirPath, parentPath: null, roots: [], entries: [{ name: "nested.txt", size: 6 }] })
  expect(new TextDecoder().decode((await endpoint.call("read", { path: `${dirPath}/nested.txt`, offset: 0, length: 6 })).data)).toBe("nested")
  await endpoint.close()
})
