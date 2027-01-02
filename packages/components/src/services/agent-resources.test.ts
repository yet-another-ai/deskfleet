import { getClient } from "@deskfleet/client/platform"
import { expect, test, vi } from "vitest"
import { downloadPreview, fileResourceLines, isFileResource } from "./agent-resources.ts"

test("mobile network previews open in the system browser without fetching through the file bridge", async () => {
  const openExternal = vi.fn().mockResolvedValue(undefined)
  const client = { ...getClient(), mobile: true, openExternal }
  const preview = { name: "Image", url: () => "https://example.org/preview.jpg" }
  await downloadPreview(client, preview, "Unavailable")
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.org/preview.jpg")
  await expect(downloadPreview(client, { ...preview, url: () => "file:///private" }, "Unavailable")).rejects.toThrow("Unavailable")
  expect(openExternal).toHaveBeenCalledOnce()
})

test("mobile blob downloads use a single filename and preserve binary bytes", async () => {
  const saveBytes = vi.fn().mockResolvedValue(null)
  const client = getClient()
  const data = new Uint8Array([1, 2, 255])
  vi.mocked(fetch).mockResolvedValueOnce(new Response(data, { headers: { "content-type": "audio/mpeg" } }))
  await downloadPreview({ ...client, mobile: true, files: { ...client.files!, saveBytes } }, {
    name: "Clip: a/b | b?... ", url: () => "blob:recording",
  }, "Unavailable")
  expect(saveBytes).toHaveBeenCalledExactlyOnceWith("Clip_ a_b _ b_.mp3", data)
})

test("mobile downloads prefer client.application.shareFile when available", async () => {
  const shareFile = vi.fn().mockResolvedValue(undefined)
  const saveBytes = vi.fn().mockResolvedValue("/Documents/ignored.png")
  const client = getClient()
  const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  await downloadPreview({
    ...client,
    mobile: true,
    application: { restart: async () => {}, shareFile },
    files: { ...client.files!, saveBytes },
  }, {
    name: "Image", data, mimeType: "image/png", url: vi.fn(),
  }, "Unavailable")
  expect(shareFile).toHaveBeenCalledExactlyOnceWith({ name: "Image.png", data, mimeType: "image/png" })
  expect(saveBytes).not.toHaveBeenCalled()

  shareFile.mockClear()
  await downloadPreview({
    ...client,
    mobile: true,
    application: { restart: async () => {}, shareFile },
  }, {
    name: "Demo v1.2", data, mimeType: "video/mp4", url: vi.fn(),
  }, "Unavailable")
  expect(shareFile).toHaveBeenCalledExactlyOnceWith({ name: "Demo v1.2.mp4", data, mimeType: "video/mp4" })
})

test("mobile downloads keep a long filename's extension and acknowledge only committed files", async () => {
  const client = getClient()
  const saveBytes = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("/Documents/file.png")
  const haptic = vi.fn()
  const host = { ...client, mobile: true, files: { ...client.files!, saveBytes }, haptic }
  const preview = { name: "图".repeat(100) + ".png", data: new Uint8Array(), url: vi.fn() }
  await downloadPreview(host, preview, "Unavailable")
  expect(haptic).not.toHaveBeenCalled()
  await downloadPreview(host, preview, "Unavailable")
  const name = saveBytes.mock.calls[0]![0]
  expect(name).toMatch(/^图+\.png$/u)
  expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(240)
  expect(haptic).toHaveBeenCalledExactlyOnceWith("activate")
  expect(preview.url).not.toHaveBeenCalled()
})

test.each([
  "main.ts:0", "main.ts:2:0", "main.ts:0:2", "main.ts:02", "main.ts:2:03",
  "main.ts:9007199254740992", "main.ts:2:9007199254740992",
  "main.ts#L0", "main.ts#L02", "main.ts#L3-L2", "main.ts#L2-L0",
  "main.ts#L9007199254740992", "main.ts#L2-L9007199254740992", "main.ts#L2-Lx", "main.ts#L2#extra",
  "C:12", "C:12:3", "literal%23L2", "literal%3A2", "main.ts#preview",
])("does not invent a line selection for %s", uri => {
  expect(fileResourceLines(uri)).toBeUndefined()
})

test("a non-line fragment preserves a valid colon location without decoding the path", () => {
  expect(fileResourceLines("a%20b.ts:12:3#preview")).toEqual({ start: 12, end: 12 })
  expect(fileResourceLines("file:///a%23b.ts:12#L8")).toEqual({ start: 8, end: 8 })
})

test.each(["main.ts:12#L8", "main.ts:12:3#preview", "./main.ts#L12-L20", "C:/work/main.ts:12#L8"])("classifies %s as a file resource", uri => {
  expect(isFileResource(uri)).toBe(true)
})

test.each(["javascript:12#L8", "javascript:alert(1)#L12", "data:text/plain,test#L2", "https://example.org/main.ts:12#L8", "#L12"])("does not reinterpret the URL %s as a file resource", uri => {
  expect(isFileResource(uri)).toBe(false)
})
