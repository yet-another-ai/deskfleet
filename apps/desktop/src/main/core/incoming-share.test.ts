import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import { IncomingShareController } from "./incoming-share-controller.ts"
import {
  parseIncomingShareArgs,
  receiveIncomingShareArgs,
  receiveIncomingShareUrl,
  setIncomingShareBatchHandler,
  setIncomingSharePathsHandler,
  stripIncomingShareArgs,
} from "./incoming-share.ts"

// The share handlers run without the Electron IPC host in these tests.
vi.mock("electron", () => ({}))

const BATCH_ID = "DeskFleetShare-11111111-2222-3333-4444-555555555555"
const roots: string[] = []
afterEach(async () => {
  setIncomingShareBatchHandler(undefined)
  setIncomingSharePathsHandler(undefined)
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "deskfleet-incoming-share-"))
  roots.push(root)
  const containerTmp = join(root, "container-tmp")
  const batchDir = join(containerTmp, BATCH_ID)
  await mkdir(batchDir, { recursive: true })
  return { root, containerTmp, batchDir }
}

test("serves sandboxed extension batch files in place and removes the batch on discard", async () => {
  const { containerTmp, batchDir } = await fixture()
  const filePath = join(batchDir, "report.txt")
  await writeFile(filePath, "shared bytes")
  const onChange = vi.fn()
  const controller = new IncomingShareController({ onChange, batchRoots: [containerTmp] })

  await controller.importBatch(BATCH_ID)
  await controller.importBatch(BATCH_ID) // Duplicate delivery is a no-op
  expect(onChange).toHaveBeenCalledTimes(1)

  const share = controller.takePending()!
  expect(share.id).toBe(BATCH_ID)
  expect(share.files).toMatchObject([{ name: "report.txt", size: 12, path: filePath }])
  expect(await readFile(share.files[0]!.path, "utf8")).toBe("shared bytes")
  expect(controller.takePending()).toBeUndefined()

  await controller.discard(share.id)
  expect(existsSync(batchDir)).toBe(false)
  await controller.close()
})

test("rejects invalid batch IDs, symlinks, and subdirectories inside a batch", async () => {
  const { root, containerTmp, batchDir } = await fixture()
  const controller = new IncomingShareController({ batchRoots: [containerTmp] })

  await expect(controller.importBatch("../outside")).rejects.toThrow("Invalid")
  await expect(controller.importBatch("DeskFleetShare-deadbeef")).rejects.toThrow("unavailable")

  const secret = join(root, "secret.txt")
  await writeFile(secret, "private key")
  await symlink(secret, join(batchDir, "escape-link"))
  await expect(controller.importBatch(BATCH_ID)).rejects.toThrow("unavailable")
  await rm(join(batchDir, "escape-link"))

  await mkdir(join(batchDir, "folder"))
  await expect(controller.importBatch(BATCH_ID)).rejects.toThrow("unavailable")
  expect(controller.takePending()).toBeUndefined()
})

test("sweeps stale extension batch directories older than 24 hours", async () => {
  const { containerTmp } = await fixture()
  const now = Date.parse("2026-12-22T00:00:00.000Z")
  const oldBatch = join(containerTmp, "DeskFleetShare-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
  const freshBatch = join(containerTmp, "DeskFleetShare-12345678-1234-1234-1234-1234567890ab")
  await mkdir(oldBatch, { recursive: true })
  await mkdir(freshBatch, { recursive: true })
  const oldTime = new Date(now - 48 * 60 * 60 * 1000)
  await utimes(oldBatch, oldTime, oldTime)

  const controller = new IncomingShareController({ batchRoots: [containerTmp], now: () => now })
  await controller.sweepStale()
  expect(existsSync(oldBatch)).toBe(false)
  expect(existsSync(freshBatch)).toBe(true)
})

test("macOS share URLs queue valid batch IDs before startup and ignore non-share URLs", () => {
  const received: string[] = []
  const second = "DeskFleetShare-22222222-3333-4444-5555-666666666666"
  expect(receiveIncomingShareUrl(`ai.yetanother.deskfleet://share?batch=${BATCH_ID}`)).toBe(true)
  const dispose = setIncomingShareBatchHandler(batch => { received.push(batch) })
  expect(receiveIncomingShareUrl(`ai.yetanother.deskfleet://share?batch=${second}`)).toBe(true)
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://share?batch=../etc/passwd")).toBe(true)
  expect(receiveIncomingShareUrl("ai.yetanother.deskfleet://auth/callback#loginCode=1")).toBe(false)
  expect(receiveIncomingShareUrl("https://deskfleet.example/share?batch=DeskFleetShare-1")).toBe(false)
  expect(received).toEqual([BATCH_ID, second])
  dispose()
  expect(receiveIncomingShareUrl(`ai.yetanother.deskfleet://share?batch=${BATCH_ID}`)).toBe(true)
  expect(received).toHaveLength(2)
})

test("CLI --share serves regular files in place without copying or deleting source files on discard", async () => {
  const { root } = await fixture()
  const source = join(root, "quarterly-report.pdf")
  await writeFile(source, "pdf-bytes")
  const onChange = vi.fn()
  const controller = new IncomingShareController({ onChange, batchRoots: [] })

  await controller.importPaths([source, source])
  expect(onChange).toHaveBeenCalledTimes(1)
  const share = controller.takePending()!
  expect(share.id).toMatch(/^cli-/u)
  expect(share.files).toMatchObject([{ name: "quarterly-report.pdf", size: 9, path: source }])

  await controller.discard(share.id)
  expect(existsSync(source)).toBe(true)

  const link = join(root, "link.pdf")
  await symlink(source, link)
  await expect(controller.importPaths([link])).rejects.toThrow("unavailable")
  await controller.close()
  expect(existsSync(source)).toBe(true)
})

test("CLI --share args parse absolute paths, ignore flags, strip on relaunch, and queue before startup", async () => {
  const { root } = await fixture()
  const first = join(root, "a.pdf")
  const second = join(root, "b.png")
  expect(parseIncomingShareArgs(["--use-mock-keychain", "--share", first, "--flag", second, "relative.txt"])).toEqual([first, second])
  expect(stripIncomingShareArgs(["--use-mock-keychain", "--share", first])).toEqual(["--use-mock-keychain"])

  const batches: (readonly string[])[] = []
  expect(receiveIncomingShareArgs(["--share", first])).toBe(true)
  const dispose = setIncomingSharePathsHandler(paths => { batches.push(paths) })
  expect(receiveIncomingShareArgs(["--share", second])).toBe(true)
  expect(receiveIncomingShareArgs(["--unrelated"])).toBe(false)
  expect(batches).toEqual([[first], [second]])
  dispose()
})
