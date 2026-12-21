import type { PluginListenerHandle } from "@capacitor/core"
import type { ShareReceivedEvent, SharedFile } from "@capgo/capacitor-share-target"
import type { IncomingShare, IncomingShareApi } from "@deskfleet/client/incoming-share"

export interface ShareTargetPlugin {
  addListener(
    eventName: "shareReceived",
    listenerFunc: (event: ShareReceivedEvent) => void,
  ): Promise<PluginListenerHandle>
}

export interface IncomingShareBridgePlugin {
  shareImport(options: { files: SharedFile[] }): Promise<{ share?: IncomingShare }>
  shareDiscard(options: { shareId: string }): Promise<void>
}

export interface CapacitorIncomingShare extends IncomingShareApi {
  dispose(): Promise<void>
}

/**
 * Platform-agnostic Capacitor adapter shared by iOS and Android.
 * `@capgo/capacitor-share-target` owns OS share event reception (iOS App Group /
 * foreground resume and Android SEND / SEND_MULTIPLE intents), while the host
 * bridge imports those files into the private `/@shared` root so
 * `CapacitorFilesEndpoint` can stream them without full-file JS buffers.
 */
export function createCapacitorIncomingShareApi(
  shareTarget: ShareTargetPlugin,
  bridge: IncomingShareBridgePlugin,
): CapacitorIncomingShare {
  const listeners = new Set<() => void>()
  const pending: IncomingShare[] = []
  let disposed = false
  let importing: Promise<void> = Promise.resolve()

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const handleReceived = (event: ShareReceivedEvent): void => {
    if (disposed) return
    const files = (event.files ?? []).filter(file => typeof file?.uri === "string" && file.uri.trim().length > 0)
    if (!files.length) return
    importing = importing
      .then(async () => {
        if (disposed) return
        const result = await bridge.shareImport({ files })
        if (!result.share?.files.length) return
        if (disposed) {
          await bridge.shareDiscard({ shareId: result.share.id }).catch(() => {})
          return
        }
        pending.push(result.share)
        notify()
      })
      .catch(error => {
        console.error("Could not import incoming share", error)
      })
  }

  const listenerReady = shareTarget.addListener("shareReceived", handleReceived)
    .then(handle => {
      if (disposed) {
        void handle.remove().catch(() => {})
        return undefined
      }
      return handle
    })
    .catch(error => {
      console.error("Could not attach share target listener", error)
      return undefined
    })

  return {
    async takePending() {
      await listenerReady
      await importing
      return pending.shift()
    },
    async discard(shareId) {
      await bridge.shareDiscard({ shareId })
    },
    onPending(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async dispose() {
      disposed = true
      listeners.clear()
      const handle = await listenerReady
      await handle?.remove()
      await importing
      const remaining = pending.splice(0)
      await Promise.allSettled(remaining.map(share => bridge.shareDiscard({ shareId: share.id })))
    },
  }
}
