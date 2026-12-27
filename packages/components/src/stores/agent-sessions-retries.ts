import { API_RETRY_STATUS_CODES } from "@deskfleet/client/api-request"
import { CentralRequestError } from "@deskfleet/client/request-diagnostics"
import { useTimeoutFn } from "@vueuse/core"
import { onScopeDispose } from "vue"

type Scope = string | undefined

export function transientRefreshFailure(reason: unknown): boolean {
  if (!(reason instanceof CentralRequestError)) return false
  const { kind, status } = reason.diagnostics
  return kind === "network" || kind === "timeout"
    || (kind === "http" && API_RETRY_STATUS_CODES.some(code => code === status))
}

/** A hint may be the last one for this Session. Keep failed Central reads
 * independently dirty, with one timer per machine and bounded concurrency. */
export function useSessionRefreshRetries(refresh: (key: Scope, attempt: number) => Promise<void>) {
  const pending = new Map<Scope, { at: number; attempt: number }>()
  const concurrency = 4
  let running = 0
  let next = Infinity
  const timer = useTimeoutFn(drain, () => Math.max(0, Math.ceil(next - performance.now())), { immediate: false })
  function schedule(key: Scope, attempt: number) {
    const at = performance.now() + Math.min(30_000, 500 * 2 ** Math.min(attempt, 6))
    pending.set(key, { at, attempt: attempt + 1 })
    if (running < concurrency && at < next) {
      next = at
      timer.start()
    }
  }
  function drain() {
    next = Infinity
    const now = performance.now()
    for (const [key, { at, attempt }] of pending) {
      if (at > now) { next = Math.min(next, at); continue }
      pending.delete(key)
      running++
      void refresh(key, attempt).finally(() => {
        running--
        if (pending.size && !timer.isPending.value) {
          next = 0
          timer.start()
        }
      })
      if (running === concurrency) return
    }
    if (pending.size) timer.start()
  }
  function cancel(key: Scope) {
    if (pending.delete(key) && !pending.size) {
      timer.stop()
      next = Infinity
    }
  }
  function clear() {
    timer.stop()
    pending.clear()
    next = Infinity
  }
  onScopeDispose(clear)
  return { schedule, cancel, clear }
}
