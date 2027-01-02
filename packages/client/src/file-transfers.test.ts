import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { afterEach, expect, test, vi } from "vitest"
import { FilesService } from "../../../apps/daemon/src/files/service.ts"
import { FILE_CHUNK_BYTES, type FileEndpoint, type FileMethods } from "@deskfleet/protocol/files"
import type { FileTarget, FileTransfer } from "./files.ts"
import { FileTransferManager } from "./file-transfers.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const remote = { kind: "machine", teamId: "1", machineId: "2" } as const
async function fixture(wrap?: (endpoint: FileEndpoint) => FileEndpoint) {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-copy-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, "source"), destination = join(directory, "destination")
  await mkdir(source); await mkdir(destination)
  const local = new FilesService(), receiver = new FilesService()
  const manager = new FileTransferManager({ endpoint: async target => target.kind === "local" ? local : wrap ? wrap(receiver) : receiver, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  return { source, destination, manager }
}
async function settled(manager: FileTransferManager, id: string, state: FileTransfer["state"]): Promise<FileTransfer> {
  let result: FileTransfer | undefined
  await vi.waitFor(async () => { result = (await manager.transfers()).find(job => job.id === id); expect(result?.state).toBe(state) })
  return result!
}

test("a folder is one queue item and copies chunked bytes, nested files, and empty directories", async () => {
  const { source, destination, manager } = await fixture()
  const folder = join(source, "assets")
  await mkdir(join(folder, "empty"), { recursive: true })
  await mkdir(join(folder, "nested"))
  const bytes = new Uint8Array(100_000).map((_, index) => index % 251)
  await writeFile(join(folder, "image.bin"), bytes)
  await writeFile(join(folder, "nested", "empty.txt"), "")
  const seen: FileTransfer[][] = []
  manager.onChanged(jobs => seen.push(jobs))
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: folder }, destination: { target: remote, path: destination } })
  const result = await settled(manager, id, "completed")
  expect(result.kind).toBe("directory")
  expect(result.totalBytes).toBe(bytes.length)
  expect(result.transferredBytes).toBe(bytes.length)
  expect(seen.every(jobs => jobs.length === 1)).toBe(true)
  expect(await readFile(join(destination, "assets", "image.bin"))).toEqual(Buffer.from(bytes))
  expect(await readdir(join(destination, "assets", "empty"))).toEqual([])
  expect(await readFile(join(destination, "assets", "nested", "empty.txt"), "utf8")).toBe("")
})

test("same-name conflicts leave the original intact and retry can keep both", async () => {
  const { source, destination, manager } = await fixture()
  await writeFile(join(source, "file.txt"), "new")
  await writeFile(join(destination, "file.txt"), "original")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: join(source, "file.txt") }, destination: { target: remote, path: destination } })
  expect((await settled(manager, id, "conflict")).destinationPath).toBeUndefined()
  expect(await readFile(join(destination, "file.txt"), "utf8")).toBe("original")
  await manager.retry(id, "rename")
  const result = await settled(manager, id, "completed")
  const copied = (await readdir(destination)).find(name => name !== "file.txt")!
  expect(result.destinationPath).toBe(join(await realpath(destination), copied))
  expect(await readFile(join(destination, copied), "utf8")).toBe("new")
})

test.each(["skip", "replace", "rename"] as const)("a plain retry asks again after a one-off %s choice", async choice => {
  let failWrite = true
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "write" && failWrite) throw new Error("interrupted before commit")
      return endpoint.call(method, params, data)
    },
  }))
  const path = join(source, "notes.txt")
  const original = join(destination, "notes.txt")
  await writeFile(path, "upload")
  await writeFile(original, "original")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path }, destination: { target: remote, path: destination } })
  await settled(manager, id, "conflict")
  await manager.retry(id, choice)
  await settled(manager, id, choice === "skip" ? "cancelled" : "failed")

  failWrite = false
  await writeFile(original, "edited since the choice")
  await manager.retry(id)
  await settled(manager, id, "conflict")
  expect(await readFile(original, "utf8")).toBe("edited since the choice")
  expect(await readdir(destination)).toEqual(["notes.txt"])
})

test("cancellation waits for the current write and removes receiver staging", async () => {
  let wrote!: () => void, resume!: () => void
  const writing = new Promise<void>(resolve => { wrote = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      const result = await endpoint.call(method, params, data)
      if (method === "write") { wrote(); await release }
      return result
    },
  }))
  await writeFile(join(source, "large.bin"), new Uint8Array(80_000))
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: join(source, "large.bin") }, destination: { target: remote, path: destination } })
  await writing
  const cancellation = manager.cancel(id)
  resume(); await cancellation
  await settled(manager, id, "cancelled")
  expect(await readdir(destination)).toEqual([])
})

test("a queued job can be cancelled while the active job drains its receiver before retry", async () => {
  const writing = Promise.withResolvers<void>(), releaseWrite = Promise.withResolvers<void>()
  const cleaning = Promise.withResolvers<void>(), releaseCleanup = Promise.withResolvers<void>()
  const starts: string[] = []
  let aborts = 0
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "begin") starts.push((params as FileMethods["begin"]["params"]).name)
      if (method === "write") { writing.resolve(); await releaseWrite.promise }
      if (method === "abort") { aborts++; cleaning.resolve(); await releaseCleanup.promise }
      return endpoint.call(method, params, data)
    },
  }))
  const enqueue = async (name: string) => {
    const path = join(source, name)
    await writeFile(path, name)
    return manager.enqueue({ source: { target: { kind: "local" }, path }, destination: { target: remote, path: destination } })
  }
  const a = await enqueue("a")
  await writing.promise
  const b = await enqueue("b")
  const cancellation = manager.cancel(a)
  await cleaning.promise
  releaseWrite.resolve()
  await manager.cancel(b)
  const retry = manager.retry(a)
  try {
    await nextTurn()
    expect((await manager.transfers()).map(job => job.state)).toEqual(["cancelled", "cancelled"])
    expect(starts).toEqual(["a"])
  } finally { releaseCleanup.resolve() }
  await Promise.all([cancellation, retry])
  await settled(manager, a, "completed")
  expect(starts).toEqual(["a", "a"])
  expect(aborts).toBe(1)
  expect((await manager.transfers())[1]?.state).toBe("cancelled")
  expect(await readdir(destination)).toEqual(["a"])
})

test.each(["cancelBeforeCommit", "cancel"] as const)("%s waits for a winning commit without emitting a cancelled state", async method => {
  const committing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      const result = await endpoint.call(method, params, data)
      if (method === "commit") { committing.resolve(); await release.promise }
      return result
    },
  }))
  const states: FileTransfer["state"][] = []
  manager.onChanged(([job]) => { if (job) states.push(job.state) })
  const path = join(source, "artifact.bin")
  await writeFile(path, "result")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path }, destination: { target: remote, path: destination } })
  await committing.promise
  let settled = false
  const cancellation = manager[method](id).finally(() => { settled = true })
  try {
    await nextTurn()
    expect(settled).toBe(false)
    expect(states.at(-1)).toBe("transferring")
  } finally { release.resolve() }
  expect(await cancellation).toBe(method === "cancelBeforeCommit" ? false : undefined)
  expect(states.at(-1)).toBe("completed")
  expect(states).not.toContain("cancelled")
  expect(await readFile(join(destination, "artifact.bin"), "utf8")).toBe("result")
})

test("cancelling a replacement before its failure reply preserves the original's recovery path", async () => {
  const committing = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<never>()
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "commit") { committing.resolve(); return reply.promise }
      return endpoint.call(method, params, data)
    },
  }))
  const path = join(source, "report.txt")
  await writeFile(path, "replacement")
  const id = await manager.enqueue({
    source: { target: { kind: "local" }, path },
    destination: { target: remote, path: destination },
    conflict: "replace",
  })
  await committing.promise
  const cancellation = manager.cancel(id)
  const message = "Recover it from /remote/.deskfleet-transfer-abc/previous"
  reply.reject(Object.assign(new Error(message), { code: "recovery_required" }))
  await cancellation
  expect((await manager.transfers())[0]).toMatchObject({ state: "cancelled", error: message })
})

test("cancelling during a rejected commit's cleanup cannot strand the job in progress", async () => {
  const aborting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "commit") throw new Error("rejected commit")
      if (method === "abort") { aborting.resolve(); await release.promise }
      return endpoint.call(method, params, data)
    },
  }))
  const path = join(source, "result.txt")
  await writeFile(path, "done")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path }, destination: { target: remote, path: destination } })
  await aborting.promise
  const cancellation = manager.cancel(id)
  release.resolve()
  await cancellation
  expect((await manager.transfers())[0]).toMatchObject({ state: "cancelled", error: "rejected commit" })
  expect(await readdir(destination)).toEqual([])
})

test("a lost commit reply forces a destination check and two retries enqueue one attempt", async () => {
  let starts = 0
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "begin") starts++
      const result = await endpoint.call(method, params, data)
      if (method === "commit") throw new Error("lost commit response")
      return result
    },
  }))
  const path = join(source, "result.txt")
  await writeFile(path, "done")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path }, destination: { target: remote, path: destination }, conflict: "rename" })
  await settled(manager, id, "failed")
  await Promise.all([manager.retry(id), manager.retry(id)])
  await settled(manager, id, "conflict")
  expect(starts).toBe(2)
  expect(await readdir(destination)).toEqual(["result.txt"])
})

test("a rejected pipelined write drains outstanding chunks and removes staging without committing", async () => {
  let writes = 0, commits = 0
  let abortStarted!: () => void, resumeCleanup!: () => void
  const aborting = new Promise<void>(resolve => { abortStarted = resolve })
  const release = new Promise<void>(resolve => { resumeCleanup = resolve })
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "commit") ++commits
      if (method === "abort") { abortStarted(); await release }
      const result = await endpoint.call(method, params, data)
      if (method === "write" && ++writes === 2) throw new Error("Destination write failed")
      return result
    },
  }))
  await writeFile(join(source, "payload.bin"), new Uint8Array(2 * 1024 * 1024))
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: join(source, "payload.bin") }, destination: { target: remote, path: destination } })
  try {
    await aborting
    expect((await manager.transfers()).find(job => job.id === id)?.state).toBe("transferring")
    expect((await readdir(destination)).some(name => name.startsWith(".deskfleet-transfer-"))).toBe(true)
  } finally { resumeCleanup() }
  const result = await settled(manager, id, "failed")
  expect(result.error).toBe("Destination write failed")
  expect(commits).toBe(0)
  expect(await readdir(destination)).toEqual([])
})

test.each(["read", "write", "short read"] as const)("a failed %s stops sibling files before outstanding chunks drain", async stage => {
  const failed = Promise.withResolvers<void>(), drain = Promise.withResolvers<void>()
  const sibling = Promise.withResolvers<void>()
  const chunk = new Uint8Array(FILE_CHUNK_BYTES)
  const root = { name: "folder", path: "/folder", kind: "directory", size: 0, modifiedAt: 0 }
  const entries = [
    { ...root, kind: "file", name: "bad", path: "/folder/bad", size: 2 * chunk.length },
    { ...root, kind: "file", name: "large", path: "/folder/large", size: 1024 ** 3 },
  ]
  const closed: string[] = [], operations: string[] = []
  let reads = 0, written = 0
  const fail = () => { failed.resolve(); throw new Error(`${stage} failed`) }
  const source = {
    async close() {},
    async call(method: string, params: FileMethods["read"]["params"]) {
      if (method === "stat") return { value: root }
      if (method === "list") return { value: { entries } }
      if (method === "openRead") return { value: { readId: params.path } }
      if (method === "closeRead") { closed.push(params.readId!); return { value: null } }
      if (params.path === "/folder/bad") {
        if (stage === "short read" && params.offset) {
          failed.resolve()
          return { value: { bytes: 0 }, data: new Uint8Array() }
        }
        if (params.offset || stage === "short read") await drain.promise
        else if (stage === "read") fail()
      } else { reads++; await sibling.promise }
      return { value: { bytes: params.length }, data: chunk.subarray(0, params.length) }
    },
  } as unknown as FileEndpoint
  const destination = {
    async close() {},
    async call(method: string, params: FileMethods["write"]["params"], data: Uint8Array) {
      if (method === "begin") return { value: { transferId: "folder" } }
      if (method === "write") {
        if (params.path === "bad") fail()
        written += data.length
        return { value: { bytes: data.length } }
      }
      operations.push(method)
      return { value: null }
    },
  } as unknown as FileEndpoint
  const manager = new FileTransferManager({
    endpoint: async target => target.kind === "machine" ? source : destination,
    chooseLocalDirectory: async () => null,
  })
  cleanups.push(() => manager.close())
  const id = await manager.enqueue({ source: { target: remote, path: root.path }, destination: { target: { kind: "local" }, path: "/out" } })
  try {
    await failed.promise
    await nextTurn()
    const issued = reads
    expect(issued).toBeGreaterThan(0)
    sibling.resolve()
    await nextTurn()
    expect(written).toBe(0)
    expect(reads).toBe(issued)
    expect(closed).not.toContain("/folder/bad")
    expect(operations).toEqual(["mkdir"])
  } finally { sibling.resolve(); drain.resolve() }
  const error = stage === "short read" ? "File changed during transfer: bad" : `${stage} failed`
  expect(await settled(manager, id, "failed")).toMatchObject({ error, transferredBytes: 0 })
  expect(closed.sort()).toEqual(["/folder/bad", "/folder/large"])
  expect(operations).toEqual(["mkdir", "abort"])
})

test("a failed scan drains pending listings without starting queued directories or their descendants", async () => {
  const pending = Promise.withResolvers<void>()
  const root = { name: "root", path: "/root", kind: "directory", size: 0, modifiedAt: 0 }
  const paths: string[] = []
  const source = {
    async close() {},
    async call(method: string, { path }: { path: string }) {
      if (method === "stat") return { value: root }
      paths.push(path)
      if (path === root.path) return { value: { entries: Array.from({ length: 24 }, (_, i) => ({ ...root, name: String(i), path: `/root/${i}` })) } }
      if (path === "/root/0") throw new Error("Cannot list directory")
      await pending.promise
      return { value: { entries: path.endsWith("/child") ? [] : [{ ...root, name: "child", path: `${path}/child` }] } }
    },
  } as unknown as FileEndpoint
  const destination = { call: vi.fn(), async close() {} }
  const manager = new FileTransferManager({
    endpoint: async target => target.kind === "machine" ? source : destination,
    chooseLocalDirectory: async () => null,
  })
  cleanups.push(() => manager.close())
  const id = await manager.enqueue({ source: { target: remote, path: root.path }, destination: { target: { kind: "local" }, path: "/out" } })
  await nextTurn()
  const state = (await manager.transfers())[0]!.state
  pending.resolve()
  await nextTurn()
  expect(paths).toHaveLength(1 + 16)
  expect(state).toBe("preparing")
  expect(await settled(manager, id, "failed")).toMatchObject({ error: "Cannot list directory" })
  expect(destination.call).not.toHaveBeenCalled()
})

test("a source changed after its last chunk fails final validation before destination finish or commit", async () => {
  let sourceFile = "", finishes = 0, commits = 0
  const { source, destination, manager } = await fixture(endpoint => ({
    close: () => endpoint.close(),
    async call(method, params, data) {
      if (method === "finish") ++finishes
      if (method === "commit") ++commits
      const result = await endpoint.call(method, params, data)
      if (method === "write") await writeFile(sourceFile, "changed after the source chunk was read")
      return result
    },
  }))
  sourceFile = join(source, "payload.bin")
  await writeFile(sourceFile, "original")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: sourceFile }, destination: { target: remote, path: destination } })
  const result = await settled(manager, id, "failed")
  expect(result.error).toContain("Source file changed")
  expect(finishes).toBe(0)
  expect(commits).toBe(0)
  expect(await readdir(destination)).toEqual([])
})

test("directory symlinks fail a folder task instead of silently omitting children", async () => {
  const { symlink } = await import("node:fs/promises")
  const { source, destination, manager } = await fixture()
  await mkdir(join(source, "bundle"))
  await mkdir(join(source, "original"))
  await symlink(join(source, "original"), join(source, "bundle", "link"), process.platform === "win32" ? "junction" : "dir")
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: join(source, "bundle") }, destination: { target: remote, path: destination } })
  await settled(manager, id, "failed")
  expect(await readdir(destination)).toEqual([])
})

test("the same endpoint cannot copy a directory into its own descendant", async () => {
  const { source, manager } = await fixture()
  await mkdir(join(source, "child"))
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: source }, destination: { target: { kind: "local" }, path: join(source, "child") }, kind: "directory" })
  const result = await settled(manager, id, "failed")
  expect(result.error).toContain("itself")
  expect(await readdir(join(source, "child"))).toEqual([])
})

test.each([
  ["preview.BMP", "image/bmp", [0x42, 0x4d]],
  ["preview.ico", "image/vnd.microsoft.icon", [0, 0, 1, 0]],
  ["before.MP4", "video/mp4", [0, 0, 0, 24]],
  ["after.webm", "video/webm", [0x1a, 0x45, 0xdf, 0xa3]],
  ["audio.mp3", "audio/mpeg", [0xff, 0xfb]],
  ["报告.CSV", "text/csv", [0x61, 0x2c, 0x62, 0x0a]],
  ["报告.DOCX", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", [0x50, 0x4b, 0x03, 0x04]],
  ["预算.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", [0x50, 0x4b, 0x03, 0x04]],
  ["方案.PPTX", "application/vnd.openxmlformats-officedocument.presentationml.presentation", [0x50, 0x4b, 0x03, 0x04]],
])("reads %s resources with their preview MIME type", async (name, mimeType, bytes) => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-resource-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const endpoint = new FilesService(async () => directory)
  const manager = new FileTransferManager({ endpoint: async () => endpoint, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  await writeFile(join(directory, name), new Uint8Array(bytes))
  const result = await manager.readResource({ target: remote, sessionId: "12", uri: name })
  expect(result).toEqual({ name, mimeType, data: new Uint8Array(bytes) })
})

test.each([true, false])("preview cleanup preserves a prior read failure: %s", async readFails => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-preview-cleanup-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, "preview.txt"), "preview")
  const service = new FilesService(async () => directory)
  const readError = Object.assign(new Error("Source read failed"), { code: "EIO" })
  const closeError = new Error("Source close validation failed")
  const released = vi.fn()
  const endpoint: FileEndpoint = {
    async call(method, params, data) {
      const result = await service.call(method, params, data)
      if (method === "read" && readFails) throw readError
      if (method === "closeRead") { released(); throw closeError }
      return result
    },
    close: () => service.close(),
  }
  const manager = new FileTransferManager({ endpoint: async () => endpoint, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  await expect(manager.readResource({ target: remote, sessionId: "12", uri: "preview.txt" })).rejects.toBe(readFails ? readError : closeError)
  expect(released).toHaveBeenCalledOnce()
})

test("closing the account interrupts pending file calls before waiting for the queue", async () => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-close-copy-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, "input.bin"), destination = join(directory, "output")
  await writeFile(source, new Uint8Array(100)); await mkdir(destination)
  const local = new FilesService(), receiver = new FilesService()
  let started!: () => void, reject!: (error: Error) => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const manager = new FileTransferManager({
    chooseLocalDirectory: async () => null,
    endpoint: async target => target.kind === "machine" ? receiver : {
      async call(method, params, data) {
        if (method === "read") { started(); return await new Promise((_resolve, fail) => { reject = fail }) }
        return local.call(method, params, data)
      },
      async close() { reject(new Error("Connection closed")); await local.close() },
    },
  })
  cleanups.push(() => manager.close())
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: source }, destination: { target: remote, path: destination } })
  await reading
  await manager.close()
  expect((await manager.transfers()).find(job => job.id === id)?.state).toBe("cancelled")
  expect(await readdir(destination)).toEqual([])
})

test("distinct local grants use distinct endpoints", async () => {
  const { source } = await fixture()
  const endpoint = vi.fn(async (_target: FileTarget) => new FilesService())
  const manager = new FileTransferManager({ endpoint, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  await manager.list({ kind: "local", grantId: "first" }, source)
  await manager.list({ kind: "local", grantId: "second" }, source)
  await manager.list({ kind: "local", grantId: "first" }, source)
  expect(endpoint.mock.calls.map(([target]) => target)).toEqual([{ kind: "local", grantId: "first" }, { kind: "local", grantId: "second" }])
})

test("separate local grants cannot copy a directory into its descendant", async () => {
  const { source } = await fixture()
  const child = join(source, "child")
  await mkdir(child)
  const manager = new FileTransferManager({ endpoint: async () => new FilesService(), chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  const id = await manager.enqueue({ source: { target: { kind: "local", grantId: "source" }, path: source }, destination: { target: { kind: "local", grantId: "destination" }, path: child }, kind: "directory" })
  expect((await settled(manager, id, "failed")).error).toContain("itself")
  expect(await readdir(child)).toEqual([])
})

test("saving a resource carries the selected destination grant into the queue", async () => {
  const { source, destination } = await fixture()
  const file = join(source, "report.txt")
  await writeFile(file, "report")
  const endpoint = new FilesService(async () => source)
  const manager = new FileTransferManager({
    endpoint: async () => endpoint,
    chooseLocalDirectory: async () => ({ path: destination, homePath: destination, parentPath: null, roots: [], entries: [], grantId: "destination" }),
  })
  cleanups.push(() => manager.close())
  const enqueue = vi.spyOn(manager, "enqueue").mockResolvedValue("saved")
  const target = { kind: "local", grantId: "preview" } as const
  expect(await manager.saveResource({ target, sessionId: "session", uri: "report.txt" })).toBe("saved")
  expect(enqueue).toHaveBeenCalledExactlyOnceWith({ source: { target, path: await realpath(file) }, destination: { target: { kind: "local", grantId: "destination" }, path: destination }, kind: "file" })
})

test("reading a resource reports byte progress across chunks", async () => {
  const { source } = await fixture()
  const payload = Buffer.alloc(150_000, 0x61)
  await writeFile(join(source, "large.txt"), payload)
  const endpoint = new FilesService(async () => source)
  const manager = new FileTransferManager({ endpoint: async () => endpoint, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  const updates: Array<{ transferredBytes: number; totalBytes: number }> = []
  const result = await manager.readResource({ target: { kind: "local" }, sessionId: "session", uri: "large.txt" }, {
    onProgress: progress => updates.push(progress),
  })
  expect(result.data.byteLength).toBe(150_000)
  expect(updates[0]).toEqual({ transferredBytes: 0, totalBytes: 150_000 })
  expect(updates.at(-1)).toEqual({ transferredBytes: 150_000, totalBytes: 150_000 })
  expect(updates.length).toBeGreaterThan(2)
})

test.each([{ kind: "local" } as const, remote])("default previews retain the size limit for $kind targets", async target => {
  const { source } = await fixture()
  await writeFile(join(source, "large.txt"), Buffer.alloc(16 * 1024 * 1024 + 1))
  const service = new FilesService(async () => source)
  const call = vi.spyOn(service, "call")
  const manager = new FileTransferManager({ endpoint: async () => service, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())
  await expect(manager.readResource({ target, sessionId: "session", uri: "large.txt" })).rejects.toThrow("too large to preview")
  expect(call.mock.calls.map(([method]) => method)).toEqual(["resolve"])
})

test("the host may remove the preview limit only for its verified local target", async () => {
  const { source } = await fixture()
  const size = 16 * 1024 * 1024 + 1
  await writeFile(join(source, "large.txt"), Buffer.alloc(size, 0x61))
  const local = { kind: "machine", machineId: "this-machine", teamId: "team" } as const
  const unlimitedPreview = vi.fn(async (target: FileTarget) => target.kind === "machine" && target.machineId === local.machineId && target.teamId === local.teamId)
  const manager = new FileTransferManager({ endpoint: async () => new FilesService(async () => source), chooseLocalDirectory: async () => null, unlimitedPreview })
  cleanups.push(() => manager.close())
  const result = await manager.readResource({ target: local, sessionId: "session", uri: "large.txt" })
  expect(result.data.byteLength).toBe(size)
  expect(result.data.at(-1)).toBe(0x61)
  expect(unlimitedPreview).toHaveBeenCalledWith(local)
  await expect(manager.readResource({ target: remote, sessionId: "session", uri: "large.txt" })).rejects.toThrow("too large to preview")
})

test("uploadAttachment pipelines chunks to draftId or sessionId, reports acknowledged progress, and cleans up on abort", async () => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-upload-attachment-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const attachmentsRoot = join(directory, "session-attachments")
  let writeEntered!: () => void, releaseWrite!: () => void
  const waitingForWrite = new Promise<void>(resolve => { writeEntered = resolve })
  const allowWrite = new Promise<void>(resolve => { releaseWrite = resolve })
  let blockWrites = false
  const service = new FilesService(
    async () => directory,
    async sessionId => join(attachmentsRoot, sessionId),
    async draftId => join(attachmentsRoot, ".drafts", draftId),
    path => `fixture-read-grant:${path}`,
  )
  const endpoint: FileEndpoint = {
    close: () => service.close(),
    async call(method, params, data) {
      if (method === "write" && blockWrites) {
        writeEntered()
        await allowWrite
      }
      return service.call(method, params, data)
    },
  }
  const manager = new FileTransferManager({ endpoint: async () => endpoint, chooseLocalDirectory: async () => null })
  cleanups.push(() => manager.close())

  const payload = new Uint8Array(300_000).map((_, index) => index % 253)
  const progress: Array<{ transferredBytes: number; totalBytes: number }> = []
  const draftId = "550e8400-e29b-41d4-a716-446655440000"
  const uploaded = await manager.uploadAttachment(
    { target: remote, draftId, name: "clip.mp4", data: payload },
    { onProgress: update => progress.push(update) },
  )
  expect(await readFile(uploaded.path)).toEqual(Buffer.from(payload))
  expect(uploaded.attachmentGrant).toBe(`fixture-read-grant:${uploaded.path}`)
  expect(uploaded.uri.startsWith("file://")).toBe(true)
  expect(progress[0]).toEqual({ transferredBytes: 0, totalBytes: payload.byteLength })
  expect(progress.at(-1)).toEqual({ transferredBytes: payload.byteLength, totalBytes: payload.byteLength })
  expect(progress.length).toBeGreaterThan(2)

  // Cancelling via AbortSignal aborts the receiver transfer and leaves no committed file
  blockWrites = true
  const controller = new AbortController()
  const cancelled = manager.uploadAttachment(
    { target: remote, sessionId: "42", name: "aborted.mp4", data: payload },
    { signal: controller.signal },
  )
  await waitingForWrite
  controller.abort()
  releaseWrite()
  await expect(cancelled).rejects.toThrow(/aborted|cancelled/iu)
  expect(await readdir(join(attachmentsRoot, "42"))).toEqual([])
})

test("folder transfers overlap sibling directory scans and small-file copies within open-read limits", async () => {
  let activeLists = 0, maxActiveLists = 0, activeReads = 0, maxActiveReads = 0
  const localService = new FilesService()
  const slowSource: FileEndpoint = {
    close: () => localService.close(),
    async call(method, params, data) {
      if (method === "list") {
        activeLists++; maxActiveLists = Math.max(maxActiveLists, activeLists)
        await new Promise(resolve => setTimeout(resolve, 10))
        try { return await localService.call(method, params, data) }
        finally { activeLists-- }
      }
      if (method === "openRead") {
        activeReads++; maxActiveReads = Math.max(maxActiveReads, activeReads)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      if (method === "closeRead") activeReads--
      return localService.call(method, params, data)
    },
  }
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-folder-concurrency-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, "bundle"), destination = join(directory, "destination")
  await mkdir(source); await mkdir(destination)
  for (let dir = 0; dir < 6; dir++) {
    const sub = join(source, `dir-${dir}`)
    await mkdir(sub)
    for (let file = 0; file < 3; file++) await writeFile(join(sub, `file-${file}.txt`), `content-${dir}-${file}`)
  }
  const receiver = new FilesService()
  const manager = new FileTransferManager({
    endpoint: async target => target.kind === "local" ? slowSource : receiver,
    chooseLocalDirectory: async () => null,
  })
  cleanups.push(() => manager.close())
  const id = await manager.enqueue({ source: { target: { kind: "local" }, path: source }, destination: { target: remote, path: destination }, kind: "directory" })
  await settled(manager, id, "completed")
  expect(maxActiveLists).toBeGreaterThan(1)
  expect(maxActiveLists).toBeLessThanOrEqual(16)
  expect(maxActiveReads).toBeGreaterThan(1)
  expect(maxActiveReads).toBeLessThanOrEqual(8)
  expect(await readFile(join(destination, "bundle", "dir-5", "file-2.txt"), "utf8")).toBe("content-5-2")
})

test("uploadAttachment streams a local file location in chunks without buffering the entire file in JS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-stream-attachment-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const sourceDir = join(directory, "source")
  const attachmentsRoot = join(directory, "attachments")
  await mkdir(sourceDir)
  const payload = new Uint8Array(FILE_CHUNK_BYTES * 2 + 17).map((_, index) => index % 251)
  const sourcePath = join(sourceDir, "clip.bin")
  await writeFile(sourcePath, payload)
  const local = new FilesService()
  const receiver = new FilesService(undefined, async sessionId => join(attachmentsRoot, sessionId))
  const manager = new FileTransferManager({
    endpoint: async target => target.kind === "local" ? local : receiver,
    chooseLocalDirectory: async () => null,
  })
  cleanups.push(() => manager.close())
  const progress: Array<{ transferredBytes: number; totalBytes: number }> = []
  const uploaded = await manager.uploadAttachment(
    { target: remote, sessionId: "42", name: "clip.bin", source: { target: { kind: "local" }, path: sourcePath } },
    { onProgress: update => progress.push(update) },
  )
  expect(uploaded.size).toBe(payload.byteLength)
  expect(await readFile(uploaded.path)).toEqual(Buffer.from(payload))
  expect(progress[0]).toEqual({ transferredBytes: 0, totalBytes: payload.byteLength })
  expect(progress.at(-1)).toEqual({ transferredBytes: payload.byteLength, totalBytes: payload.byteLength })
  expect(progress.length).toBeGreaterThan(2)
})

