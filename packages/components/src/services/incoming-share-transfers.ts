import type { FilesApi, FileTransfer } from "@deskfleet/client/files"
import { TERMINAL_FILE_TRANSFER_STATES } from "./file-transfer.ts"

/**
 * Keeps the staged share alive while a dismissed desktop dialog transfers in the
 * background. Once every queued task completes, the host copy is discarded;
 * failed or cancelled transfers keep their source files for retry.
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
  let unsubscribe = () => {}
  const finish = () => {
    if (stopped) return
    stopped = true
    unsubscribe()
  }
  const check = (transfers: readonly FileTransfer[]) => {
    if (stopped) return
    const tracked = transfers.filter(task => ids.has(task.id))
    if (tracked.length < ids.size) return
    if (tracked.some(task => !TERMINAL_FILE_TRANSFER_STATES.has(task.state))) return
    finish()
    if (tracked.every(task => task.state === "completed")) {
      void options.discard(options.shareId).catch(() => {})
    }
  }
  unsubscribe = options.filesApi.onChanged(list => check(list))
  void options.filesApi.transfers().then(list => { if (!stopped) check(list) }).catch(() => {})
  return finish
}
