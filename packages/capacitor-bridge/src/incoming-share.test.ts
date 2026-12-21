import { expect, test, vi } from "vitest"
import type { ShareReceivedEvent } from "@capgo/capacitor-share-target"
import type { IncomingShare } from "@deskfleet/client/incoming-share"
import {
  createCapacitorIncomingShareApi,
  type IncomingShareBridgePlugin,
  type ShareTargetPlugin,
} from "./incoming-share.ts"

function setup() {
  let emit: ((event: ShareReceivedEvent) => void) | undefined
  const remove = vi.fn(async () => {})
  const shareTarget: ShareTargetPlugin = {
    addListener: vi.fn(async (_event, listener) => {
      emit = listener
      return { remove }
    }),
  }
  let counter = 0
  const bridge = {
    shareImport: vi.fn<IncomingShareBridgePlugin["shareImport"]>(async ({ files }) => {
      const id = `share-${++counter}`
      const share: IncomingShare = {
        id,
        createdAt: "2026-12-21T00:00:00.000Z",
        files: files.map((file, index) => ({
          id: `file-${index + 1}`,
          name: file.name,
          size: 42,
          mimeType: file.mimeType,
          path: `/@shared/${id}/${file.name}`,
        })),
      }
      return { share }
    }),
    shareDiscard: vi.fn<IncomingShareBridgePlugin["shareDiscard"]>(async () => {}),
  } satisfies IncomingShareBridgePlugin
  const api = createCapacitorIncomingShareApi(shareTarget, bridge)
  return { api, bridge, remove, emit: (event: ShareReceivedEvent) => emit?.(event) }
}

test("imports shareReceived files, queues them in order, notifies listeners, and discards explicitly", async () => {
  const { api, bridge, emit } = setup()
  const onPending = vi.fn()
  const unsubscribe = api.onPending(onPending)

  await vi.waitFor(() => expect(emit).toBeDefined())
  emit({
    title: "",
    texts: [],
    files: [{ uri: "file:///inbox/1/report.pdf", name: "report.pdf", mimeType: "application/pdf" }],
  })
  emit({
    title: "",
    texts: [],
    files: [{ uri: "file:///inbox/2/photo.png", name: "photo.png", mimeType: "image/png" }],
  })

  await vi.waitFor(() => expect(onPending).toHaveBeenCalledTimes(2))
  const first = await api.takePending()
  expect(first?.id).toBe("share-1")
  expect(first?.files[0]?.path).toBe("/@shared/share-1/report.pdf")
  const second = await api.takePending()
  expect(second?.id).toBe("share-2")
  expect(await api.takePending()).toBeUndefined()

  await api.discard("share-1")
  expect(bridge.shareDiscard).toHaveBeenCalledExactlyOnceWith({ shareId: "share-1" })

  unsubscribe()
  emit({
    title: "",
    texts: [],
    files: [{ uri: "file:///inbox/3/notes.txt", name: "notes.txt", mimeType: "text/plain" }],
  })
  await vi.waitFor(() => expect(bridge.shareImport).toHaveBeenCalledTimes(3))
  expect(onPending).toHaveBeenCalledTimes(2)
  await api.dispose()
})

test("ignores shareReceived events with no files and cleans up queued shares on dispose", async () => {
  const { api, bridge, remove, emit } = setup()
  await vi.waitFor(() => expect(emit).toBeDefined())
  emit({ title: "Note", texts: ["hello"], files: [] })
  expect(await api.takePending()).toBeUndefined()
  expect(bridge.shareImport).not.toHaveBeenCalled()

  emit({
    title: "",
    texts: [],
    files: [{ uri: "file:///inbox/1/a.txt", name: "a.txt", mimeType: "text/plain" }],
  })
  await vi.waitFor(() => expect(bridge.shareImport).toHaveBeenCalledTimes(1))
  await api.dispose()
  expect(remove).toHaveBeenCalledOnce()
  expect(bridge.shareDiscard).toHaveBeenCalledExactlyOnceWith({ shareId: "share-1" })
})
