import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import { IncomingShareController, receiveIncomingShareUrl, setIncomingShareManifestHandler } from "./incoming-share.ts"

const roots: string[] = []
afterEach(async () => {
  setIncomingShareManifestHandler(undefined)
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "deskfleet-incoming-share-"))
  roots.push(root)
  const source = join(root, "source.txt")
  await writeFile(source, "shared bytes")
  const manifest = join(root, "manifest.json")
  await writeFile(manifest, JSON.stringify({ files: [{ id: "f1", name: "report.txt", path: source, mimeType: "text/plain" }] }))
  return { root, source, manifest, userData: join(root, "user-data") }
}

test("imports extension manifests, serves bounded chunks, and discards imported copies", async () => {
  const { source, manifest, userData } = await fixture()
  const onChange = vi.fn()
  const controller = new IncomingShareController(userData, onChange)
  await controller.importManifest(manifest)
  expect(onChange).toHaveBeenCalledTimes(1)

  const share = controller.takePending()
  expect(share?.files).toHaveLength(1)
  expect(share?.files[0]).toMatchObject({ name: "report.txt", size: 12, mimeType: "text/plain" })
  expect(share?.files[0]!.path).not.toBe(source)
  expect(controller.takePending()).toBeUndefined()

  const first = await controller.readFileChunk({ shareId: share!.id, fileId: share!.files[0]!.id, offset: 0, length: 6 })
  expect(first.bytes).toBe(6)
  expect(Buffer.from(first.data, "base64").toString("utf8")).toBe("shared")
  const second = await controller.readFileChunk({ shareId: share!.id, fileId: share!.files[0]!.id, offset: 6, length: 64 })
  expect(Buffer.from(second.data, "base64").toString("utf8")).toBe(" bytes")
  await expect(controller.readFileChunk({ shareId: share!.id, fileId: "missing", offset: 0, length: 1 })).rejects.toThrow("not found")
  await expect(controller.readFileChunk({ shareId: share!.id, fileId: share!.files[0]!.id, offset: 0, length: 1024 * 1024 })).rejects.toThrow("range")

  const directory = dirname(share!.files[0]!.path)
  expect(existsSync(directory)).toBe(true)
  await controller.discard(share!.id)
  expect(existsSync(directory)).toBe(false)
  await controller.close()
})

test("invalid manifests and unsupported sources leave no pending share", async () => {
  const { root, userData } = await fixture()
  const controller = new IncomingShareController(userData)
  const directory = join(root, "directory")
  await mkdir(directory)
  const manifest = join(root, "invalid.json")
  await writeFile(manifest, JSON.stringify({ files: [{ id: "f1", name: "folder", path: directory }] }))
  await expect(controller.importManifest(manifest)).rejects.toThrow("unavailable")
  expect(controller.takePending()).toBeUndefined()
  await expect(controller.importManifest(join(root, "missing.json"))).rejects.toThrow()
})

test("duplicate shared names remain distinct in the imported directory", async () => {
  const { root, source, userData } = await fixture()
  const manifest = join(root, "duplicates.json")
  await writeFile(manifest, JSON.stringify({ files: [
    { id: "f1", name: "notes.txt", path: source },
    { id: "f2", name: "notes.txt", path: source },
  ] }))
  const controller = new IncomingShareController(userData)
  await controller.importManifest(manifest)
  const share = controller.takePending()!
  expect(share.files.map(file => file.name)).toEqual(["notes.txt", "notes (1).txt"])
  expect(await readFile(share.files[1]!.path, "utf8")).toBe("shared bytes")
})

test("macOS share URLs route only exact DeskFleet share callbacks", () => {
  const received: string[] = []
  setIncomingShareManifestHandler(path => { received.push(path) })
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://share?manifest=%2Ftmp%2Fshare.json")).toBe(true)
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://share?manifest=%2Ftmp%2Fshare.json")).toBe(true)
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://auth/callback#loginCode=1")).toBe(false)
  expect(receiveIncomingShareUrl("https://deskfleet.example/share?manifest=%2Ftmp%2Fshare.json")).toBe(false)
  expect(received).toEqual(["/tmp/share.json", "/tmp/share.json"])
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://share?manifest=relative.json")).toBe(true)
  expect(received).toHaveLength(2)
})
