import { provide, type Container } from "injeca"
import { incomingShareEvents } from "../../shared/ipc-events.ts"
import { IncomingShareController, isIncomingShareBatchId } from "./incoming-share-controller.ts"
import { handleApi } from "./ipc.ts"
import { incomingShareCoreKey, mainIpcCoreKey } from "./keys.ts"

const queuedBatches: string[] = []
let batchHandler: ((batch: string) => void) | undefined

/** Routes macOS `ai.yetanother.deskfleet://share?batch=...` URLs before or after app startup. */
export function receiveIncomingShareUrl(value: string): boolean {
  let url: URL
  try { url = new URL(value) } catch { return false }
  if (url.protocol !== "ai.yetanother.deskfleet:" || url.host !== "share" || url.username || url.password) return false
  const batch = url.searchParams.get("batch")?.trim()
  if (!isIncomingShareBatchId(batch)) return true
  if (batchHandler) batchHandler(batch)
  else queuedBatches.push(batch)
  return true
}

export function setIncomingShareBatchHandler(handler: ((batch: string) => void) | undefined): () => void {
  batchHandler = handler
  if (handler) {
    for (const batch of queuedBatches.splice(0)) handler(batch)
  }
  return () => { if (batchHandler === handler) batchHandler = undefined }
}

/** Registers the renderer-facing macOS share handoff API owned by the main process. */
export function provideIncomingShare(container: Container, options: { onChange?: () => void } = {}) {
  return provide(container, incomingShareCoreKey, {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn, on, effect }) {
      const controller = new IncomingShareController({ onChange: options.onChange })
      let queue: Promise<void> = Promise.resolve()
      effect(() => setIncomingShareBatchHandler(batch => {
        queue = queue
          .then(() => controller.importBatch(batch))
          .catch(error => console.error("Could not import shared files", error))
      }))
      effect(() => handleApi(dependsOn.ctx, incomingShareEvents, {
        takePending: () => controller.takePending() ?? null,
        discard: async shareId => { await controller.discard(shareId) },
      }))
      on("stop", () => controller.close())
      return controller
    },
  })
}
