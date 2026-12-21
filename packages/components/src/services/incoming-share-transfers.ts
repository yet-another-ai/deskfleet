import type { FilesApi, FileTransfer } from "@deskfleet/client/files"

/**
 * Keeps the staged share alive while a dismissed dialog transfers in the
 * background. Remains subscribed across retries until every tracked job either
 * completes or is removed from the queue, then discards the host staging copy.
 */
export function trackIncomingShareTransfers(options: {
  filesApi: Pick<FilesApi, "onChanged" | "transfers">
  shareId: string
  jobIds: readonly string[]
  discard: (shareId: string) => Promise<void>
}): () => void {
  const ids = new Set(options.jobIds)
  if (!ids.size) return () => {}
  let stopped = false
  let seen = false
  let unsubscribe = () => {}
  const finish = () => {
    if (stopped) return
    stopped = true
    unsubscribe()
  }
  const check = (transfers: readonly FileTransfer[]) => {
    if (stopped) return
    const tracked = transfers.filter(task => ids.has(task.id))
    if (tracked.length > 0) seen = true
    if (seen && tracked.length === 0) {
      finish()
      void options.discard(options.shareId).catch(() => {})
      return
    }
    if (tracked.length < ids.size) return
    if (tracked.every(task => task.state === "completed")) {
      finish()
      void options.discard(options.shareId).catch(() => {})
    }
  }
  unsubscribe = options.filesApi.onChanged(list => check(list))
  void options.filesApi.transfers().then(list => { if (!stopped) check(list) }).catch(() => {})
  return finish
}
