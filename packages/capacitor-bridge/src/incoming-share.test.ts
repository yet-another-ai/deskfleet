import { expect, test, vi } from "vitest"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import { createCapacitorIncomingShareApi, type IncomingShareBridgePlugin } from "./incoming-share.ts"

const share: IncomingShare = {
  id: "share-1",
  createdAt: "2026-12-17T10:00:00.000Z",
  files: [{ id: "file-1", name: "report.pdf", size: 3, mimeType: "application/pdf", path: "/Documents/Shared/share-1/report.pdf" }],
}

function bridge() {
  return {
    sharePending: vi.fn<IncomingShareBridgePlugin["sharePending"]>(async () => ({ share })),
    shareReadFile: vi.fn<IncomingShareBridgePlugin["shareReadFile"]>(async () => ({ data: "YWJj", bytes: 3 })),
    shareDiscard: vi.fn<IncomingShareBridgePlugin["shareDiscard"]>(async () => {}),
  } satisfies IncomingShareBridgePlugin
}

test("Capacitor incoming shares read files through bounded chunks and discard explicitly", async () => {
  const plugin = bridge()
  const api = createCapacitorIncomingShareApi(plugin)
  await expect(api.takePending()).resolves.toEqual(share)
  await expect(api.readFile("share-1", "file-1")).resolves.toEqual(Uint8Array.from([97, 98, 99]))
  expect(plugin.shareReadFile).toHaveBeenCalledExactlyOnceWith({ shareId: "share-1", fileId: "file-1", offset: 0, length: 127 * 1024 })
  await api.discard("share-1")
  expect(plugin.shareDiscard).toHaveBeenCalledExactlyOnceWith({ shareId: "share-1" })
})

test("Capacitor incoming share listeners fire only while subscribed", () => {
  const api = createCapacitorIncomingShareApi(bridge())
  const listener = vi.fn()
  const unsubscribe = api.onPending(listener)
  api.notifyPending()
  expect(listener).toHaveBeenCalledTimes(1)
  unsubscribe()
  api.notifyPending()
  expect(listener).toHaveBeenCalledTimes(1)
})

test("no pending share resolves without allocating an empty share", async () => {
  const plugin = bridge()
  plugin.sharePending.mockResolvedValueOnce({})
  await expect(createCapacitorIncomingShareApi(plugin).takePending()).resolves.toBeUndefined()
})
