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
  const unreadMarker = computed(() => {
    const id = toValue(sessionId)
    if (!id) return undefined
    const view = agents.views[id]
    const session = view?.snapshot?.session ?? agents.sessions?.[id]
    return session ? { id, seq: session.markedUnreadSeq, syncing: Boolean(view?.loading || view?.syncing) } : undefined
  })
  let seen: { id: string; seq: string } | undefined
  // An explicit unread mark placed while this Session is already open suppresses
  // auto-acknowledgement for the rest of this visit, even if the view is still
  // syncing, reconnecting, or scrolled away from the latest page.
  watch(unreadMarker, (next, prev) => {
    if (!next || !prev || next.id !== prev.id || !next.seq || next.seq === prev.seq || next.syncing) return
    seen = { id: next.id, seq: next.seq }
  }, { flush: "sync" })
  watch([() => toValue(sessionId), () => {
    const id = toValue(sessionId)
    return id ? agents.lastMarkedUnread?.[id] : undefined
  }], ([id, marked], [prevId, prevMarked]) => {
    if (id && id === prevId && marked && marked !== prevMarked) seen = { id, seq: marked.seq }
  }, { flush: "sync" })
  watch([() => toValue(sessionId), displayedCompletion], ([id, seq]) => {
    if (seen?.id !== id) seen = undefined
    if (!id || !seq || seen?.seq === seq) return
    seen = { id, seq }
    if (!sessionIsUnread(agents.views[id]?.snapshot?.session)) return
    // Failed acknowledgements remain in the Session's existing operation retry UI.
    void agents.markRead(id, seq).catch(() => {})
  }, { immediate: true, flush: "post" })
}
