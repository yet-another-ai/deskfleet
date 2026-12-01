import { useTimeoutFn } from "@vueuse/core"
import { computed, ref, watch } from "vue"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useConnectionResume } from "./useConnectionResume.ts"

/** Reopen the visible Session after its previous subscription has settled. */
export function useAgentSessionRecovery(sessionId: () => string | undefined, online: () => boolean | undefined): void {
  const agents = useAgentSessionsStore()
  const retrying = ref<string>()
  const status = computed(() => {
    const id = sessionId()
    if (!id || online() === false) return "offline"
    const view = agents.views[id]
    if (retrying.value === id || view?.syncing || agents.state === "connecting") return "opening"
    if (agents.state === "connected") return view?.error ? "disconnected" : "ready"
    if (agents.relayDeniedReason || view?.relayDeniedReason) return "denied"
    return "disconnected"
  })
  let attempts = 0
  let offlineSession: string | undefined
  const timer = useTimeoutFn(() => {
    attempts++
    reconnect()
  }, () => Math.min(1_000 * 2 ** attempts, 15_000), { immediate: false })

  function reopen(id: string): void {
    // open() can join a background refresh. Rearm only once that read completes.
    retrying.value = id
    void agents.open(id).finally(() => { if (retrying.value === id) retrying.value = undefined })
  }
  function reconnect(): void {
    const id = sessionId()
    if (id && status.value === "disconnected") reopen(id)
  }

  watch([sessionId, status], ([id, state], [previousId]) => {
    timer.stop()
    if (id !== previousId || state === "ready" || state === "offline") attempts = 0
    // A shared peer can still be opening when this Session's machine returns.
    if (state === "offline") offlineSession = id
    else if (id !== previousId || state === "denied") offlineSession = undefined
    if (id && id === offlineSession && (state === "ready" || state === "disconnected")) {
      offlineSession = undefined
      reopen(id)
    } else if (state === "disconnected" && attempts < 5) timer.start()
  }, { immediate: true })
  useConnectionResume(() => {
    attempts = 0
    timer.stop()
    reconnect()
  })
}
