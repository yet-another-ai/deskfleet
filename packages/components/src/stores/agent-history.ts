import { AGENT_HISTORY_MAX_EVENTS, type AgentEvent, type AgentMethods, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { conversationDigest } from "@deskfleet/protocol/agent-history-proof"
import { contiguousThrough, maxSequence, sequenceCompare } from "./agent-sessions-shared.ts"
import { turnEdges } from "./agent-history-turns.ts"

const pageBytes = 512 * 1024
const span = BigInt(AGENT_HISTORY_MAX_EVENTS)
const incomplete = "Conversation history is incomplete; reconnect to load missing events"

/** Start on a turn boundary, including any steering that followed its initial input. */
export function recentHistoryStart(snapshot: AgentSnapshot): string {
  if (BigInt(snapshot.session.lastEventSeq) <= span && snapshot.turns.length <= 8) return "0"
  const tail = snapshot.turns.slice(snapshot.turns.at(-1)?.endedAt ? -3 : -4)
  if (!tail.length) return "0"
  const inputs = new Set(tail.map(turn => turn.initialInputId))
  let start = BigInt(snapshot.session.lastEventSeq)
  for (const input of snapshot.inputs) {
    if (!inputs.delete(input.id)) continue
    const seq = BigInt(input.acceptedSeq)
    if (seq <= start) start = seq - 1n
  }
  if (inputs.size || start < 0n || start >= BigInt(snapshot.session.lastEventSeq)) return "0"
  return turnEdges(snapshot, snapshot.session.lastEventSeq).findLast(edge => BigInt(edge) <= start) ?? "0"
}

export interface HistoryRange {
  id: string
  committed: ReadonlyMap<string, AgentEvent>
  staged: Map<string, AgentEvent>
  active(): boolean
  page(params: AgentMethods["_deskfleet/session/history"]["params"], background: boolean): Promise<AgentEvent[]>
  verify(params: AgentMethods["_deskfleet/session/verify-history"]["params"]): Promise<boolean>
  ranges: boolean
}
interface HistoryRead extends HistoryRange {
  snapshot: AgentSnapshot
  after: string
  target(): string
  cached?: readonly AgentEvent[]
}

/** A cached segment can replace a network read only after the daemon
 * authenticates the same Session, sequence interval and event contents. */
export async function verifiedSegment(read: HistoryRange, events: readonly AgentEvent[] | undefined, after: string, end: string): Promise<string> {
  const throughSeq = events?.at(-1)?.seq
  if (!events || !throughSeq || !/^\d+$/u.test(throughSeq) || (after !== "0" && !read.ranges)
    || sequenceCompare(throughSeq, after) <= 0 || sequenceCompare(throughSeq, end) > 0) return after
  const digest = await conversationDigest(read.id, events, after)
  if (!digest || !read.active()) return after
  const verified = await read.verify({ sessionId: read.id, ...(after !== "0" && { afterSeq: after }), throughSeq, digest })
  if (verified !== true || !read.active()) return after
  for (const event of events) read.staged.set(event.seq, event)
  return throughSeq
}

/** A pair of workers claims disjoint sequence ranges. A short byte-limited page
 * continues inside its range. Nothing past a gap advances the contiguous cursor. */
export async function fetchRange(read: HistoryRange, after: string, through: string, background: boolean): Promise<void> {
  let next = BigInt(after)
  const end = BigInt(through)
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
          read.staged.set(event.seq, event)
          cursor++
        }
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

export async function restoreHistory(read: HistoryRead): Promise<void> {
  const snapshotSeq = read.snapshot.session.lastEventSeq
  const start = read.after
  const cached = read.cached?.filter(event => /^\d+$/u.test(event.seq) && sequenceCompare(event.seq, start) > 0)
  let cursor = await verifiedSegment(read, cached, start, snapshotSeq).catch(() => start)
  while (read.active()) {
    cursor = contiguousThrough(cursor, read.committed, read.staged)
    const target = maxSequence(snapshotSeq, read.target())!
    if (sequenceCompare(cursor, target) >= 0) break
    await fetchRange(read, cursor, target, BigInt(target) - BigInt(cursor) > span)
    if (!read.active()) break
    const next = contiguousThrough(cursor, read.committed, read.staged)
    if (next === cursor) throw new Error(incomplete)
    cursor = next
  }
}
