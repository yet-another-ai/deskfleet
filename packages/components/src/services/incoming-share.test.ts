import { afterEach, expect, test, vi } from "vitest"
import type { FileTransfer } from "@deskfleet/client/files"
import { pendingSessionShare, setPendingSessionShare, takePendingSessionShare, trackIncomingShareTransfers } from "./incoming-share.ts"

afterEach(() => {
  setPendingSessionShare(undefined)
})

test("a dismissed share releases staging when the queue resets before its first snapshot", async () => {
  const snapshot = Promise.withResolvers<FileTransfer[]>()
  let publish!: (rows: FileTransfer[]) => void
  const unsubscribe = vi.fn()
  const discard = vi.fn(async () => {})
  trackIncomingShareTransfers({
    filesApi: { transfers: () => snapshot.promise, onChanged(listener) { publish = listener; return unsubscribe } },
    shareId: "share-1", jobIds: ["task-1"], discard,
  })
  publish([])
  snapshot.resolve([])
  await snapshot.promise
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
})

test("setPendingSessionShare discards a previously queued share with a different id", () => {
  const discard = vi.fn(async () => {})
  setPendingSessionShare({
    shareId: "share-1",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "10",
    files: [{ id: "file-1", name: "a.txt", size: 1, path: "/@shared/share-1/a.txt" }],
    message: "first",
  })
  setPendingSessionShare({
    shareId: "share-2",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "11",
    files: [{ id: "file-2", name: "b.txt", size: 1, path: "/@shared/share-2/b.txt" }],
    message: "second",
  }, discard)
  expect(discard).toHaveBeenCalledExactlyOnceWith("share-1")
  expect(pendingSessionShare.value?.shareId).toBe("share-2")
})

test("setPendingSessionShare does not discard when replacing with the same share id", () => {
  const discard = vi.fn(async () => {})
  const share = {
    shareId: "share-1",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "10",
    files: [{ id: "file-1", name: "a.txt", size: 1, path: "/@shared/share-1/a.txt" }],
    message: "first",
  }
  setPendingSessionShare(share)
  setPendingSessionShare({ ...share, message: "updated" }, discard)
  expect(discard).not.toHaveBeenCalled()
  expect(pendingSessionShare.value?.message).toBe("updated")
})

test("takePendingSessionShare only releases a matching team, machine, and session", () => {
  setPendingSessionShare({
    shareId: "share-1",
    teamId: "team-1",
    machineId: "m1",
    sessionId: "10",
    files: [{ id: "file-1", name: "a.txt", size: 1, path: "/@shared/share-1/a.txt" }],
    message: "",
  })
  expect(takePendingSessionShare("team-2", "m1", "10")).toBeUndefined()
  expect(takePendingSessionShare("team-1", "m2", "10")).toBeUndefined()
  expect(takePendingSessionShare("team-1", "m1", "11")).toBeUndefined()
  expect(takePendingSessionShare("team-1", "m1", "10")).toMatchObject({ shareId: "share-1", message: "" })
  expect(pendingSessionShare.value).toBeUndefined()
})
