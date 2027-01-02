import { shallowRef } from "vue"
import type { FilesApi, FileTransfer } from "@deskfleet/client/files"
import type { IncomingShareFile } from "@deskfleet/client/incoming-share"

export interface ShareSessionOption {
  id: string
  title: string
  updatedAt?: string
}

export interface ShareSessionGroup {
  machineId: string
  machineName: string
  online: boolean
  sessions: ShareSessionOption[]
}

/** Session IDs are machine-local integers, so selections always pair machineId and sessionId. */
export interface ShareSessionTarget {
  machineId: string
  sessionId: string
}

export interface PendingSessionShare {
  shareId: string
  teamId: string
  machineId: string
  sessionId: string
  files: IncomingShareFile[]
  message: string
}

/** Handed from the account-level share dialog to the selected Session surface. */
export const pendingSessionShare = shallowRef<PendingSessionShare | undefined>(undefined)

/**
 * Replace the queued Session share. When a different share was already waiting,
 * discard its staging directory so an interrupted navigation cannot orphan files
 * or silently drop a previous share without cleanup.
 */
export function setPendingSessionShare(
  target: PendingSessionShare | undefined,
  discardPrevious?: (shareId: string) => Promise<void>,
): void {
  const previous = pendingSessionShare.value
  pendingSessionShare.value = target
  if (previous && previous.shareId !== target?.shareId && discardPrevious) {
    void discardPrevious(previous.shareId).catch(() => {})
  }
}

export function takePendingSessionShare(
  teamId: string | undefined,
  machineId: string | undefined,
  sessionId: string | undefined,
): PendingSessionShare | undefined {
  const current = pendingSessionShare.value
  if (!current || current.teamId !== teamId || current.machineId !== machineId || current.sessionId !== sessionId) return undefined
  pendingSessionShare.value = undefined
  return current
}

/**
 * Keeps the staged share alive while a dismissed dialog transfers in the
 * background, discarding once every tracked job completes or leaves the queue.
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
  const done = () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    void options.discard(options.shareId).catch(() => {})
  }
  const check = (transfers: readonly FileTransfer[]) => {
    if (stopped) return
    const tracked = transfers.filter(task => ids.has(task.id))
    // Only successful enqueue calls supply IDs. Missing jobs have already left the queue.
    if (!tracked.length || (tracked.length === ids.size && tracked.every(task => task.state === "completed"))) done()
  }
  unsubscribe = options.filesApi.onChanged(check)
  void options.filesApi.transfers().then(check).catch(() => {})
  return () => { stopped = true; unsubscribe() }
}
