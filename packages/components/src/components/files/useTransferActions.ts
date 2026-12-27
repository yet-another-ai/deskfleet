import { onBeforeUnmount, reactive, shallowRef } from "vue"
import type { FileConflict, FileTransfer, TransferMiniApi } from "@deskfleet/client/files"

/** A receiver cleanup can outlive its cancelled row in either window. */
export function useTransferActions(api: Pick<TransferMiniApi, "retry" | "cancel">) {
  const pending = reactive(new Set<string>())
  const error = shallowRef<unknown>()
  let epoch = 0
  function reset(): void {
    epoch++
    pending.clear()
    error.value = undefined
  }
  onBeforeUnmount(reset)
  async function run(id: string, action: () => Promise<void>): Promise<void> {
    if (pending.has(id)) return
    const current = epoch
    pending.add(id)
    error.value = undefined
    try { await action() }
    catch (reason) { if (epoch === current) error.value = reason }
    finally { if (epoch === current) pending.delete(id) }
  }
  const cancel = (task: FileTransfer) => run(task.id, () => api.cancel(task.id))
  const retry = (task: FileTransfer, conflict?: FileConflict) => run(task.id, () => api.retry(task.id, conflict))
  return { pending, error, reset, cancel, retry }
}
