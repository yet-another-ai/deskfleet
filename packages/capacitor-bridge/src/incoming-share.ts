import type { PluginListenerHandle } from "@capacitor/core"
import type { ShareReceivedEvent, SharedFile } from "@capgo/capacitor-share-target"
import type { IncomingShare, IncomingShareApi } from "@deskfleet/client/incoming-share"

export interface ShareTargetPlugin {
  addListener(eventName: "shareReceived", listenerFunc: (event: ShareReceivedEvent) => void): Promise<PluginListenerHandle>
}

export interface IncomingShareBridgePlugin {
  shareImport(options: { files: SharedFile[] }): Promise<{ share?: IncomingShare }>
  shareDiscard(options: { shareId: string }): Promise<void>
}

export interface CapacitorIncomingShare extends IncomingShareApi {
  dispose(): Promise<void>
}

/** Platform-agnostic Capacitor adapter shared by iOS and Android via `@capgo/capacitor-share-target`. */
export function createCapacitorIncomingShareApi(
  shareTarget: ShareTargetPlugin,
  bridge: IncomingShareBridgePlugin,
): CapacitorIncomingShare {
  const listeners = new Set<() => void>()
  const pending: IncomingShare[] = []
  let disposed = false
  let importing = Promise.resolve()

  const listenerReady = shareTarget.addListener("shareReceived", event => {
    const files = (event.files ?? []).filter(file => typeof file?.uri === "string" && file.uri.trim().length > 0)
    if (disposed || !files.length) return
    importing = importing.then(async () => {
      if (disposed) return
      const { share } = await bridge.shareImport({ files })
      if (!share?.files.length) return
      if (disposed) { await bridge.shareDiscard({ shareId: share.id }).catch(() => {}); return }
      pending.push(share)
      for (const listener of [...listeners]) listener()
    }).catch(error => { console.error("Could not import incoming share", error) })
  }).then(handle => {
    if (!disposed) return handle
    void handle.remove().catch(() => {})
    return undefined
  }).catch(error => {
    console.error("Could not attach share target listener", error)
    return undefined
  })

  return {
    async takePending() { await listenerReady; await importing; return pending.shift() },
    async discard(shareId) { await bridge.shareDiscard({ shareId }) },
    onPending(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async dispose() {
      disposed = true
      listeners.clear()
      await (await listenerReady)?.remove()
      await importing
      await Promise.allSettled(pending.splice(0).map(share => bridge.shareDiscard({ shareId: share.id })))
    },
  }
}
