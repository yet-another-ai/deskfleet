import { randomUUID } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, expect, test } from "vitest"
import {
  DOCUMENTS_VIRTUAL_ROOT,
  OhosFileError,
  OhosLocalFilesEndpoint,
  type OhosFilesFs,
} from "../ohos/src/main/ets/LocalFilesEndpoint.ts"
import {
  discardShareBatch,
  isShareWantAction,
  parseSharedFileInputsJson,
  resolveStagedShareFiles,
  sanitizeShareFileName,
  serializeImportedShareEnvelope,
  serializeShareReceivedEvent,
  SHARE_INBOX_DIR_NAME,
  SHARED_VIRTUAL_ROOT,
  shouldHandleShareLaunchReason,
  stageShareRecords,
  sweepStaleShareBatches,
  type ShareFsStat,
  type ShareInboxFs,
  type UtdMetadata,
} from "../ohos/src/main/ets/ShareInbox.ts"
import { CapacitorFilesEndpoint, type FilesBridgePlugin } from "./files.ts"
import { createCapacitorIncomingShareApi, type IncomingShareBridgePlugin, type ShareTargetPlugin } from "./incoming-share.ts"

const tempRoots: string[] = []
const SANDBOX_ROOT = "/sandbox"

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "deskfleet-ohos-share-"))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const UTD_TABLE: Record<string, UtdMetadata> = {
  "com.adobe.pdf": { mimeType: "application/pdf", extension: ".pdf" },
  "general.jpeg": { mimeType: "image/jpeg", extension: ".jpg" },
  "general.plain-text": { mimeType: "text/plain", extension: ".txt" },
}

/**
 * Maps HarmonyOS POSIX sandbox paths (`/sandbox/...`) onto a host temp directory
 * so unit tests execute real filesystem I/O portably across Linux, macOS, and Windows.
 */
function createNodeOhosFs(realRoot: string, uriMap: Map<string, string> = new Map()): ShareInboxFs & OhosFilesFs & { toReal(posixPath: string): string } {
  const toReal = (posixPath: string): string => {
    if (posixPath === SANDBOX_ROOT) return realRoot
    if (posixPath.startsWith(`${SANDBOX_ROOT}/`)) {
      return join(realRoot, ...posixPath.slice(SANDBOX_ROOT.length + 1).split("/"))
    }
    throw new Error(`Unexpected test path outside ${SANDBOX_ROOT}: ${posixPath}`)
  }

  return {
    toReal,
    lstat(path: string): ShareFsStat | null {
      try {
        const st = lstatSync(toReal(path))
        return {
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          isSymbolicLink: st.isSymbolicLink(),
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
          identity: String(st.ino),
        }
      } catch {
        return null
      }
    },
    exists: (path: string) => existsSync(toReal(path)),
    mkdirp: (path: string) => { mkdirSync(toReal(path), { recursive: true }) },
    listDir: (path: string) => readdirSync(toReal(path)),
    openRead: (path: string) => openSync(toReal(path), "r"),
    readChunk(handle: number, offset: number, length: number): Uint8Array {
      const buf = Buffer.alloc(length)
      const n = readSync(handle, buf, 0, length, offset)
      return new Uint8Array(buf.buffer, buf.byteOffset, n)
    },
    closeHandle: (handle: number) => { closeSync(handle) },
    openWriteCreate: (path: string) => openSync(toReal(path), "w"),
    writeChunk(handle: number, data: Uint8Array): void {
      writeSync(handle, data)
    },
    rename: (from: string, to: string) => { renameSync(toReal(from), toReal(to)) },
    unlink: (path: string) => { unlinkSync(toReal(path)) },
    removeRecursive: (path: string) => { rmSync(toReal(path), { recursive: true, force: true }) },
    async copyUriToPath(uri: string, destPath: string): Promise<void> {
      const sourcePath = uriMap.get(uri) ?? toReal(uri.replace(/^file:\/\//, ""))
      const st = lstatSync(sourcePath)
      if (!st.isFile()) throw new Error("A regular file is required")
      copyFileSync(sourcePath, toReal(destPath))
    },
    extractUriName(uri: string): string {
      const mapped = uriMap.get(uri)
      if (mapped) return basename(mapped)
      const clean = uri.replace(/^file:\/\/[^/]*/, "")
      try { return basename(decodeURIComponent(clean)) } catch { return basename(clean) }
    },
    resolveUtdMetadata: (utd: string) => UTD_TABLE[utd] ?? { mimeType: null, extension: null },
    encodeBase64: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
    decodeBase64: (data: string) => new Uint8Array(Buffer.from(data, "base64")),
    generateId: () => randomUUID(),
  }
}

test("stages HarmonyOS share records once, sanitizes/deduplicates names, streams read-only via /@shared, and discards", async () => {
  const realRoot = makeTempRoot()
  const sourceDir = join(realRoot, "sender")
  const inboxRoot = `${SANDBOX_ROOT}/${SHARE_INBOX_DIR_NAME}`
  const documentsRoot = `${SANDBOX_ROOT}/Documents`
  const cacheRoot = `${SANDBOX_ROOT}/cache`
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(join(realRoot, "cache"), { recursive: true })

  const srcA = join(sourceDir, "report.pdf")
  const srcB = join(sourceDir, "dup", "report.pdf")
  const srcPhoto = join(sourceDir, "IMG_001")
  const srcFolder = join(sourceDir, "not-a-file")
  mkdirSync(join(sourceDir, "dup"), { recursive: true })
  mkdirSync(srcFolder, { recursive: true })
  writeFileSync(srcA, "first pdf")
  writeFileSync(srcB, "second pdf")
  writeFileSync(srcPhoto, "jpeg-bytes")

  const uriMap = new Map<string, string>([
    ["file://com.sender/docs/report.pdf", srcA],
    ["file://com.sender/other/report.pdf", srcB],
    ["file://com.sender/media/IMG_001", srcPhoto],
    ["file://com.sender/folder", srcFolder],
  ])
  const fs = createNodeOhosFs(realRoot, uriMap)

  const staged = await stageShareRecords(
    [
      { uri: "", title: "text-only", utd: "general.plain-text" },
      { uri: "file://com.sender/docs/report.pdf", title: "report.pdf", utd: "com.adobe.pdf" },
      { uri: "file://com.sender/other/report.pdf", title: "report.pdf", utd: "com.adobe.pdf" },
      { uri: "file://com.sender/media/IMG_001", title: "IMG_001", utd: "general.jpeg" },
      { uri: "file://com.sender/folder", title: "folder", utd: "general.folder" },
    ],
    inboxRoot,
    fs,
  )
  expect(staged).not.toBeNull()
  expect(staged!.files.map(f => ({ name: f.name, mimeType: f.mimeType }))).toEqual([
    { name: "report.pdf", mimeType: "application/pdf" },
    { name: "report (1).pdf", mimeType: "application/pdf" },
    { name: "IMG_001.jpg", mimeType: "image/jpeg" },
  ])

  const stagedInodeBeforeImport = lstatSync(fs.toReal(staged!.files[1]!.uri)).ino
  const eventJson = serializeShareReceivedEvent(staged!.files)
  const inputs = parseSharedFileInputsJson(eventJson)
  const imported = resolveStagedShareFiles(inputs, inboxRoot, fs, "2026-12-23T00:00:00.000Z")

  expect(imported.id).toBe(staged!.shareId)
  expect(imported.files).toHaveLength(3)
  expect(imported.files[1]!.path).toBe(`${SHARED_VIRTUAL_ROOT}/${staged!.shareId}/report (1).pdf`)
  expect(imported.files[1]!.size).toBe(10)
  // Validated in place with zero second copy.
  expect(lstatSync(fs.toReal(staged!.files[1]!.uri)).ino).toBe(stagedInodeBeforeImport)

  const endpoint = new OhosLocalFilesEndpoint(documentsRoot, cacheRoot, inboxRoot, fs)
  try {
    // /@shared is hidden from root listings and cannot be listed or written to.
    const listing = JSON.parse(endpoint.callJson("list", "{}", null)) as { value: { roots: Array<{ path: string }> } }
    expect(listing.value.roots).toEqual([{ path: DOCUMENTS_VIRTUAL_ROOT, name: "Documents" }])
    expect(() => endpoint.callJson("list", JSON.stringify({ path: SHARED_VIRTUAL_ROOT }), null)).toThrow(OhosFileError)
    expect(() => endpoint.callJson("list", JSON.stringify({ path: `${SHARED_VIRTUAL_ROOT}/${imported.id}` }), null)).toThrow(OhosFileError)
    expect(() =>
      endpoint.callJson(
        "begin",
        JSON.stringify({ directory: `${SHARED_VIRTUAL_ROOT}/${imported.id}`, name: "x.txt", kind: "file", conflict: "ask" }),
        null,
      ),
    ).toThrow(OhosFileError)

    const virtualPath = imported.files[1]!.path
    const statReply = JSON.parse(endpoint.callJson("stat", JSON.stringify({ path: virtualPath }), null)) as {
      value: { size: number; kind: string; name: string }
    }
    expect(statReply.value).toMatchObject({ size: 10, kind: "file", name: "report (1).pdf" })

    const openReply = JSON.parse(endpoint.callJson("openRead", JSON.stringify({ path: virtualPath }), null)) as {
      value: { readId: string }
    }
    const readReply = JSON.parse(
      endpoint.callJson(
        "read",
        JSON.stringify({ readId: openReply.value.readId, path: virtualPath, offset: 0, length: 10 }),
        null,
      ),
    ) as { value: { bytes: number }; data: string }
    expect(readReply.value.bytes).toBe(10)
    expect(Buffer.from(readReply.data, "base64").toString("utf8")).toBe("second pdf")
    endpoint.callJson("closeRead", JSON.stringify({ readId: openReply.value.readId }), null)
  } finally {
    endpoint.close()
  }

  discardShareBatch(imported.id, inboxRoot, fs)
  expect(existsSync(fs.toReal(`${inboxRoot}/${imported.id}`))).toBe(false)
})

test("rejects out-of-inbox paths, traversal, symlinks, invalid discard IDs, and mid-read tampering", () => {
  const realRoot = makeTempRoot()
  const inboxRoot = `${SANDBOX_ROOT}/${SHARE_INBOX_DIR_NAME}`
  const documentsRoot = `${SANDBOX_ROOT}/Documents`
  const cacheRoot = `${SANDBOX_ROOT}/cache`
  const batchId = "11111111-2222-3333-4444-555555555555"
  const batchPosix = `${inboxRoot}/${batchId}`
  const fs = createNodeOhosFs(realRoot)

  mkdirSync(fs.toReal(batchPosix), { recursive: true })
  mkdirSync(fs.toReal(cacheRoot), { recursive: true })

  const secretPosix = `${SANDBOX_ROOT}/secret.txt`
  writeFileSync(fs.toReal(secretPosix), "top-secret")
  const linkPosix = `${batchPosix}/escape.txt`
  symlinkSync(fs.toReal(secretPosix), fs.toReal(linkPosix))
  const realFilePosix = `${batchPosix}/ok.txt`
  writeFileSync(fs.toReal(realFilePosix), "hello")

  expect(() =>
    resolveStagedShareFiles(
      [
        { uri: secretPosix, name: "secret.txt", mimeType: null },
        { uri: linkPosix, name: "escape.txt", mimeType: null },
        { uri: `${inboxRoot}/${batchId}/../secret.txt`, name: "secret.txt", mimeType: null },
      ],
      inboxRoot,
      fs,
    ),
  ).toThrow("Shared files are no longer available")

  expect(() => discardShareBatch("../outside", inboxRoot, fs)).toThrow("Invalid shared file identifier")
  expect(() => discardShareBatch("", inboxRoot, fs)).toThrow("Invalid shared file identifier")

  const endpoint = new OhosLocalFilesEndpoint(documentsRoot, cacheRoot, inboxRoot, fs)
  try {
    expect(() =>
      endpoint.callJson("stat", JSON.stringify({ path: `${SHARED_VIRTUAL_ROOT}/${batchId}/escape.txt` }), null),
    ).toThrow("Symbolic links and special files are not supported")
    expect(() =>
      endpoint.callJson("stat", JSON.stringify({ path: `${SHARED_VIRTUAL_ROOT}/${batchId}/../secret.txt` }), null),
    ).toThrow("Invalid transfer path")

    const okPath = `${SHARED_VIRTUAL_ROOT}/${batchId}/ok.txt`
    const { value: { readId } } = JSON.parse(endpoint.callJson("openRead", JSON.stringify({ path: okPath }), null)) as {
      value: { readId: string }
    }
    writeFileSync(fs.toReal(realFilePosix), "mutated-content")
    expect(() =>
      endpoint.callJson("read", JSON.stringify({ readId, path: okPath, offset: 0, length: 5 }), null),
    ).toThrow("File changed during transfer")
  } finally {
    endpoint.close()
  }
})

test("sweeps stale share batches older than 24h while keeping fresh batches and symlinks untouched", () => {
  const realRoot = makeTempRoot()
  const inboxRoot = `${SANDBOX_ROOT}/${SHARE_INBOX_DIR_NAME}`
  const outsidePosix = `${SANDBOX_ROOT}/outside`
  const fs = createNodeOhosFs(realRoot)

  mkdirSync(fs.toReal(inboxRoot), { recursive: true })
  mkdirSync(fs.toReal(outsidePosix), { recursive: true })
  writeFileSync(fs.toReal(`${outsidePosix}/keep.txt`), "keep")

  const nowMs = Date.parse("2026-12-23T12:00:00.000Z")
  const stalePosix = `${inboxRoot}/11111111-2222-3333-4444-555555555555`
  const freshPosix = `${inboxRoot}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`
  const linkPosix = `${inboxRoot}/22222222-3333-4444-5555-666666666666`
  mkdirSync(fs.toReal(stalePosix), { recursive: true })
  writeFileSync(fs.toReal(`${stalePosix}/old.pdf`), "old")
  mkdirSync(fs.toReal(freshPosix), { recursive: true })
  symlinkSync(fs.toReal(outsidePosix), fs.toReal(linkPosix), "dir")

  const staleSec = (nowMs - 48 * 60 * 60 * 1000) / 1000
  const freshSec = (nowMs - 60 * 1000) / 1000
  utimesSync(fs.toReal(stalePosix), staleSec, staleSec)
  utimesSync(fs.toReal(freshPosix), freshSec, freshSec)

  sweepStaleShareBatches(inboxRoot, fs, undefined, nowMs)

  expect(existsSync(fs.toReal(stalePosix))).toBe(false)
  expect(existsSync(fs.toReal(freshPosix))).toBe(true)
  expect(existsSync(fs.toReal(`${outsidePosix}/keep.txt`))).toBe(true)
})

test("consolidates multi-batch share inputs and supports Documents upload lifecycle with conflict codes", async () => {
  const realRoot = makeTempRoot()
  const inboxRoot = `${SANDBOX_ROOT}/${SHARE_INBOX_DIR_NAME}`
  const documentsRoot = `${SANDBOX_ROOT}/Documents`
  const cacheRoot = `${SANDBOX_ROOT}/cache`
  mkdirSync(join(realRoot, "cache"), { recursive: true })

  const src1 = join(realRoot, "a.txt")
  const src2 = join(realRoot, "b", "a.txt")
  mkdirSync(join(realRoot, "b"), { recursive: true })
  writeFileSync(src1, "one")
  writeFileSync(src2, "two")
  const fs = createNodeOhosFs(
    realRoot,
    new Map([
      ["file://sender/1/a.txt", src1],
      ["file://sender/2/a.txt", src2],
    ]),
  )

  const first = await stageShareRecords([{ uri: "file://sender/1/a.txt", title: "a.txt", utd: "general.plain-text" }], inboxRoot, fs)
  const second = await stageShareRecords([{ uri: "file://sender/2/a.txt", title: "a.txt", utd: "general.plain-text" }], inboxRoot, fs)
  expect(first).not.toBeNull()
  expect(second).not.toBeNull()

  const merged = resolveStagedShareFiles(
    [
      { uri: first!.files[0]!.uri, name: "a.txt", mimeType: "text/plain" },
      { uri: second!.files[0]!.uri, name: "a.txt", mimeType: "text/plain" },
    ],
    inboxRoot,
    fs,
  )
  expect(merged.id).toBe(first!.shareId)
  expect(merged.files.map(f => f.name)).toEqual(["a.txt", "a (1).txt"])
  expect(existsSync(fs.toReal(`${inboxRoot}/${second!.shareId}`))).toBe(false)

  const endpoint = new OhosLocalFilesEndpoint(documentsRoot, cacheRoot, inboxRoot, fs)
  try {
    const started = JSON.parse(
      endpoint.callJson("begin", JSON.stringify({ directory: DOCUMENTS_VIRTUAL_ROOT, name: "hello.txt", kind: "file", conflict: "ask" }), null),
    ) as { value: { transferId: string } }
    const data = Buffer.from("harmony-data").toString("base64")
    endpoint.callJson("write", JSON.stringify({ transferId: started.value.transferId, path: "", offset: 0 }), data)
    endpoint.callJson("finish", JSON.stringify({ transferId: started.value.transferId, path: "", size: 12 }), null)
    const committed = JSON.parse(
      endpoint.callJson("commit", JSON.stringify({ transferId: started.value.transferId }), null),
    ) as { value: { path: string } }
    expect(committed.value.path).toBe("/Documents/hello.txt")

    let conflictCode: string | null = null
    try {
      endpoint.callJson("begin", JSON.stringify({ directory: DOCUMENTS_VIRTUAL_ROOT, name: "hello.txt", kind: "file", conflict: "ask" }), null)
    } catch (error) {
      conflictCode = error instanceof OhosFileError ? error.code : null
    }
    expect(conflictCode).toBe("conflict")
  } finally {
    endpoint.close()
  }
})

test("sanitizes filenames, checks want action/launch reason, and integrates with CapacitorIncomingShare + CapacitorFilesEndpoint", async () => {
  expect(sanitizeShareFileName("a/b\\c:d\x00e.txt")).toBe("a_b_c_d_e.txt")
  expect(sanitizeShareFileName("..")).toBe("File")
  expect(sanitizeShareFileName("   ")).toBe("File")
  expect(Buffer.byteLength(sanitizeShareFileName("中".repeat(100)), "utf8")).toBeLessThanOrEqual(180)

  expect(isShareWantAction("ohos.want.action.sendData")).toBe(true)
  expect(isShareWantAction("ohos.want.action.viewData")).toBe(false)
  expect(shouldHandleShareLaunchReason(1, 4, 3)).toBe(true)
  expect(shouldHandleShareLaunchReason(4, 4, 3)).toBe(false)
  expect(shouldHandleShareLaunchReason(3, 4, 3)).toBe(false)

  // End-to-end JS bridge test matching apps/web/src/main.ts wiring on OHOS
  // where DeskFleetBridge acts as both ShareTargetPlugin and IncomingShareBridgePlugin.
  const realRoot = makeTempRoot()
  const inboxRoot = `${SANDBOX_ROOT}/${SHARE_INBOX_DIR_NAME}`
  const documentsRoot = `${SANDBOX_ROOT}/Documents`
  const cacheRoot = `${SANDBOX_ROOT}/cache`
  const sourceFile = join(realRoot, "notes.txt")
  mkdirSync(join(realRoot, "cache"), { recursive: true })
  writeFileSync(sourceFile, "shared-from-harmonyos")
  const fs = createNodeOhosFs(realRoot, new Map([["file://com.notes/notes.txt", sourceFile]]))

  const staged = await stageShareRecords(
    [{ uri: "file://com.notes/notes.txt", title: "notes.txt", utd: "general.plain-text" }],
    inboxRoot,
    fs,
  )
  expect(staged).not.toBeNull()

  const endpoints = new Map<string, OhosLocalFilesEndpoint>()
  let shareListener: ((event: { title: string; texts: string[]; files: Array<{ uri: string; name: string; mimeType?: string }> }) => void) | undefined
  const bridge: ShareTargetPlugin & IncomingShareBridgePlugin & FilesBridgePlugin = {
    async addListener(_eventName, listener) {
      shareListener = listener
      const payload = JSON.parse(serializeShareReceivedEvent(staged!.files))
      shareListener(payload)
      return { remove: async () => { shareListener = undefined } }
    },
    async shareImport({ files }) {
      const parsed = parseSharedFileInputsJson(JSON.stringify({ files }))
      const imported = resolveStagedShareFiles(parsed, inboxRoot, fs)
      return JSON.parse(serializeImportedShareEnvelope(imported))
    },
    async shareDiscard({ shareId }) {
      discardShareBatch(shareId, inboxRoot, fs)
    },
    async filesOpen({ id }) {
      endpoints.set(id, new OhosLocalFilesEndpoint(documentsRoot, cacheRoot, inboxRoot, fs))
    },
    async filesChooseDirectory() {
      throw new Error("Unsupported")
    },
    async filesCall({ id, method, params, data }) {
      const ep = endpoints.get(id)!
      return JSON.parse(ep.callJson(method, JSON.stringify(params), data ?? null))
    },
    async filesClose({ id }) {
      endpoints.get(id)?.close()
      endpoints.delete(id)
    },
  }

  const incoming = createCapacitorIncomingShareApi(bridge, bridge)
  const filesEndpoint = new CapacitorFilesEndpoint(bridge)
  try {
    const share = await incoming.takePending()
    expect(share).toBeDefined()
    expect(share!.files).toHaveLength(1)
    const file = share!.files[0]!
    expect(file.path).toBe(`${SHARED_VIRTUAL_ROOT}/${staged!.shareId}/notes.txt`)

    const { value: { readId } } = await filesEndpoint.call("openRead", { path: file.path })
    const read = await filesEndpoint.call("read", { readId, path: file.path, offset: 0, length: file.size })
    expect(new TextDecoder().decode(read.data)).toBe("shared-from-harmonyos")
    await filesEndpoint.call("closeRead", { readId })

    await incoming.discard(share!.id)
    expect(existsSync(fs.toReal(`${inboxRoot}/${share!.id}`))).toBe(false)
  } finally {
    await filesEndpoint.close()
    await incoming.dispose()
  }
})
