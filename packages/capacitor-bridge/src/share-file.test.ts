import { expect, test, vi } from "vitest"
import { FILE_CHUNK_BYTES } from "@deskfleet/protocol/files"
import { createCapacitorShareFileApi, type ShareFileBridgePlugin } from "./share-file.ts"

test("createCapacitorShareFileApi stages files in bounded Base64 chunks then presents", async () => {
  const begin = vi.fn<ShareFileBridgePlugin["shareFileBegin"]>(async () => ({ exportId: "export-1" }))
  const append = vi.fn<ShareFileBridgePlugin["shareFileAppend"]>(async () => {})
  const present = vi.fn<ShareFileBridgePlugin["shareFilePresent"]>(async () => {})
  const abort = vi.fn<ShareFileBridgePlugin["shareFileAbort"]>(async () => {})
  const api = createCapacitorShareFileApi({ shareFileBegin: begin, shareFileAppend: append, shareFilePresent: present, shareFileAbort: abort })
  const payload = new Uint8Array(FILE_CHUNK_BYTES + 1_000)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251

  await api({ name: "archive.zip", mimeType: "application/zip", data: payload })

  expect(begin).toHaveBeenCalledExactlyOnceWith({ name: "archive.zip", mimeType: "application/zip" })
  expect(append).toHaveBeenCalledTimes(2)
  expect(append.mock.calls.every(([request]) => request.exportId === "export-1")).toBe(true)
  expect(append.mock.calls.every(([request]) => request.dataBase64.length <= Math.ceil(FILE_CHUNK_BYTES / 3) * 4)).toBe(true)
  const decoded = new Uint8Array(payload.length)
  let offset = 0
  for (const [request] of append.mock.calls) {
    const chunk = Uint8Array.from(atob(request.dataBase64), ch => ch.charCodeAt(0))
    decoded.set(chunk, offset)
    offset += chunk.length
  }
  expect(decoded).toEqual(payload)
  expect(present).toHaveBeenCalledExactlyOnceWith({ exportId: "export-1" })
  expect(abort).not.toHaveBeenCalled()
})

test("createCapacitorShareFileApi aborts a staged export when append fails", async () => {
  const begin = vi.fn<ShareFileBridgePlugin["shareFileBegin"]>(async () => ({ exportId: "export-2" }))
  const append = vi.fn<ShareFileBridgePlugin["shareFileAppend"]>(async () => { throw new Error("disk full") })
  const present = vi.fn<ShareFileBridgePlugin["shareFilePresent"]>(async () => {})
  const abort = vi.fn<ShareFileBridgePlugin["shareFileAbort"]>(async () => {})
  const api = createCapacitorShareFileApi({ shareFileBegin: begin, shareFileAppend: append, shareFilePresent: present, shareFileAbort: abort })

  await expect(api({ name: "video.mp4", data: new Uint8Array([1, 2, 3]) })).rejects.toThrow("disk full")
  expect(present).not.toHaveBeenCalled()
  expect(abort).toHaveBeenCalledExactlyOnceWith({ exportId: "export-2" })
})
