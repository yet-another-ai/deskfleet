import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import { markRaw, toRaw, type Ref } from "vue"
import type { ConversationCache } from "../services/conversation-cache.ts"
import { mainThreadBudgetMs, yieldToMain } from "../services/yield-to-main.ts"
import { fetchRange, stageHistory, type HistoryRange } from "./agent-history.ts"
import { beforeEvent, fitHistoryPage, pageTurns, readerSpan, turnEdges } from "./agent-history-turns.ts"
import { messageOf, sequenceCompare, type AgentSessionView } from "./agent-sessions-shared.ts"
import type { useAgentSessionJournal } from "./agent-sessions-journal.ts"
import { i18n } from "../i18n/index.ts"

export type HistoryDestination = "earlier" | "later" | "fill" | "latest" | "all" | { seq: string }
export type PreparePage = (events: readonly AgentEvent[], snapshot: AgentSnapshot, active: () => boolean, followsLive: boolean) => Promise<void>
interface Options {
  views: Ref<Record<string, AgentSessionView>>
  journal: Pick<ReturnType<typeof useAgentSessionJournal>, "journalTail" | "ordered" | "showTail" | "previewAfter">
  cache?: Pick<ConversationCache, "readPage" | "writePage">
  online(): boolean
  anchors: Map<string, string>
  repairTail(id: string, missingCheckpoint: boolean): Promise<void> | undefined
  range(id: string, active: () => boolean): HistoryRange
}

/** Reader pages never populate the live journal or run command side effects. */
export function useAgentHistoryWindow({ views, journal, cache, anchors, online, repairTail, range }: Options) {
  const requests = new Map<string, { mayPublish?: () => boolean }>()
  const printing = new Map<string, Pick<AgentSessionView, "events" | "hasEarlier" | "hasLater" | "historyAfter">>()

  function openRange(id: string, active: () => boolean): HistoryRange {
    const read = range(id, active)
    function available(): boolean {
      if (read.active()) return true
      if (active()) throw new Error(i18n.global.t("errors.agentConnectionClosed"))
      return false
    }
    return { ...read, active: available }
  }

  async function segment(read: HistoryRange, after: string, through: string, direction: Parameters<typeof stageHistory>[2]): Promise<AgentEvent[]> {
    const { id, active } = read
    // Capture the resident suffix before an asynchronous read can race a trim.
    // A cache hit can only supply the older part of a straddling page.
    const floor = views.value[id]?.historyAfter ?? "0"
    const live = sequenceCompare(through, floor) > 0
      ? journal.ordered(id).filter(event => sequenceCompare(event.seq, after) > 0 && sequenceCompare(event.seq, through) <= 0)
      : []
    if (sequenceCompare(after, floor) >= 0) return live
    const end = sequenceCompare(through, floor) > 0 ? floor : through
    const lookup = cache?.readPage?.(id, after, end).catch(() => undefined)
    // Let a local hit avoid a round trip. Online, a congested storage
    // queue gets at most one frame before the range reader takes over.
    let timer: number | undefined
    const cached = lookup && online()
      ? await Promise.race([lookup, new Promise<undefined>(resolve => { timer = window.setTimeout(resolve, 16) })]).finally(() => window.clearTimeout(timer))
      : await lookup
    if (!active()) return []
    if (cached) stageHistory(read.staged, cached, direction)
    else {
      await fetchRange(read, after, end, true, direction)
      if (!active()) return []
    }
    const keys = [...read.staged.keys()].sort(sequenceCompare)
    const start = keys[0] ?? String(BigInt(after) + 1n)
    const stop = keys.at(-1) ?? end
    const events: AgentEvent[] = []
    let deadline = performance.now() + mainThreadBudgetMs
    for (let seq = BigInt(start), last = BigInt(stop); seq <= last; seq++) {
      const event = read.committed.get(String(seq)) ?? read.staged.get(String(seq))
      if (!event) throw new Error(i18n.global.t("errors.historyIncomplete"))
      events.push(markRaw(event))
      if (seq < last && performance.now() >= deadline) {
        await yieldToMain()
        if (!active()) return []
        deadline = performance.now() + mainThreadBudgetMs
      }
    }
    if (!cached) void cache?.writePage?.(id, events).catch(() => {})
    return stop === end ? events.concat(live) : events
  }

  async function scanHistory(id: string, visit: (events: AgentEvent[]) => boolean, active = () => true): Promise<void> {
    const current = views.value[id]
    if (!current?.snapshot) return
    const edges = turnEdges(current.snapshot, current.historySeq)
    const valid = () => active() && views.value[id] === current
    // Freeze the end for this scan even when new chunks arrive during a read.
    for (let n = 0; n < edges.length - 1 && valid(); n += pageTurns) {
      let cursor = BigInt(edges[n]!)
      const end = BigInt(edges[Math.min(n + pageTurns, edges.length - 1)]!)
      while (cursor < end && valid()) {
        const through = cursor + readerSpan < end ? cursor + readerSpan : end
        const events = await segment(openRange(id, valid), String(cursor), String(through), "head")
        if (!valid() || !events.length || !visit(events)) return
        cursor = BigInt(events.at(-1)!.seq)
      }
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
    const skipped = current.readers && sequenceCompare(current.historyAfter ?? "0", previous.events.at(-1)?.seq ?? "0") > 0
    if (previous.hasLater || current.hasLater || skipped) {
      current.events = previous.events
      current.hasEarlier = previous.hasEarlier
      current.hasLater = true
    } else if (!current.readers && current.historyAfter !== previous.historyAfter) {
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
    if (current) {
      current.paging = false
      // The retained window outlives the pane that owns the retry action.
      current.pageError = undefined
    }
  }

  async function pageHistory(id: string, destination: HistoryDestination, prepare?: PreparePage, mayPublish?: () => boolean): Promise<boolean> {
    const current = views.value[id]
    if (!current?.snapshot || current.loading || current.syncing || current.error || current.printing) return false
    const fill = destination === "fill"
    const target = fill ? (current.hasLater ? "later" : "earlier") : destination
    const adjacent = target === "earlier" || target === "later"
    const growing = adjacent && !!current.readers
    if (adjacent && !(target === "earlier" ? current.hasEarlier : current.hasLater)) return false
    // A reversed gesture can invalidate a page while its disk read is still
    // in flight. Only that obsolete request may be replaced by another edge.
    if (adjacent && current.paging && requests.get(id)?.mayPublish?.() !== false) return false
    const token = { mayPublish }
    requests.set(id, token)
    const active = () => views.value[id] === current && requests.get(id) === token
    const initialAnchor = adjacent && !growing ? anchors.get(id) : undefined
    current.paging = true
    current.pageError = undefined
    try {
      // Later commits can be in the journal while the event immediately
      // after this page is still missing. Both a jump and an edge request
      // must join the live read before attaching to that journal.
      // A command reply can advance the checkpoint without a subsequent
      // notification to start a gap read. A retained replica has its own end.
      const missingCheckpoint = current.historySeq !== current.retainedThrough
        && sequenceCompare(current.historySeq, current.snapshotSeq) < 0
      const atGap = target === "latest" ? current.historySeq !== journal.journalTail(id) || (current.hasLater && missingCheckpoint)
        : target === "later" && current.events.at(-1)?.seq === current.historySeq
      if (atGap) {
        const repair = repairTail(id, missingCheckpoint && online())
        if (repair) {
          try { await repair } catch (error) {
            if (current.error) return false // A shared live read owns its error.
            throw error
          }
          if (!active() || mayPublish?.() === false || !current.snapshot) return false
        }
      }
      if (target === "latest") {
        if (current.historySeq !== journal.journalTail(id)) return false
        anchors.delete(id)
        // An attached view may be a disk preview ahead of an empty replica.
        // Supersede the pending page without replacing that preview.
        if (current.hasLater) journal.showTail(id)
        return true
      }
      const end = current.historySeq
      const snapshot = current.snapshot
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
      const displayed = toRaw(current.events)
      const count = adjacent ? displayed.findLastIndex(event => sequenceCompare(event.seq, end) <= 0) + 1 : 0
      // A disk preview can be entirely ahead of the replica's first event.
      if (adjacent && !count) return false
      const edge = displayed[target === "earlier" ? 0 : count - 1]
      let from: string, to: string
      if (target === "earlier") {
        to = beforeEvent(edge!)
        const stop = edges.findIndex(seq => sequenceCompare(seq, to) >= 0)
        from = edges[Math.max(0, stop - pageTurns)]!
      } else if (target === "later") {
        from = edge!.seq
        const start = edges.findIndex(seq => sequenceCompare(seq, from) > 0)
        to = start < 0 ? from : edges[Math.min(edges.length - 1, start + pageTurns - 1)]!
      } else {
        const stop = edges.findIndex(seq => sequenceCompare(seq, target.seq) >= 0)
        if (stop < 1) return false
        from = edges[Math.max(0, stop - 2)]!
        to = edges[Math.min(stop + 1, edges.length - 1)]!
      }
      const read = openRange(id, active)
      if (BigInt(to) - BigInt(from) > readerSpan) {
        if (target === "earlier") from = String(BigInt(to) - readerSpan)
        else if (target === "later") to = String(BigInt(from) + readerSpan)
        else {
          const center = BigInt(target.seq)
          if (center - BigInt(from) > readerSpan / 2n) from = String(center - readerSpan / 2n)
          if (BigInt(to) - center > readerSpan / 2n) to = String(center + readerSpan / 2n)
        }
      }
      const slice = await segment(read, from, to, target === "earlier" ? "tail" : target === "later" ? "head" : target)
      if (!read.active() || mayPublish?.() === false) return false
      const boundaries = new Set(edges)
      // Keep the end nearest the reader, even when a turn spans several reads.
      const incoming = fill && !growing ? slice : await fitHistoryPage(boundaries, slice, target === "later", read.active)
      if (!read.active()) return false
      let expanded = incoming
      if (adjacent) {
        const visible = displayed.length === count ? displayed : displayed.slice(0, count)
        expanded = target === "earlier" ? incoming.concat(visible) : visible.concat(incoming)
      } else if (!incoming.some(event => event.seq === target.seq)) {
        const stop = edges.findIndex(seq => sequenceCompare(seq, target.seq) >= 0)
        const turn = slice.filter(event => sequenceCompare(event.seq, edges[stop - 1]!) > 0 && sequenceCompare(event.seq, edges[stop]!) <= 0)
        expanded = await fitHistoryPage(boundaries, turn, false, read.active, target.seq)
        if (!read.active() || !expanded.some(event => event.seq === target.seq)) return false
      }
      // A mounted pane keeps the whole expanded range. Only a bounded reader
      // can cut the opposite edge and need a retry if its anchor moved.
      let next = expanded, releaseAnchor = false, anchor: string | undefined
      do {
        if (adjacent && !growing) {
          // Fill from the existing window so it cannot evict the opposite edge.
          const fromStart = fill ? target === "later" : target === "earlier"
          anchor = anchors.get(id)
          next = await fitHistoryPage(boundaries, expanded, fromStart, read.active, anchor)
          if (!read.active()) return false
          releaseAnchor = false
          const neighbor = !fill && slice.at(fromStart ? -1 : 0)
          if (neighbor && next !== expanded && anchor === initialAnchor) {
            // Meet exactly at a split turn instead of repeating or skipping text.
            const cut = fromStart ? next.at(-1)!.seq : beforeEvent(next[0]!)
            releaseAnchor = !boundaries.has(fromStart ? to : from) || !boundaries.has(cut) || !next.includes(neighbor)
            if (releaseAnchor) next = incoming
          }
        }
        if (fill && next.length <= count) return false
        if (prepare) await prepare(next, current.snapshot, read.active, next.at(-1)?.seq === end)
        if (!read.active()) return false
      } while (next !== expanded && anchor !== anchors.get(id))
      if (adjacent && growing !== !!current.readers) return false
      const now = toRaw(current.events)
      if (growing && now.at(target === "earlier" ? 0 : -1)?.seq !== edge?.seq) return false
      if (growing && target === "earlier" && incoming.at(-1)?.seq !== to) return false
      if (mayPublish?.() === false) return false
      if (growing && target === "earlier") {
        // Keep live commits and previews that arrived during preparation.
        if (now !== displayed || now.length !== count) next = incoming.concat(now)
        current.hasEarlier = next[0]!.seq !== "1"
        // A command can advance the checkpoint without a live notification.
        // Keep the missing event reachable via the forward repair path.
        if (missingCheckpoint && current.historySeq === end && next.at(-1)!.seq === end) current.hasLater = true
        current.events = next
        return true
      }
      const last = next.at(-1)?.seq
      if (!last) return false
      if (releaseAnchor && anchor === anchors.get(id)) anchors.delete(id)
      if (last === end && sequenceCompare(current.historyAfter ?? "0", end) <= 0
        && (current.historySeq === current.snapshotSeq || current.historySeq === current.retainedThrough)
        && current.historySeq === journal.journalTail(id)) {
        // Never drop commits or previews that arrived while awaiting a page.
        const newer = current.historySeq === end ? [] : journal.ordered(id).filter(event => sequenceCompare(event.seq, end) > 0)
        journal.showTail(id, newer.length ? next.concat(newer) : next, end)
      } else {
        // A gap or a live trim during a fill must not detach a tail reader.
        if (fill && target === "earlier") return false
        if (target === "later" && last === from) return false
        current.hasEarlier = next[0]!.seq !== "1"
        current.hasLater = true
        current.events = next
      }
      return true
    } catch (error) {
      if (active() && mayPublish?.() !== false) {
        current.pageError = { message: messageOf(error), direction: adjacent ? target : undefined }
      }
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
