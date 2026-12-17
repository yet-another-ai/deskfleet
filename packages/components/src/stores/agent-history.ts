import { AGENT_HISTORY_MAX_EVENTS, type AgentEvent, type AgentMethods, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { conversationDigest } from "@deskfleet/protocol/agent-history-proof"
import { contiguousThrough, maxSequence, sequenceCompare } from "./agent-sessions-shared.ts"

const pageBytes = 512 * 1024
const span = BigInt(AGENT_HISTORY_MAX_EVENTS)
const incomplete = "Conversation history is incomplete; reconnect to load missing events"

/** Start on a turn boundary, including any steering that followed its initial input. */
export function recentHistoryStart(snapshot: AgentSnapshot): string {
  if (BigInt(snapshot.session.lastEventSeq) <= span) return "0"
  const tail = snapshot.turns.slice(snapshot.turns.at(-1)?.endedAt ? -3 : -4)
  if (!tail.length) return "0"
  const inputs = new Set(tail.map(turn => turn.initialInputId))
  let start = BigInt(snapshot.session.lastEventSeq)
  for (const input of snapshot.inputs) {
    if (!inputs.delete(input.id)) continue
    const seq = BigInt(input.acceptedSeq)
    if (seq <= start) start = seq - 1n
  }
  return inputs.size || start < 0n || start >= BigInt(snapshot.session.lastEventSeq) ? "0" : String(start)
}

interface HistoryRead {
  id: string
  snapshot: AgentSnapshot
  after: string
  committed: ReadonlyMap<string, AgentEvent>
  staged: Map<string, AgentEvent>
  target(): string
  active(): boolean
  page(params: AgentMethods["_deskfleet/session/history"]["params"], background: boolean): Promise<AgentEvent[]>
  verify(params: AgentMethods["_deskfleet/session/verify-history"]["params"]): Promise<boolean>
  cached?: readonly AgentEvent[]
  publishTail(events: Iterable<AgentEvent>): void
}

/** Only a proof over the actual cached events can bridge a gap in the durable journal. */
async function verifiedPrefix(read: HistoryRead): Promise<string> {
  const events = read.cached
  const throughSeq = events?.at(-1)?.seq
  if (!events || !throughSeq || !/^\d+$/u.test(throughSeq)
    || sequenceCompare(throughSeq, read.after) <= 0 || sequenceCompare(throughSeq, read.snapshot.session.lastEventSeq) > 0) return read.after
  const digest = await conversationDigest(read.id, events)
  if (!digest || !read.active()) return read.after
  const verified = await read.verify({ sessionId: read.id, throughSeq, digest })
  if (verified !== true || !read.active()) return read.after
  for (const event of events) read.staged.set(event.seq, event)
  return throughSeq
}

/** A pair of workers claims disjoint sequence ranges. A short byte-limited page
 * continues inside its range. Nothing past a gap advances the contiguous cursor. */
async function fetchRange(read: HistoryRead, after: string, through: string, background: boolean): Promise<void> {
  let next = BigInt(after)
  const end = BigInt(through)
  let stopped = false
  async function worker(): Promise<void> {
    while (!stopped && read.active() && next < end) {
      let cursor = next
      next = next + span < end ? next + span : end
      const bound = next
      while (!stopped && read.active() && cursor < bound) {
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
  let cursor = await verifiedPrefix(read).catch(() => read.after)
  if (!read.active()) return
  const snapshotSeq = read.snapshot.session.lastEventSeq
  const start = recentHistoryStart(read.snapshot)
  const showRecent = sequenceCompare(start, cursor) > 0 && read.after === "0"
  if (showRecent) {
    await fetchRange(read, start, snapshotSeq, false)
    if (!read.active()) return
    // Don't present a stale prefix as contiguous with the recent turns.
    const recent = [...read.staged.values()].filter(event => sequenceCompare(event.seq, start) > 0)
    read.publishTail(recent.sort((a, b) => sequenceCompare(a.seq, b.seq)))
  }
  while (read.active()) {
    cursor = contiguousThrough(cursor, read.committed, read.staged)
    const target = maxSequence(snapshotSeq, read.target())!
    if (sequenceCompare(cursor, target) >= 0) return
    const backfill = showRecent && sequenceCompare(cursor, start) < 0
    const through = backfill ? start : target
    await fetchRange(read, cursor, through, backfill || BigInt(through) - BigInt(cursor) > span)
    if (!read.active()) return
    const next = contiguousThrough(cursor, read.committed, read.staged)
    if (next === cursor) throw new Error(incomplete)
    cursor = next
  }
}
