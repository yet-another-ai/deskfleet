import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { afterEach, expect, test, vi } from "vitest"
import { FILE_CHUNK_BYTES, type FileEndpoint, type FileMethods } from "@deskfleet/protocol/files"
import { FilesService } from "../../../apps/daemon/src/files/service.ts"
import { FilesChannel } from "../../../apps/daemon/src/files/channel.ts"
import { FilesRpcClient } from "./files-rpc.ts"
import { FileTransferManager } from "./file-transfers.ts"

const target = { kind: "machine", teamId: "team", machineId: "machine" } as const
const resource = { target, sessionId: "session", uri: "clip.MP4", basePath: "/docs" }
const mediaUrl = (id: string) => `https://example.test/media/${id}`
const managers: FileTransferManager[] = []
afterEach(async () => { await Promise.all(managers.splice(0).map(manager => manager.close())) })

function create(endpoint: FileEndpoint, url: (id: string) => string | null | Promise<string | null> = mediaUrl) {
  const manager = new FileTransferManager({ endpoint: async () => endpoint, mediaUrl: url, chooseLocalDirectory: async () => null })
  managers.push(manager)
  return manager
}

type Read = FileMethods["read"]["params"]
function fixture(size = 10, read?: (params: Read, signal: AbortSignal) => Promise<Uint8Array>) {
  const file = { kind: "file", path: "/private/assets/clip.MP4", name: "clip.MP4", modifiedAt: 45, size }
  const reads: Read[] = []
  const call = vi.fn(async (method: string, params: Read, _: unknown, options?: { signal: AbortSignal }) => {
    if (method === "resolve") return { value: file }
    if (method === "openRead") return { value: { readId: "read" } }
    if (method === "closeRead") return { value: null }
    if (method !== "read") throw new Error("Unexpected file operation")
    reads.push(params)
    const data = read ? await read(params, options!.signal) : Uint8Array.from({ length: params.length }, (_, i) => params.offset + i)
    return { data, value: { bytes: data.byteLength } }
  })
  const endpoint = { call, close: async () => {} } as unknown as FileEndpoint
  const manager = create(endpoint)
  return { manager, endpoint, file, reads, call }
}

function request(range?: string, method = "GET", signal?: AbortSignal) {
  return new Request("https://example.test/media", { method, headers: range ? { Range: range } : {}, signal })
}

test("media URLs pin the resolved endpoint and path, and serve exact byte ranges beyond 4 GiB", async () => {
  const size = 5 * 1024 ** 3
  const { manager, reads, call, file } = fixture(size)
  await expect(manager.readResource(resource)).rejects.toThrow("too large")
  const media = (await manager.openMedia(resource))!
  expect(media).toEqual({ id: media.id, url: mediaUrl(media.id), name: "clip.MP4", mimeType: "video/mp4" })
  expect(call).toHaveBeenLastCalledWith("resolve", { sessionId: "session", uri: "clip.MP4", basePath: "/docs" })
  const start = size - FILE_CHUNK_BYTES - 12
  const response = await manager.mediaResponse(media.id, request(`bytes=${start}-`))
  expect(response.status).toBe(206)
  expect(response.headers.get("accept-ranges")).toBe("bytes")
  expect(response.headers.get("content-type")).toBe("video/mp4")
  expect(response.headers.get("content-range")).toBe(`bytes ${start}-${size - 1}/${size}`)
  expect(response.headers.get("content-length")).toBe(String(size - start))
  expect(response.headers.get("cache-control")).toContain("no-store")
  expect(reads).toHaveLength(0)
  const bytes = new Uint8Array(await response.arrayBuffer())
  expect(bytes.length).toBe(size - start)
  expect(bytes.every((byte, i) => byte === (start + i) % 256)).toBe(true)
  expect(reads).toEqual([
    { path: file.path, modifiedAt: 45, offset: start, length: FILE_CHUNK_BYTES },
    { path: file.path, modifiedAt: 45, offset: size - 12, length: 12 },
  ])
})

test.each([
  [undefined, 200, 0, 10], ["bytes=0-0", 206, 0, 1], ["bytes=1-3", 206, 1, 4],
  ["bytes=7-", 206, 7, 10], ["bytes=-2", 206, 8, 10], ["bytes=-20", 206, 0, 10],
  ["bytes=5-10", 206, 5, 10], ["Bytes=8-999999999999999999999", 206, 8, 10],
] as const)("serves %s with matching headers and bytes", async (header, status, start, end) => {
  const { manager } = fixture()
  const { id } = (await manager.openMedia(resource))!
  const response = await manager.mediaResponse(id, request(header))
  expect(response.status).toBe(status)
  expect(response.headers.get("content-range")).toBe(header ? `bytes ${start}-${end - 1}/10` : null)
  expect(response.headers.get("content-length")).toBe(String(end - start))
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(Array.from({ length: end - start }, (_, i) => start + i))
})

test("HEAD, unsupported methods, unsatisfiable and multipart ranges never read file content", async () => {
  const { manager, reads } = fixture()
  const { id } = (await manager.openMedia(resource))!
  const head = await manager.mediaResponse(id, request(undefined, "HEAD"))
  expect(head.status).toBe(200)
  expect(head.headers.get("content-length")).toBe("10")
  expect(head.body).toBeNull()
  expect((await manager.mediaResponse(id, request(undefined, "POST"))).status).toBe(405)
  for (const header of ["bytes=10-", "bytes=9-2", "bytes=-0", "bytes=-", "bytes=0-2,5-7", "bytes=abc", "bytes=99999999999999999999-"]) {
    const response = await manager.mediaResponse(id, request(header))
    expect(response.status).toBe(416)
    expect(response.headers.get("content-range")).toBe("bytes */10")
    expect(response.body).toBeNull()
  }
  expect(reads).toHaveLength(0)
  const empty = fixture(0)
  const media = (await empty.manager.openMedia(resource))!
  expect((await empty.manager.mediaResponse(media.id, request())).headers.get("content-length")).toBe("0")
  expect((await empty.manager.mediaResponse(media.id, request("bytes=0-"))).status).toBe(416)
  expect(empty.reads).toHaveLength(0)
})

test("non-media, unsupported hosts and local resources retain bounded reads", async () => {
  const { manager, endpoint, call, file } = fixture()
  expect(await manager.openMedia({ ...resource, target: { kind: "local" } })).toBeNull()
  expect(call).not.toHaveBeenCalled()
  expect(await create(endpoint, () => null).openMedia(resource)).toBeNull()
  file.name = "document.html"
  expect(await manager.openMedia(resource)).toBeNull()
  expect((await manager.readResource(resource)).mimeType).toBe("text/html")
})

test("a stalled consumer has bounded read-ahead and can cancel or seek without closing sibling ranges", async () => {
  const { manager, reads } = fixture(1024 ** 3)
  const { id } = (await manager.openMedia(resource))!
  const first = (await manager.mediaResponse(id, request("bytes=0-"))).body!.getReader()
  await first.read()
  await nextTurn()
  expect(reads).toHaveLength(1)
  expect(reads[0]).toMatchObject({ offset: 0, length: 64 * 1024 })
  await first.read()
  await first.read()
  await nextTurn()
  expect(reads).toHaveLength(6)
  expect(reads[2]).toMatchObject({ offset: 128 * 1024, length: FILE_CHUNK_BYTES })
  await first.cancel()
  const second = await manager.mediaResponse(id, request("bytes=-1"))
  expect([...new Uint8Array(await second.arrayBuffer())]).toEqual([255])
  expect(reads.at(-1)?.offset).toBe(1024 ** 3 - 1)
})

test.each(["request", "reader", "release", "close"])("%s cancellation stops pending reads and rejects stale URLs", async mode => {
  const signals: AbortSignal[] = []
  const gate = Promise.withResolvers<Uint8Array>()
  const { manager, endpoint } = fixture(8 * FILE_CHUNK_BYTES, async (_, signal) => { signals.push(signal); return gate.promise })
  const { id } = (await manager.openMedia(resource))!
  expect((await create(endpoint).mediaResponse(id, request())).status).toBe(404)
  const lifetime = new AbortController()
  const reader = (await manager.mediaResponse(id, request("bytes=0-", "GET", lifetime.signal))).body!.getReader()
  const pending = reader.read().catch(() => "aborted")
  await nextTurn()
  expect(signals.length).toBeGreaterThan(0)
  if (mode === "reader") await reader.cancel()
  if (mode === "request") lifetime.abort()
  if (mode === "release") await manager.releaseMedia(id)
  if (mode === "close") await manager.close()
  expect(signals.every(s => s.aborted)).toBe(true)
  expect(await pending).toEqual(mode === "reader" ? { done: true, value: undefined } : "aborted")
  gate.resolve(new Uint8Array(FILE_CHUNK_BYTES))
  if (mode === "release" || mode === "close") expect((await manager.mediaResponse(id, request())).status).toBe(404)
})

test("a short later read interrupts earlier pending reads", async () => {
  const gate = Promise.withResolvers<Uint8Array>()
  const { manager } = fixture(2 * FILE_CHUNK_BYTES, async ({ offset }) => offset ? new Uint8Array(0) : gate.promise)
  const { id } = (await manager.openMedia(resource))!
  const response = await manager.mediaResponse(id, request())
  await expect(response.arrayBuffer()).rejects.toThrow("File changed")
  gate.resolve(new Uint8Array(FILE_CHUNK_BYTES))
})

test("multiple players share a read budget and revoked requests never enter RPC when capacity returns", async () => {
  const gate = Promise.withResolvers<Uint8Array>()
  const { manager, reads } = fixture(10 * FILE_CHUNK_BYTES, () => gate.promise)
  const players = await Promise.all(Array.from({ length: 6 }, async () => {
    const { id } = (await manager.openMedia(resource))!
    const response = await manager.mediaResponse(id, request())
    return { id, reading: response.body!.getReader().read().catch(() => "aborted") }
  }))
  await nextTurn()
  expect(reads).toHaveLength(16)
  await Promise.all(players.map(player => manager.releaseMedia(player.id)))
  gate.resolve(new Uint8Array(FILE_CHUNK_BYTES))
  expect(await Promise.all(players.map(player => player.reading))).toEqual(Array(6).fill("aborted"))
  await nextTurn()
  expect(reads).toHaveLength(16)
})

test("a document closed during asynchronous URL registration cannot publish a late preview", async () => {
  const { endpoint } = fixture()
  const resolving = Promise.withResolvers<string>()
  const registered = Promise.withResolvers<string>()
  const manager = create(endpoint, id => {
    registered.resolve(id)
    return resolving.promise
  })
  const opening = manager.openMedia(resource)
  const id = await registered.promise
  await manager.close()
  resolving.resolve(mediaUrl(id))
  await expect(opening).rejects.toThrow("closed")
  expect((await manager.mediaResponse(id, request())).status).toBe(404)
})

test("an audio seek through file RPC detects a changed file between requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-media-"))
  const path = join(dir, "sound.wav")
  const service = new FilesService(async () => dir)
  const rpc = new FilesRpcClient(async (receive, fail) => {
    const channel = new FilesChannel(service, async bytes => receive(bytes), () => {}, error => fail(error as Error))
    return { send: async bytes => channel.receive(bytes), close: () => channel.close() }
  })
  const manager = create(rpc)
  try {
    await writeFile(path, "0123456789")
    const media = (await manager.openMedia({ target, sessionId: "session", uri: "sound.wav" }))!
    expect(media.mimeType).toBe("audio/wav")
    expect(await (await manager.mediaResponse(media.id, request("bytes=4-8"))).text()).toBe("45678")
    await utimes(path, 10, 10)
    const seek = await manager.mediaResponse(media.id, request("bytes=-2"))
    await expect(seek.arrayBuffer()).rejects.toThrow("changed")
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
})
