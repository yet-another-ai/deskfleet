import { expect, test, vi } from "vitest"
import {
  INCOMING_SHARE_FILE_CHUNK_BYTES,
  decodeIncomingShareChunk,
  isIncomingShareUrl,
  readIncomingShareFile,
} from "./incoming-share.ts"

test("shared file reads cross host boundaries in bounded base64 chunks", async () => {
  const original = Uint8Array.from({ length: INCOMING_SHARE_FILE_CHUNK_BYTES + 3 }, (_, index) => index % 251)
  const read = vi.fn(async (_shareId: string, _fileId: string, offset: number, length: number) => {
    const slice = original.subarray(offset, Math.min(original.length, offset + length))
    let binary = ""
    for (let index = 0; index < slice.length; index += 8192) {
      binary += String.fromCharCode(...slice.subarray(index, index + 8192))
    }
    return { data: btoa(binary), bytes: slice.byteLength }
  })
  await expect(readIncomingShareFile("share", "file", read)).resolves.toEqual(original)
  expect(read).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenNthCalledWith(1, "share", "file", 0, INCOMING_SHARE_FILE_CHUNK_BYTES)
  expect(read).toHaveBeenNthCalledWith(2, "share", "file", INCOMING_SHARE_FILE_CHUNK_BYTES, INCOMING_SHARE_FILE_CHUNK_BYTES)
})

test("empty shared files finish with the first empty chunk", async () => {
  const read = vi.fn(async () => ({ data: "", bytes: 0 }))
  await expect(readIncomingShareFile("share", "empty", read)).resolves.toEqual(new Uint8Array())
  expect(read).toHaveBeenCalledTimes(1)
})

test("malformed shared chunks are rejected", async () => {
  expect(() => decodeIncomingShareChunk("not base64!")).toThrow()
  await expect(readIncomingShareFile("share", "file", async () => ({ data: "AA==", bytes: 2 }))).rejects.toThrow("does not match")
  await expect(readIncomingShareFile("share", "file", async () => ({ data: "", bytes: -1 }))).rejects.toThrow("chunk size")
})

test("only DeskFleet share URLs trigger the incoming share listener", () => {
  expect(isIncomingShareUrl("ai.yetanother.deskfleet://share")).toBe(true)
  expect(isIncomingShareUrl("ai.yetanother.deskfleet://share?manifest=%2Ftmp%2Fshare.json")).toBe(true)
  expect(isIncomingShareUrl("ai.yetanother.deskfleet://auth/callback#loginCode=1")).toBe(false)
  expect(isIncomingShareUrl("https://deskfleet.example/share")).toBe(false)
  expect(isIncomingShareUrl("not a url")).toBe(false)
})
