import type { AgentEvent } from "@deskfleet/protocol/agent"
import { markRaw, toRaw, type Ref } from "vue"
import type { ConversationCache } from "../services/conversation-cache.ts"
import { fetchRange, verifiedSegment, type HistoryRange } from "./agent-history.ts"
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

/** Reader pages do not run command side effects or move the live cursor. A
 * reader that reaches the tail rejoins the normal append-only journal. */
export function useAgentHistoryWindow({ views, journal, cache, anchors, range }: Options) {
  const requests = new Map<string, symbol>()
  const printing = new Map<string, Pick<AgentSessionView, "events" | "hasEarlier" | "hasLater">>()

  async function segment(id: string, after: string, through: string, active: () => boolean): Promise<AgentEvent[]> {
    const read = range(id, active)
    function available(): boolean {
      if (!read.active() && active()) throw new Error("Agent connection closed")
      return read.active()
    }
    const local = views.value[id]
    if (local && sequenceCompare(after, local.historyAfter ?? "0") >= 0 && sequenceCompare(through, local.historySeq) <= 0) {
      return journal.ordered(id).filter(event => sequenceCompare(event.seq, after) > 0 && sequenceCompare(event.seq, through) <= 0)
    }
    if (read.ranges && cache?.readPage) {
      const cached = await cache.readPage(id, after, through)
      if (!available()) return []
      if (cached && await verifiedSegment(read, cached, after, through).catch(() => after) === through) return cached.map(event => markRaw(event))
    }
    if (!available()) return []
    await fetchRange(read, after, through, true)
    if (!available()) return []
    const events: AgentEvent[] = []
    for (let seq = BigInt(after) + 1n, end = BigInt(through); seq <= end; seq++) {
      const event = read.committed.get(String(seq)) ?? read.staged.get(String(seq))
      if (!event) throw new Error("Conversation history is incomplete; reconnect to load missing events")
      events.push(markRaw(event))
    }
    if (read.ranges) await cache?.writePage?.(id, events)
    return events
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
    if (previous.hasLater) Object.assign(current, previous)
    else journal.showTail(id)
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
        const all: AgentEvent[] = []
        await scanHistory(id, events => {
          for (const event of events) all.push(event)
          return true
        }, active)
        if (!active()) return false
        printing.set(id, { events: current.events, hasEarlier: current.hasEarlier, hasLater: current.hasLater })
        current.printing = true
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
      if (last === end && current.historySeq === current.snapshotSeq && current.historySeq === journal.journalTail(id)) {
        // Never drop commits or previews that arrived while awaiting a page.
        const newer = journal.ordered(id).filter(event => sequenceCompare(event.seq, end) > 0)
        journal.replaceTail(id, next.concat(newer))
        journal.showTail(id)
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
