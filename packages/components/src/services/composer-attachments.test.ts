import { expect, test, vi } from "vitest"
import { MAX_GENERATED_TITLE_LENGTH } from "@deskfleet/protocol/titles"
import type { FilesApi, FileTarget } from "@deskfleet/client/files"
import { attachmentsFromFiles, bytesToBase64, createMachineFileAttachment, hasSubmittableText, invalidateDraftAttachmentUploads, previewPromptContent, workspacePromptAttachments, cancelAttachmentUpload, getAttachmentUploadState, hasIncompleteAttachmentUploads, retryAttachmentUpload, sessionTitleFromDraft, syncAttachmentUploads, type ComposerAttachment } from "./composer-attachments.ts"

test("local attachments encode exactly the selected bytes in modern and fallback WebViews", () => {
  const bytes = Uint8Array.from({ length: 81928 }, (_, n) => n % 256)
  for (const end of [1, 81925, 81926, 81927]) {
    const slice = bytes.subarray(1, end)
    const expected = Buffer.from(slice).toString("base64")
    const native = vi.fn(() => expected)
    Object.defineProperty(slice, "toBase64", { value: native, configurable: true })
    expect(bytesToBase64(slice)).toBe(expected)
    expect(native).toHaveBeenCalledOnce()
    Object.defineProperty(slice, "toBase64", { value: undefined })
    expect(bytesToBase64(slice)).toBe(expected)
  }
})

const pasted = (text: string): ComposerAttachment => ({
  id: "paste-1", kind: "pasted_text", text, lines: text.split(/\r\n|\r|\n/u).length,
})

test("short first-line drafts become the Session title unchanged", () => {
  expect(sessionTitleFromDraft("Fix flaky tests", [])).toBe("Fix flaky tests")
})

test("long first-message titles are truncated to the generated-title max", () => {
  const long = "Please investigate why the payment webhook retries forever and dumps a huge stack"
  expect(sessionTitleFromDraft(long, [])).toBe(long.slice(0, MAX_GENERATED_TITLE_LENGTH))
})

test("only the first line of a multi-line draft is used before truncation", () => {
  const first = "x".repeat(MAX_GENERATED_TITLE_LENGTH + 10)
  expect(sessionTitleFromDraft(`${first}\nsecond line`, [])).toBe(first.slice(0, MAX_GENERATED_TITLE_LENGTH))
})

test("empty draft falls back to the first pasted-text line", () => {
  expect(sessionTitleFromDraft("  ", [pasted("  Pasted investigation\nmore")])).toBe("Pasted investigation")
})

test("empty draft with no pasted text uses Session", () => {
  expect(sessionTitleFromDraft("", [])).toBe("Session")
})

test("empty draft with a file attachment uses the attachment name as the title", () => {
  expect(sessionTitleFromDraft(" \t ", [{ id: "img", kind: "image", name: "a.png", mimeType: "image/png", data: "AA", size: 1 }])).toBe("a.png")
  expect(sessionTitleFromDraft("", [{ id: "file", kind: "local_file", name: "notes.pdf", size: 4, bytes: new Uint8Array([1, 2, 3, 4]) }])).toBe("notes.pdf")
})

test("hasSubmittableText treats file attachments as submittable without draft text", () => {
  expect(hasSubmittableText("", [])).toBe(false)
  expect(hasSubmittableText("  ", [])).toBe(false)
  expect(hasSubmittableText("", [{ id: "img", kind: "image", name: "a.png", mimeType: "image/png", data: "AA", size: 1 }])).toBe(true)
  expect(hasSubmittableText("", [{ id: "file", kind: "local_file", name: "notes.pdf", size: 1, bytes: new Uint8Array([1]) }])).toBe(true)
  expect(hasSubmittableText("", [{ id: "machine", kind: "machine_file", name: "readme.md", path: "/repo/readme.md", uri: "file:///repo/readme.md" }])).toBe(true)
  expect(hasSubmittableText("", [pasted("   ")])).toBe(false)
  expect(hasSubmittableText("", [pasted("note")])).toBe(true)
})

test("whitespace-only pasted text is ignored for the title", () => {
  expect(sessionTitleFromDraft("", [pasted("   \n\t  ")])).toBe("Session")
})

test("multi-byte first lines truncate with the shared helper", () => {
  const text = "日本語のタイトルを十分に長くして切り詰めを確認する文章です"
  expect(sessionTitleFromDraft(text, [])).toBe(text.slice(0, MAX_GENERATED_TITLE_LENGTH))
})

test("synchronous upload startup failures become retryable instead of remaining uploading", async () => {
  const bytes = new TextEncoder().encode('{"attachment":true}')
  const item: Extract<ComposerAttachment, { kind: "local_file" }> = {
    id: "sync-upload-error", kind: "local_file", name: "data.json", mimeType: "application/json", size: bytes.byteLength, bytes,
  }
  const target: FileTarget = { kind: "local" }
  const failure = new TypeError("options.signal?.throwIfAborted is not a function")
  const uploadAttachment = vi.fn<NonNullable<FilesApi["uploadAttachment"]>>()
    .mockImplementationOnce(() => { throw failure })
    .mockResolvedValueOnce({ path: "/attachments/data.json", uri: "file:///attachments/data.json", name: item.name, size: item.size })
  const filesApi = { uploadAttachment } as unknown as FilesApi

  try {
    expect(() => syncAttachmentUploads({ attachments: [item], target, filesApi })).not.toThrow()
    expect(getAttachmentUploadState(item, target)).toMatchObject({ status: "error", error: failure.message, progress: 0 })
    expect(hasIncompleteAttachmentUploads([item], target)).toBe(true)

    syncAttachmentUploads({ attachments: [item], target, filesApi })
    expect(uploadAttachment).toHaveBeenCalledTimes(1)

    retryAttachmentUpload({ item, target, filesApi })
    await vi.waitFor(() => expect(getAttachmentUploadState(item, target)?.status).toBe("uploaded"))
    expect(uploadAttachment).toHaveBeenCalledTimes(2)
    expect(item.uploadedUri).toBe("file:///attachments/data.json")
    expect(hasIncompleteAttachmentUploads([item], target)).toBe(false)
  } finally {
    cancelAttachmentUpload(item.id)
  }
})

test("only workspace submissions include the private files-channel authorization for each selected attachment", () => {
  const picked = createMachineFileAttachment({ name: "report.txt", path: "/project/report.txt", size: 15, attachmentGrant: "picker-grant" })
  const upload: ComposerAttachment = { id: "upload", kind: "local_file", name: "clip.mp4", bytes: new Uint8Array(), size: 0,
    uploadedUri: "file:///uploads/clip.mp4", attachmentGrant: "upload-grant" }
  expect(workspacePromptAttachments([picked, upload]).map(block => block._meta?.["deskfleet/attachmentGrant"])).toEqual(["picker-grant", "upload-grant"])
  expect(previewPromptContent("", [picked, upload]).every(block => !block._meta)).toBe(true)
})

test("attachmentsFromFiles stages images as uploadable local files with image extensions", async () => {
  const bytes = new Uint8Array([137, 80, 78, 71])
  const items = await attachmentsFromFiles([
    new File([bytes], "photo.png", { type: "image/png" }),
    new File([bytes], "", { type: "image/jpeg" }),
    new File([bytes], "Screenshot", { type: "image/webp" }),
  ])
  expect(items).toEqual([
    expect.objectContaining({ kind: "local_file", name: "photo.png", mimeType: "image/png", size: 4 }),
    expect.objectContaining({ kind: "local_file", name: "image.jpg", mimeType: "image/jpeg", size: 4 }),
    expect.objectContaining({ kind: "local_file", name: "Screenshot.webp", mimeType: "image/webp", size: 4 }),
  ])
})

test("previewPromptContent renders local images from in-memory bytes and falls back to resource_link for non-images", () => {
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const pdfBytes = new Uint8Array([37, 80, 68, 70])
  const draftImg: ComposerAttachment = {
    id: "img-1",
    kind: "local_file",
    name: "screenshot.png",
    mimeType: "image/png",
    size: pngBytes.byteLength,
    bytes: pngBytes,
    uploadedUri: "file:///tmp/session-attachments/.drafts/550e8400-e29b-41d4-a716-446655440099/screenshot.png",
  }
  const pdf: ComposerAttachment = {
    id: "pdf-1",
    kind: "local_file",
    name: "spec.pdf",
    mimeType: "application/pdf",
    size: pdfBytes.byteLength,
    bytes: pdfBytes,
    uploadedUri: "file:///tmp/session-attachments/.drafts/550e8400-e29b-41d4-a716-446655440098/spec.pdf",
  }
  expect(previewPromptContent("Check both", [draftImg, pdf])).toEqual([
    { type: "image", mimeType: "image/png", data: bytesToBase64(pngBytes) },
    { type: "resource_link", uri: pdf.uploadedUri, name: "spec.pdf", mimeType: "application/pdf", size: pdfBytes.byteLength },
    { type: "text", text: "Check both" },
  ])
})

test("invalidateDraftAttachmentUploads clears only draft-scoped local_file upload metadata", () => {
  const draftItem: Extract<ComposerAttachment, { kind: "local_file" }> = {
    id: "draft-1",
    kind: "local_file",
    name: "photo.png",
    mimeType: "image/png",
    size: 4,
    bytes: new Uint8Array([1, 2, 3, 4]),
    uploadedUri: "file:///tmp/session-attachments/.drafts/550e8400-e29b-41d4-a716-446655440097/photo.png",
    uploadedTargetKey: "local:",
    attachmentGrant: "draft-grant",
  }
  const sessionItem: Extract<ComposerAttachment, { kind: "local_file" }> = {
    id: "session-1",
    kind: "local_file",
    name: "doc.png",
    mimeType: "image/png",
    size: 4,
    bytes: new Uint8Array([1, 2, 3, 4]),
    uploadedUri: "file:///tmp/session-attachments/42/doc.png",
    uploadedTargetKey: "local:",
    attachmentGrant: "session-grant",
  }
  expect(invalidateDraftAttachmentUploads([draftItem, sessionItem])).toBe(true)
  expect(draftItem.uploadedUri).toBeUndefined()
  expect(draftItem.uploadedTargetKey).toBeUndefined()
  expect(draftItem.attachmentGrant).toBeUndefined()
  expect(sessionItem.uploadedUri).toBe("file:///tmp/session-attachments/42/doc.png")
  expect(sessionItem.attachmentGrant).toBe("session-grant")
  expect(invalidateDraftAttachmentUploads([sessionItem])).toBe(false)
})
