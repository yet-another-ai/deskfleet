import type { IncomingShare, IncomingShareApi, IncomingShareFileChunk } from "@deskfleet/client/incoming-share"
import { readIncomingShareFile } from "@deskfleet/client/incoming-share"

export interface IncomingShareBridgePlugin {
  sharePending(): Promise<{ share?: IncomingShare }>
  shareReadFile(options: { shareId: string; fileId: string; offset: number; length: number }): Promise<IncomingShareFileChunk>
  shareDiscard(options: { shareId: string }): Promise<void>
}

export interface CapacitorIncomingShare extends IncomingShareApi {
  /** Notifies the mounted account UI that the system opened a share URL. */
  notifyPending(): void
}

export function createCapacitorIncomingShareApi(plugin: IncomingShareBridgePlugin): CapacitorIncomingShare {
  const listeners = new Set<() => void>()
  return {
    async takePending() {
      const result = await plugin.sharePending()
      return result.share ?? undefined
    },
    readFile(shareId, fileId) {
      return readIncomingShareFile(shareId, fileId, (id, file, offset, length) =>
        plugin.shareReadFile({ shareId: id, fileId: file, offset, length }))
    },
    discard: async shareId => { await plugin.shareDiscard({ shareId }) },
    onPending(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notifyPending() {
      for (const listener of listeners) listener()
    },
  }
}
