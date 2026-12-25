import { AGENT_HISTORY_MAX_EVENTS, type AgentEvent, type AgentMethods, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { contiguousThrough, maxSequence, sequenceCompare } from "./agent-sessions-shared.ts"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { eventBytes, stagingBytes, turnEdges } from "./agent-history-turns.ts"

export const pageBytes = 256 * 1024
const span = BigInt(AGENT_HISTORY_MAX_EVENTS)
const incomplete = "Conversation history is incomplete; reconnect to load missing events"

/** Prefer a turn boundary, but never request a whole long turn to open its tail. */
export function recentHistoryStart(snapshot: AgentSnapshot): string {
  const end = BigInt(snapshot.session.lastEventSeq)
  const floor = end > span ? String(end - span) : "0"
  if (end <= span && snapshot.turns.length <= 8) return "0"
  const tail = snapshot.turns.slice(snapshot.turns.at(-1)?.endedAt ? -3 : -4)
  if (!tail.length) return floor
  const inputs = new Set(tail.map(turn => turn.initialInputId))
  let start = BigInt(snapshot.session.lastEventSeq)
  for (const input of snapshot.inputs) {
    if (!inputs.delete(input.id)) continue
    const seq = BigInt(input.acceptedSeq)
    if (seq <= start) start = seq - 1n
  }
  if (inputs.size || start < 0n || start >= end) return floor
  const edge = turnEdges(snapshot, snapshot.session.lastEventSeq).findLast(edge => BigInt(edge) <= start)
  return maxSequence(edge, floor)!
}

interface EvictedRange {
  through?: string
  from?: string
}

/** The two readers can complete out of order. Keep the side nearest the
 * viewport, protecting the requested event for search and outline jumps. */
export function stageHistory(staged: Map<string, AgentEvent>, page: readonly AgentEvent[], direction: "head" | "tail" | { seq: string }, evicted: EvictedRange = {}) {
  for (const event of page) {
    if (evicted.through && sequenceCompare(event.seq, evicted.through) <= 0) continue
    if (evicted.from && sequenceCompare(event.seq, evicted.from) >= 0) continue
    staged.set(event.seq, historyContentPage(event))
  }
  let bytes = 0
  for (const event of staged.values()) bytes += eventBytes(event)
  if (bytes <= stagingBytes) return
  const keys = [...staged.keys()].sort(sequenceCompare)
  let first = 0, last = keys.length - 1
  while (first < last && bytes > stagingBytes) {
    const keepHead = direction === "head" || typeof direction === "object" && sequenceCompare(keys[first]!, direction.seq) >= 0
    const key = keepHead ? keys[last--]! : keys[first++]!
    if (keepHead) evicted.from = key
    else evicted.through = key
    bytes -= eventBytes(staged.get(key)!)
    staged.delete(key)
  }
}

export interface HistoryRange {
  id: string
  committed: ReadonlyMap<string, AgentEvent>
  staged: Map<string, AgentEvent>
  active(): boolean
  page(params: AgentMethods["_deskfleet/session/history"]["params"], background: boolean): Promise<AgentEvent[]>
}
interface HistoryRead extends HistoryRange {
  snapshot: AgentSnapshot
  after: string
  tail?: boolean
  target(): string
}

/** A pair of workers claims disjoint sequence ranges. A short byte-limited page
 * continues inside its range. Nothing past a gap advances the contiguous cursor. */
export async function fetchRange(read: HistoryRange, after: string, through: string, background: boolean, direction: Parameters<typeof stageHistory>[2] = "tail"): Promise<void> {
  let next = BigInt(after)
  const end = BigInt(through)
  // Share both cuts across responses. Once a large event has been evicted,
  // a smaller event arriving beyond it would leave a hole in the page.
  const evicted: EvictedRange = {}
  let stopped = false
  async function worker(): Promise<void> {
    while (!stopped && read.active() && next < end) {
      let cursor = next
      next = next + span < end ? next + span : end
      const bound = next
      while (!stopped && read.active() && cursor < bound) {
        // A live event may already cover the remainder of a shortened page.
        cursor = BigInt(contiguousThrough(String(cursor), read.committed))
        if (cursor >= bound) break
        const page = await read.page({
          sessionId: read.id, afterSeq: String(cursor), limit: Number(bound - cursor), pageBytes,
        }, background)
        if (stopped || !read.active()) return
        for (const event of page) {
          if (event.sessionId !== read.id || event.seq !== String(cursor + 1n) || cursor >= bound) throw new Error(incomplete)
          cursor++
        }
        stageHistory(read.staged, page, direction, evicted)
        if (!page.length) {
          const live = BigInt(contiguousThrough(String(cursor), read.committed))
          if (live < bound) throw new Error(incomplete)
          break
        }
      }
    }
  }
  try { await Promise.all([worker(), worker()]) }
  finally { stopped = true }
}

export async function restoreHistory(read: HistoryRead): Promise<string> {
  const snapshotSeq = read.snapshot.session.lastEventSeq
  let cursor = read.after
  let floor = read.after
  const distance = BigInt(snapshotSeq) - BigInt(cursor)
  if (read.tail && distance > 0n && distance <= span) {
    const page = await read.page({ sessionId: read.id, afterSeq: cursor, limit: Number(distance), pageBytes, tail: true }, false)
    if (!read.active()) return floor
    // A short forward-only reply still has to cover the rest of the
    // snapshot through the normal contiguous reader.
    const end = page.at(-1)?.seq
    const start = end === snapshotSeq ? BigInt(snapshotSeq) - BigInt(page.length) : BigInt(cursor)
    if (start < BigInt(cursor) || page.length > distance || page.some((event, n) =>
      event.sessionId !== read.id || event.seq !== String(start + BigInt(n + 1)))) throw new Error(incomplete)
    stageHistory(read.staged, page, "tail")
    const first = read.staged.keys().next().value
    if (first) floor = cursor = String(BigInt(first) - 1n)
  }
  while (read.active()) {
    cursor = contiguousThrough(cursor, read.committed, read.staged)
    const target = maxSequence(snapshotSeq, read.target())!
    if (sequenceCompare(cursor, target) >= 0) break
    await fetchRange(read, cursor, target, BigInt(target) - BigInt(cursor) > span)
    if (!read.active()) break
    // Only a snapshot can supersede a prefix. A gap newer than the
    // snapshot still needs every event before its cursor can advance.
    const first = [...read.staged.keys()].sort(sequenceCompare)[0]
    if (first && BigInt(first) > BigInt(contiguousThrough(floor, read.committed)) + 1n) {
      const cut = BigInt(first) - 1n
      if (cut > BigInt(snapshotSeq)) throw new Error(incomplete)
      floor = String(cut)
    }
    const next = contiguousThrough(maxSequence(floor, cursor)!, read.committed, read.staged)
    if (next === cursor) throw new Error(incomplete)
    cursor = next
  }
  return floor
}
