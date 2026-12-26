import { AGENT_HISTORY_MAX_EVENTS, type AgentEvent, type AgentInput, type AgentMethods, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { contiguousThrough, maxSequence, sequenceCompare } from "./agent-sessions-shared.ts"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { eventBytes, stagingBytes, turnEdges } from "./agent-history-turns.ts"

export const pageBytes = 256 * 1024
const span = BigInt(AGENT_HISTORY_MAX_EVENTS)
const incomplete = "Conversation history is incomplete; reconnect to load missing events"

/** Prefer a turn boundary, but never request a whole long turn to open its tail. */
export function recentHistoryStart(snapshot: AgentSnapshot, through = snapshot.session.lastEventSeq): string {
  const end = BigInt(through)
  const floor = end > span ? String(end - span) : "0"
  if (through !== snapshot.session.lastEventSeq) return floor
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
  through?: string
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

interface TailRead {
  id: string
  snapshot: AgentSnapshot
  active(): boolean
  page(after: string, limit: number): Promise<AgentEvent[]>
}

// A byte-limited suffix may contain only terminal controls and a delivered
// copy of the prompt. Recover the original input and answer in order when
// they are within the initial range. Never walk back through a whole journal.
async function stageTail(read: TailRead, staged: Map<string, AgentEvent>, from: string, through: string): Promise<string> {
  const after = BigInt(from)
  const turn = read.snapshot.turns.at(-1)
  const input = turn && read.snapshot.inputs.find(item => item.id === turn.initialInputId)
  const accepted = input && BigInt(input.acceptedSeq)
  const evicted: EvictedRange = {}
  let end = BigInt(through)
  for (let count = 0; end > after && read.active() && count < stagingBytes / pageBytes; count++) {
    const limit = Number(end - after)
    const page = await read.page(from, limit).catch(reason => {
      // A verified suffix is still readable if the optional earlier page
      // fails. Its preceding events remain reachable by paging up.
      if (!count) throw reason
      return []
    })
    // Only a nonempty, validated suffix can move the floor. An empty
    // first response must leave the entire range for the forward reader.
    if (!read.active() || !page.length) return count === 0 ? from : String(end)
    // A forward-only peer can return a prefix on the first request. Let
    // the contiguous reader finish it instead of skipping the unseen gap.
    const suffix = page.at(-1)!.seq === String(end)
    const start = suffix ? end - BigInt(page.length) : after
    if (page.length > limit || page.some((event, n) =>
      event.sessionId !== read.id || event.seq !== String(start + BigInt(n + 1)))) throw new Error(incomplete)
    if (!suffix && count) break
    stageHistory(staged, page, "tail", evicted)
    if (evicted.through) return evicted.through
    end = start
    if (!suffix) break
    if (turn?.endedAt && accepted !== undefined && accepted > after && accepted <= BigInt(through)) {
      // Backlogged inputs can have been accepted many turns before dispatch.
      if (end < accepted || page.some(event => {
        if (event.kind !== "input") return false
        const receipt = event.payload as AgentInput
        return receipt.id === turn.initialInputId && receipt.state === "dispatching"
      })) break
    } else if (page.some(event => event.kind === "acp" && "update" in event.payload
      && event.payload.update.sessionUpdate !== "usage_update")) break
  }
  return String(end)
}

/** A display-only preview can use a short forward result from an older
 * peer. It never repairs a live gap or advances a journal cursor. */
export async function previewTail(read: TailRead, through: string, after = recentHistoryStart(read.snapshot, through)) {
  const staged = new Map<string, AgentEvent>()
  await stageTail(read, staged, after, through)
  if (staged.size && !staged.has(through) && read.active()) {
    const last = [...staged.keys()].at(-1)!
    const limit = Number(BigInt(through) - BigInt(last))
    const page = await read.page(last, limit)
    if (read.active() && page.length <= limit && page.every((event, n) =>
      event.sessionId === read.id && event.seq === String(BigInt(last) + BigInt(n + 1)))) stageHistory(staged, page, "tail")
  }
  return [...staged.values()].sort((a, b) => sequenceCompare(a.seq, b.seq))
}

export async function restoreHistory(read: HistoryRead): Promise<string> {
  const snapshotSeq = read.through ?? read.snapshot.session.lastEventSeq
  const distance = BigInt(snapshotSeq) - BigInt(read.after)
  let floor = read.after
  if (read.tail && distance > 0n && distance <= span) {
    floor = await stageTail({
      id: read.id, snapshot: read.snapshot, active: read.active,
      page: (afterSeq, limit) => read.page({ sessionId: read.id, afterSeq, limit, pageBytes, tail: true }, false),
    }, read.staged, read.after, snapshotSeq)
  }
  let cursor = floor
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
