import { useEventListener, watchImmediate } from "@vueuse/core"
import { computed, nextTick, onScopeDispose, provide, ref, shallowRef, watch, type Ref } from "vue"
import { groupTranscript, projectConversation } from "../services/agent-conversation.ts"
import { transcriptRowSequences, type SessionSearchHistory, type SessionSearchMatch } from "../services/session-search.ts"
import type { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import type { HistoryDestination, PageChange, PreparePage } from "../stores/agent-history-window.ts"
import { sequenceCompare, type AgentSessionView } from "../stores/agent-sessions-shared.ts"
import type { ConversationReading } from "../stores/conversation-reading.ts"
import { capturePageOffset, followingConversationKey, hasLaterHistoryKey, pagedConversationKey, printingConversationKey, transcriptNavigationKey, type TranscriptNavigation } from "./useConversationViewport.ts"
import { findTranscriptTarget } from "./useTranscriptLocate.ts"

export interface ConversationHistory {
  view: AgentSessionView
  prepare?: PreparePage
  store: Pick<ReturnType<typeof useAgentSessionsStore>, "pageHistory" | "setHistoryAnchor" | "scanHistory" | "finishPrint">
}

type Anchor = NonNullable<ConversationReading["scroll"]>["anchor"]
type Direction = "earlier" | "later"
interface EdgeRequest {
  direction: Direction | "fill" | "locate"
  height: number
  viewport: number
  layoutTop?: number
  cancelled: boolean
}

function edgeDistance(root: HTMLElement, direction: Direction) {
  return direction === "earlier" ? root.scrollTop : root.scrollHeight - root.clientHeight - root.scrollTop
}
function atEdge(root: HTMLElement, direction: Direction) {
  return edgeDistance(root, direction) <= 1
}

/** Session-specific paging. Local transcripts (including tickets) still use
 * the virtualizer and the same navigation API without a journal. */
export function useConversationHistory(
  history: () => ConversationHistory | undefined,
  scroller: Readonly<Ref<HTMLElement | undefined>>,
  followBottom: Ref<boolean>,
  onFollow?: () => void,
) {
  const navigation = shallowRef<TranscriptNavigation>()
  provide(transcriptNavigationKey, navigation)
  provide(printingConversationKey, computed(() => !!history()?.view.printing))
  provide(hasLaterHistoryKey, computed(() => !!history()?.view.hasLater))
  provide(pagedConversationKey, computed(() => !!history()))
  provide(followingConversationKey, followBottom)
  let generation = 0
  let pendingEdge: EdgeRequest | undefined
  let deferred: { direction: Direction; join: string } | undefined
  const locating = ref(false)
  let retry: (() => Promise<unknown>) | undefined
  let printing: (() => void) | undefined
  function cancelEdge() {
    if (pendingEdge) pendingEdge.cancelled = true
  }
  function measureEdge() {
    const root = scroller.value
    if (!pendingEdge || pendingEdge.cancelled || !root) return
    if (pendingEdge.height === root.scrollHeight && pendingEdge.viewport === root.clientHeight) return
    pendingEdge.height = root.scrollHeight
    pendingEdge.viewport = root.clientHeight
    pendingEdge.layoutTop = root.scrollTop
  }
  function reset() {
    generation++
    pendingEdge = undefined
    deferred = undefined
    locating.value = false
    retry = undefined
    printing?.()
    printing = undefined
  }
  watchImmediate(() => history()?.view, (view, previous, onCleanup) => {
    if (previous) reset()
    if (!view) return
    view.readers = (view.readers ?? 0) + 1
    onCleanup(() => { view.readers = view.readers! - 1 })
  })
  onScopeDispose(reset)

  const inputSequences = computed(() => new Map(history()?.view.snapshot?.inputs.map(input => [input.id, input.acceptedSeq])))
  function capture(): Anchor {
    const root = scroller.value
    const rows = navigation.value?.rows.value
    if (!root || !rows?.length) return
    const top = root.getBoundingClientRect().top
    const element = navigation.value?.rowAt ? navigation.value.rowAt(top)
      : [...root.querySelectorAll<HTMLElement>("[data-conversation-row]")].find(row => row.getBoundingClientRect().bottom > top)
    const row = element?.dataset.conversationRow
    if (!row || !element) return
    let index = Number(element.dataset.index)
    if (rows[index]?.id !== row) index = rows.findIndex(entry => entry.id === row)
    while (index > 0 && rows[index]?.kind !== "input") index--
    const input = rows[index]
    const seq = input?.kind === "input" ? inputSequences.value.get(input.input.id) : history()?.view.events[0]?.seq
    return { row, seq, offset: element.getBoundingClientRect().top - top }
  }
  function remember(anchor: Anchor) {
    const source = history()
    const id = source?.view.snapshot?.session.id
    if (id) source!.store.setHistoryAnchor(id, anchor?.seq)
  }

  // A request can finish several wheel events later. A contiguous extension
  // retains the whole viewport, so only look up its current first row.
  function retainedViewport(root: HTMLElement, view: AgentSessionView, change: PageChange) {
    const rows = navigation.value?.rows.value
    if (change === "replace" || !rows) return
    if (view.events.length && sequenceCompare(change.first, view.events[0]!.seq) <= 0
      && sequenceCompare(change.last, view.events.at(-1)!.seq) >= 0) return capture()?.row ?? rows[0]?.id
    const bounds = root.getBoundingClientRect()
    const visible = [...root.querySelectorAll<HTMLElement>("[data-conversation-row]")].filter(row => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > bounds.top && rect.top < bounds.bottom
    })
    if (!visible.length) return
    const first = visible[0]!.dataset.conversationRow
    const sequences = transcriptRowSequences(rows, view.events)
    for (const row of visible) {
      const seq = sequences.get(row.dataset.conversationRow!)
      if (!seq || sequenceCompare(seq, change.first) < 0 || sequenceCompare(seq, change.last) > 0) return
    }
    return first
  }

  // Reaching live on a short page produces no native scroll event. Resume
  // only if the reader is also at the physical end of the new layout.
  function followIfAtBottom(root: HTMLElement) {
    const view = history()?.view
    if (!view || view.hasLater || view.syncing || view.loading || followBottom.value
      || root !== scroller.value || !root.clientHeight || !atEdge(root, "later")) return
    followBottom.value = true
    onFollow?.()
  }

  async function page(target: HistoryDestination, active = () => true) {
    const source = history()
    const id = source?.view.snapshot?.session.id
    if (!source || !id) return false
    if (target === "latest") {
      // A saved position or search can still be reading an old page while
      // the live end is visible. Supersede it before taking the fast path.
      generation++
      locating.value = false
      cancelEdge()
      if (!source.view.hasLater && !source.view.paging && !source.view.pageError) return true
    }
    const current = generation
    const previousError = source.view.pageError
    const towardLive = target === "later" || (target === "fill" && source.view.hasLater)
    const join = target === "earlier" ? source.view.events[0]?.seq : target === "later" ? source.view.events.at(-1)?.seq : undefined
    let joinRow = navigation.value?.rows.value.at(target === "earlier" ? 0 : -1)?.id
    const root = scroller.value
    let offset: (() => number) | undefined
    let success: boolean
    if (target !== "all") {
      const adjacent = target === "earlier" || target === "later" || target === "fill"
      if (!root || (adjacent && source.view.paging && !pendingEdge?.cancelled)) return false
      const ahead = (target === "earlier" || target === "later") && !atEdge(root, target)
      const direction = target === "latest" ? "later" : typeof target === "object" ? "locate" : target
      const request: EdgeRequest = { direction, height: root.scrollHeight, viewport: root.clientHeight, cancelled: false }
      pendingEdge = request
      try {
        success = await source.store.pageHistory(id, target, source.prepare, change => {
          if (pendingEdge !== request || request.cancelled || current !== generation || root !== scroller.value || !active()) return false
          if (ahead && change && join && !atEdge(root, target)) {
            const retained = retainedViewport(root, source.view, change)
            if (!retained) {
              deferred = { direction: target, join }
              return false
            }
            if (target === "earlier") joinRow = retained
          }
          if (joinRow && (target === "earlier" || target === "later")) offset = capturePageOffset(root, target, joinRow)
          return true
        })
        // Once published, the viewport still needs its joining edge even
        // if a layout adjustment cancelled the request in the meantime.
        if (!success && request.cancelled) return false
      } finally {
        if (pendingEdge === request) pendingEdge = undefined
      }
    } else {
      success = source.prepare ? await source.store.pageHistory(id, target, source.prepare) : await source.store.pageHistory(id, target)
    }
    await nextTick()
    if (current !== generation || source.view !== history()?.view || !active()) return false
    if (!success && source.view.pageError && source.view.pageError !== previousError) retry = () => page(target)
    if (success && (target === "earlier" || target === "later")) {
      const retained = navigation.value?.rows.value.some(entry => entry.id === joinRow)
      navigation.value?.settlePage?.(retained ? undefined : offset)
    }
    if (success && towardLive && root && !pendingEdge && current === generation && source.view === history()?.view) {
      followIfAtBottom(root)
    }
    return success
  }

  function discardVirtualTop() {
    navigation.value?.takeVirtualTop()
  }
  function scrollDirection(direction?: Direction, followTop?: number) {
    const top = navigation.value?.takeVirtualTop() ?? followTop
    const root = scroller.value
    if (!root) return direction
    if (top !== undefined) {
      // A single scroll event may combine anchor compensation with user input.
      if (root.scrollTop === top) return "layout"
      direction = root.scrollTop < top ? "earlier" : "later"
    }
    // Shrinking the scroll range can clamp scrollTop to the new bottom.
    // An upward displacement there cannot be a gesture toward either edge.
    if (direction === "earlier" && atEdge(root, "later")) return "layout"
    return direction
  }
  function edge(direction: Direction, gesture?: Event) {
    const view = history()?.view
    const root = scroller.value
    if (!view || !root) return
    // A resize-induced scroll can run before the ResizeObserver callback.
    measureEdge()
    if (view.loading || printing || (locating.value && !gesture)) return
    if (view.pageError?.direction === direction) return
    const reached = atEdge(root, direction)
    if (gesture && !pendingEdge && !reached && !locating.value) return
    if (gesture) {
      for (const node of gesture.composedPath()) {
        if (node === root) break
        if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight
          && !atEdge(node, direction) && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return
      }
      // An explicit reader gesture supersedes a slow lookup. Retire the old
      // request now so the opposite edge need not wait for its disk read.
      if (locating.value) {
        generation++
        locating.value = false
        cancelEdge()
      }
    }
    if (pendingEdge && !pendingEdge.cancelled) {
      // A fill may keep exactly the same short page when the next turn
      // will not fit. An explicit gesture can cross that boundary.
      if (pendingEdge.direction === "fill" && (!gesture || !reached)) return
      // A resize can move the viewport away from an edge without any
      // reader input. Only a reversal or a scroll in stable geometry
      // supersedes the request. Virtualizer adjustments were handled above.
      if (direction === pendingEdge.direction || (!gesture && pendingEdge.layoutTop === root.scrollTop)) {
        pendingEdge.layoutTop = undefined
        return
      }
      cancelEdge()
    }
    if (view.syncing || view.error || (view.paging && !pendingEdge?.cancelled)) return
    if (direction === "later" && !view.hasLater) {
      followIfAtBottom(root)
      return
    }
    if (direction === "earlier" && !view.hasEarlier) return
    // Begin reading one viewport ahead on real scroll movement.
    if (!reached) {
      if (gesture || edgeDistance(root, direction) > root.clientHeight) return
      const join = view.events.at(direction === "earlier" ? 0 : -1)?.seq
      if (deferred?.direction === direction && deferred.join === join) return
      if (!capture()?.seq) return
    }
    deferred = undefined
    if (gesture) remember(capture())
    followBottom.value = false
    void page(direction)
    return true
  }
  // A short page can produce no scroll event. Only retry when the edge we
  // want to extend moves, not on each new chunk at the live end.
  function fillEdge() {
    const view = history()?.view
    return view?.hasLater ? view.events.at(-1)?.seq : view?.events[0]?.seq
  }
  watch([() => history()?.view, fillEdge, () => history()?.view.syncing, scroller, locating], () => {
    const root = scroller.value
    const view = history()?.view
    if (!root?.clientHeight || root.scrollHeight > root.clientHeight + 1
      || !view || view.syncing || view.paging || view.pageError || printing || locating.value) return
    if (view.hasLater || (view.hasEarlier && followBottom.value)) void page("fill")
  }, { flush: "post" })

  function searchHistory(): SessionSearchHistory | undefined {
    const source = history()
    const snapshot = source?.view.snapshot
    if (!source || !snapshot || !(source.view.hasEarlier || source.view.hasLater)) return
    return {
      snapshot,
      tail: source.view.hasLater ? undefined : source.view.events,
      scan: (visit, active) => source.store.scanHistory(snapshot.session.id, visit, active),
    }
  }
  async function reveal(row: string, seq?: string, retryRestore?: () => Promise<void>, active = () => true) {
    if (!active()) return false
    cancelEdge()
    const current = ++generation
    locating.value = true
    try {
      if (!navigation.value?.rows.value.some(entry => entry.id === row) && seq) {
        if (!await page({ seq }, active)) {
          // The retry button starts a new navigation. Never retain the token
          // of the failed search for that explicit reader action.
          if (current === generation && active() && history()?.view.pageError) retry = retryRestore ?? (() => reveal(row, seq))
          return false
        }
        const target = findTranscriptTarget(navigation.value?.rows.value ?? [], row)
        row = target?.rowId ?? row
      }
      if (current !== generation || !active()) return false
      if (navigation.value && !await navigation.value.reveal(row)) return false
      await nextTick()
      return current === generation && active()
    } finally {
      if (current === generation) locating.value = false
    }
  }
  function revealMatch(match: SessionSearchMatch, active: () => boolean) {
    return reveal(match.rowId, match.seq, undefined, active)
  }
  async function locate(entryId?: string, content?: string) {
    const local = findTranscriptTarget(navigation.value?.rows.value ?? [], entryId, content)
    if (local) return reveal(local.rowId)
    const source = searchHistory()
    if (!source) return false
    const seq = entryId?.startsWith("input-")
      ? source.snapshot.inputs.find(input => input.id === entryId.slice(6))?.acceptedSeq
      : entryId?.match(/^(?:message|plan|session-message|compaction)-(\d+)$/u)?.[1]
    if (entryId && seq) return reveal(entryId, seq)
    // Opaque tool and nested provider IDs have no sequence embedded in them.
    const current = generation
    let hit: { rowId: string; seq: string } | undefined
    try {
      await source.scan(events => {
        const rows = groupTranscript(projectConversation(events, source.snapshot), source.snapshot)
        const target = findTranscriptTarget(rows, entryId, content)
        if (target && events.length) hit = { rowId: target.rowId, seq: transcriptRowSequences(rows, events).get(target.rowId)! }
        return !hit
      }, () => current === generation)
    } catch {
      return false
    }
    return hit && current === generation ? reveal(hit.rowId, hit.seq) : false
  }
  async function restore(anchor: NonNullable<Anchor>) {
    if (!await reveal(anchor.row, anchor.seq, () => restore(anchor))) return
    const root = scroller.value
    const row = root?.querySelector<HTMLElement>(`[data-conversation-row="${CSS.escape(anchor.row)}"]`)
    if (root && row) root.scrollTop += row.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset
  }

  // Native beforeprint is synchronous. Prepare remote pages before invoking
  // the dialog for the app's keyboard shortcut, then release them on exit.
  async function printAll() {
    const source = history()
    const id = source?.view.snapshot?.session.id
    if (!source || !id || printing) return
    const anchor = followBottom.value ? undefined : capture()
    const finish = () => {
      source.store.finishPrint(id)
      if (anchor && source.view === history()?.view) void nextTick(() => restore(anchor))
    }
    printing = finish
    try {
      if (await page("all") && printing === finish) window.print()
      else if (source.view.pageError) retry = printAll
    } finally {
      if (printing === finish) { printing = undefined; finish() }
    }
  }
  useEventListener("keydown", event => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "p") return
    const view = history()?.view
    if (!view?.snapshot || !scroller.value?.isConnected || !(view.hasEarlier || view.hasLater)) return
    event.preventDefault()
    void printAll()
  })
  return { capture, inputAt: (y: number) => navigation.value?.inputAt?.(y), remember, restore, searchHistory, revealMatch, locate, discardVirtualTop, scrollDirection, edge, cancelEdge, measureEdge, page, retry: () => retry?.() }
}
