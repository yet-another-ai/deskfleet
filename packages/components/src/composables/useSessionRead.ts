import { useDocumentVisibility } from "@vueuse/core"
import { computed, toValue, watch, type MaybeRefOrGetter } from "vue"
import { sessionIsUnread } from "../services/agent-conversation.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"

/** A mounted conversation acknowledges each displayed completion once per visit. Leaving for another Session starts a new visit, so an explicit unread mark stays only while this conversation remains open. */
export function useSessionRead(sessionId: MaybeRefOrGetter<string | undefined>): void {
  const agents = useAgentSessionsStore()
  const visibility = useDocumentVisibility()
  const displayedCompletion = computed(() => {
    const id = toValue(sessionId)
    if (!id) return undefined
    const view = agents.views[id]
    const seq = view?.snapshot?.session.lastCompletedSeq
    if (visibility.value === "hidden" || agents.state !== "connected" || !view || view.loading || view.syncing || view.error
      || !seq || view.hasLater || view.printing || BigInt(view.historyAfter ?? "0") >= BigInt(seq) || BigInt(view.historySeq) < BigInt(seq)) return undefined
    return seq
  })
  let seen: { id: string; seq: string } | undefined
  watch([() => toValue(sessionId), displayedCompletion], ([id, seq]) => {
    if (seen?.id !== id) seen = undefined
    if (!id || !seq || seen?.seq === seq) return
    seen = { id, seq }
    if (!sessionIsUnread(agents.views[id]?.snapshot?.session)) return
    // Failed acknowledgements remain in the Session's existing operation retry UI.
    void agents.markRead(id, seq).catch(() => {})
  }, { immediate: true, flush: "post" })
}
