import type { AgentEvent } from "@deskfleet/protocol/agent"
import { markRaw, toRaw, type Ref } from "vue"
import type { ConversationCache } from "../services/conversation-cache.ts"
import { fetchRange, type HistoryRange } from "./agent-history.ts"
import { beforeEvent, fitHistory, pageTurns, turnEdges } from "./agent-history-turns.ts"
import { messageOf, sequenceCompare, type AgentSessionView } from "./agent-sessions-shared.ts"
import type { useAgentSessionJournal } from "./agent-sessions-journal.ts"

type Destination = "earlier" | "later" | "latest" | "all" | { seq: string }
interface Options {
  views: Ref<Record<string, AgentSessionView>>
  journal: ReturnType<typeof useAgentSessionJournal>
  cache?: ConversationCache
  anchors: Map<string, string>
  range(id: string, active: () => boolean): HistoryRange
}

/** Reader pages never populate the live journal or run command side effects. */
export function useAgentHistoryWindow({ views, journal, cache, anchors, range }: Options) {
  const requests = new Map<string, symbol>()
  const printing = new Map<string, Pick<AgentSessionView, "events" | "hasEarlier" | "hasLater" | "historyAfter">>()

  async function segment(id: string, after: string, through: string, active: () => boolean): Promise<AgentEvent[]> {
    const read = range(id, active)
    function available(): boolean {
      if (!read.active() && active()) throw new Error("Agent connection closed")
      return read.active()
    }
    // Capture the resident suffix before an asynchronous read can race a trim.
    // A cache hit can only supply the older part of a straddling page.
    const floor = views.value[id]?.historyAfter ?? "0"
    const live = sequenceCompare(through, floor) > 0
      ? journal.ordered(id).filter(event => sequenceCompare(event.seq, after) > 0 && sequenceCompare(event.seq, through) <= 0)
      : []
    if (sequenceCompare(after, floor) >= 0) return live
    const end = sequenceCompare(through, floor) > 0 ? floor : through
    if (cache?.readPage) {
      const cached = await cache.readPage(id, after, end)
      if (!available()) return []
      if (cached) return cached.map(event => markRaw(event)).concat(live)
    }
    if (!available()) return []
    await fetchRange(read, after, end, true)
    if (!available()) return []
    const events: AgentEvent[] = []
    for (let seq = BigInt(after) + 1n, last = BigInt(end); seq <= last; seq++) {
      const event = read.committed.get(String(seq)) ?? read.staged.get(String(seq))
      if (!event) throw new Error("Conversation history is incomplete; reconnect to load missing events")
      events.push(markRaw(event))
    }
    await cache?.writePage?.(id, events)
    return events.concat(live)
  }

  async function scanHistory(id: string, visit: (events: AgentEvent[]) => boolean, active = () => true): Promise<void> {
    const current = views.value[id]
    if (!current?.snapshot) return
    const edges = turnEdges(current.snapshot, current.historySeq)
    const valid = () => active() && views.value[id] === current
    // Freeze the end for this scan even when new chunks arrive during a read.
    for (let n = 0; n < edges.length - 1 && valid(); n += pageTurns) {
      const events = await segment(id, edges[n]!, edges[Math.min(n + pageTurns, edges.length - 1)]!, valid)
      if (!valid() || !visit(events)) return
    }
  }

  function setHistoryAnchor(id: string, seq?: string): void {
    if (seq) anchors.set(id, seq)
    else anchors.delete(id)
  }

  function finishPrint(id: string): void {
    const previous = printing.get(id)
    if (!previous) return
    printing.delete(id)
    const current = views.value[id]
    if (!current) return
    current.printing = false
    // A trim can detach the reader while the print dialog is open. Keep
    // that anchor pageable, or follow the new live window without a gap.
    if (previous.hasLater || current.hasLater) {
      current.events = previous.events
      current.hasEarlier = previous.hasEarlier
      current.hasLater = true
    } else if (current.historyAfter !== previous.historyAfter) {
      journal.showTail(id, journal.ordered(id))
    } else {
      current.events = previous.events
      journal.showTail(id)
    }
  }

  function cancelPages(id: string): void {
    requests.delete(id)
    finishPrint(id)
    anchors.delete(id)
    const current = views.value[id]
    if (current) current.paging = false
  }

  async function pageHistory(id: string, target: Destination): Promise<boolean> {
    const current = views.value[id]
    if (!current?.snapshot || current.loading || current.syncing || current.error || current.printing) return false
    const adjacent = target === "earlier" || target === "later"
    if (adjacent && (current.paging || !(target === "earlier" ? current.hasEarlier : current.hasLater))) return false
    const token = Symbol()
    requests.set(id, token)
    const active = () => views.value[id] === current && requests.get(id) === token
    const end = current.historySeq
    const snapshot = current.snapshot
    current.paging = true
    current.pageError = undefined
    try {
      if (target === "latest") {
        anchors.delete(id)
        journal.showTail(id)
        return true
      }
      if (target === "all") {
        // Freeze the preview at the scan watermark. It may commit while
        // historical pages load, and must appear exactly once in print.
        const preview = journal.previewAfter(id, end)
        const all: AgentEvent[] = []
        await scanHistory(id, events => {
          for (const event of events) all.push(event)
          return true
        }, active)
        if (!active()) return false
        const { events, historyAfter, hasEarlier, hasLater } = current
        printing.set(id, {
          events: hasLater ? events : toRaw(events).filter(event => sequenceCompare(event.seq, current.historySeq) <= 0),
          historyAfter, hasEarlier, hasLater,
        })
        current.printing = true
        for (const event of preview) all.push(event)
        current.events = all
        current.hasEarlier = false
        current.hasLater = false
        return true
      }
      const edges = turnEdges(snapshot, end)
      const visible = toRaw(current.events).filter(event => sequenceCompare(event.seq, end) <= 0)
      let from: string, to: string
      if (target === "earlier") {
        to = beforeEvent(visible[0]!)
        const stop = edges.findIndex(seq => sequenceCompare(seq, to) >= 0)
        from = edges[Math.max(0, stop - pageTurns)]!
      } else if (target === "later") {
        from = visible.at(-1)!.seq
        const start = edges.findIndex(seq => sequenceCompare(seq, from) > 0)
        to = start < 0 ? from : edges[Math.min(edges.length - 1, start + pageTurns - 1)]!
      } else {
        const stop = edges.findIndex(seq => sequenceCompare(seq, target.seq) >= 0)
        if (stop < 1) return false
        from = edges[Math.max(0, stop - 2)]!
        to = edges[Math.min(stop + 1, edges.length - 1)]!
      }
      const slice = await segment(id, from, to, active)
      if (!active()) return false
      // First bound the incoming turns *toward* the reader. If the nearest
      // turn is huge, taking the far end would skip it on both directions.
      const expanded = target === "earlier" ? fitHistory(snapshot, slice, false).concat(visible)
        : target === "later" ? visible.concat(fitHistory(snapshot, slice, true))
        : slice
      let next = fitHistory(snapshot, expanded, target === "earlier", adjacent ? anchors.get(id) : undefined)
      if (!adjacent && !next.some(event => event.seq === target.seq)) {
        // An oversized neighbour must neither displace the jump target nor
        // force the reader to hold several unbounded turns at once.
        const stop = edges.findIndex(seq => sequenceCompare(seq, target.seq) >= 0)
        next = expanded.filter(event => sequenceCompare(event.seq, edges[stop - 1]!) > 0 && sequenceCompare(event.seq, edges[stop]!) <= 0)
      }
      const last = next.at(-1)?.seq
      if (!last) return false
      if (last === end && sequenceCompare(current.historyAfter ?? "0", end) <= 0
        && current.historySeq === current.snapshotSeq && current.historySeq === journal.journalTail(id)) {
        // Never drop commits or previews that arrived while awaiting a page.
        const newer = journal.ordered(id).filter(event => sequenceCompare(event.seq, end) > 0)
        journal.showTail(id, next.concat(newer))
      } else {
        current.hasEarlier = next[0]!.seq !== "1"
        current.hasLater = true
        current.events = next
      }
      return true
    } catch (error) {
      if (active()) current.pageError = messageOf(error)
      return false
    } finally {
      if (active()) {
        current.paging = false
        requests.delete(id)
      }
    }
  }

  return { pageHistory, scanHistory, finishPrint, cancelPages, setHistoryAnchor }
}
