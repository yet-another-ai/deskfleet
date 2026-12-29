import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { SessionAttachments } from "./attachments.ts"

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])

test("adoptDrafts keeps staged draft files readable for concurrent optimistic previews until expired", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-attachments-race-")))
  context.after(async () => { await rm(root, { recursive: true, force: true }) })
  const attachments = new SessionAttachments(root)
  const draftId = "550e8400-e29b-41d4-a716-446655440001"
  const draftDir = await attachments.draftDirectory(draftId)
  const stagedPath = join(draftDir, "screenshot.png")
  await writeFile(stagedPath, PNG_BYTES)
  const stagedUri = pathToFileURL(stagedPath).href

  const adopted = await attachments.adoptDrafts("12", [
    { type: "resource_link", uri: stagedUri, name: "screenshot.png", mimeType: "image/png", size: PNG_BYTES.byteLength },
  ])
  const adoptedLink = adopted[0] as { type: "resource_link"; uri: string; name: string }
  assert.equal(fileURLToPath(adoptedLink.uri), join(await attachments.directory("12"), "screenshot.png"))
  assert.deepEqual(await readFile(fileURLToPath(adoptedLink.uri)), PNG_BYTES)

  // Optimistic PreviewViewer reads the staged .drafts URI concurrently with adoptDrafts().
  assert.deepEqual(await readFile(stagedPath), PNG_BYTES)

  // Once the draft directory ages past the stale threshold, a subsequent sweep removes it
  // without disturbing the adopted session attachment.
  const expiredAt = new Date(Date.now() - 25 * 60 * 60 * 1000)
  await utimes(draftDir, expiredAt, expiredAt)
  const freshSweep = new SessionAttachments(root)
  await freshSweep.draftDirectory("550e8400-e29b-41d4-a716-446655440002")
  await assert.rejects(readdir(draftDir), { code: "ENOENT" })
  assert.deepEqual(await readFile(fileURLToPath(adoptedLink.uri)), PNG_BYTES)
})

test("retrying a draft image after adoptDrafts never silently drops the vision image", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-attachments-retry-")))
  context.after(async () => { await rm(root, { recursive: true, force: true }) })
  const attachments = new SessionAttachments(root)
  const draftId = "550e8400-e29b-41d4-a716-446655440003"
  const draftDir = await attachments.draftDirectory(draftId)
  const stagedPath = join(draftDir, "diagram.png")
  await writeFile(stagedPath, PNG_BYTES)
  const stagedBlock = {
    type: "resource_link" as const,
    uri: pathToFileURL(stagedPath).href,
    name: "diagram.png",
    mimeType: "image/png",
    size: PNG_BYTES.byteLength,
  }

  // First attempt adopts the draft before a lost response / disconnect triggers a retry.
  await attachments.adoptDrafts("12", [stagedBlock])

  // Retrying with the same draft URI must still adopt and inline the image for vision providers.
  const retriedAdopted = await attachments.adoptDrafts("12", [stagedBlock])
  const prepared = await attachments.preparePrompt("12", retriedAdopted, { image: true })
  assert.deepEqual(prepared, [{
    type: "image",
    mimeType: "image/png",
    data: PNG_BYTES.toString("base64"),
  }])
})

test("adoptDrafts rejects missing daemon draft URIs instead of silently leaving a dead link", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-attachments-missing-")))
  context.after(async () => { await rm(root, { recursive: true, force: true }) })
  const attachments = new SessionAttachments(root)
  const draftId = "550e8400-e29b-41d4-a716-446655440004"
  const draftDir = await attachments.draftDirectory(draftId)
  const missingPath = join(draftDir, "gone.png")

  await assert.rejects(
    attachments.adoptDrafts("12", [{
      type: "resource_link",
      uri: pathToFileURL(missingPath).href,
      name: "gone.png",
      mimeType: "image/png",
      size: PNG_BYTES.byteLength,
    }]),
    /Draft attachment is no longer available: gone\.png/u,
  )
})
