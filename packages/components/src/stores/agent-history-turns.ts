import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import { mainThreadBudgetMs, yieldToMain } from "../services/yield-to-main.ts"
import { sequenceCompare } from "./agent-sessions-shared.ts"

export const pageTurns = 6
export const residentTurns = 24
export const residentBytes = 8 * 1024 * 1024
// A live journal, bounded reader and replacement page use 6.25 MiB.
// Reserve the rest for two 256 KiB wire reads (up to twice that size
// in UTF-16), 512 KiB of previews and the 256 KiB display batch.
// A mounted pane retains previously read pages outside this budget.
export const liveBytes = residentBytes / 4
export const readerBytes = 2.25 * 1024 * 1024
export const stagingBytes = residentBytes / 4
export const readerSpan = 3_000n

/** Exclusive cursors before initial inputs, including any preamble. */
export function turnEdges(snapshot: AgentSnapshot, through: string): string[] {
  const inputs = new Map(snapshot.inputs.map(input => [input.id, input]))
  const edges = new Set(["0"])
  for (const [index, turn] of snapshot.turns.entries()) {
    const input = inputs.get(turn.initialInputId)
    if (!input) continue
    // A backlog input is accepted before it is dispatched. Its receipt may
    // fall inside the previous response (or a queue of several turns).
    // Leave such turns together until there is a safe boundary again.
    const ended = snapshot.turns[index - 1]?.endedAt
    if (ended && input.createdAt < ended && ended <= turn.startedAt) continue
    const start = BigInt(input.acceptedSeq) - 1n
    if (start > 0n && start < BigInt(through)) edges.add(String(start))
  }
  if (through !== "0") edges.add(through)
  return [...edges].sort(sequenceCompare)
}

export const beforeEvent = (event: AgentEvent) => String(BigInt(event.seq) - 1n)

const sizes = new WeakMap<AgentEvent, number>()

/** Immutable journal events can be resized across pages without serializing
 * their entire tool output again. Weak keys never keep a released event alive.
 * UTF-16 serialized size bounds the events we keep between renders. */
export function eventBytes(event: AgentEvent): number {
  const cached = sizes.get(event)
  if (cached !== undefined) return cached
  const size = JSON.stringify(event).length * 2
  sizes.set(event, size)
  return size
}

export function fitHistory(snapshot: AgentSnapshot, events: AgentEvent[], fromStart: boolean, anchor?: string, budget = liveBytes): AgentEvent[] {
  const end = events.at(-1)?.seq
  if (!end) return events
  // Live journal trimming is atomic. Its events already have cached sizes.
  return historyFit(new Set(turnEdges(snapshot, end)), events, fromStart, anchor, budget)()!
}

/** Keep complete turns where possible. A long turn also has sequence edges. */
export async function fitHistoryPage(boundaries: ReadonlySet<string>, events: AgentEvent[], fromStart: boolean, active: () => boolean, anchor?: string): Promise<AgentEvent[]> {
  if (!events.length) return events
  const resume = historyFit(boundaries, events, fromStart, anchor)
  while (active()) {
    const result = resume(performance.now() + mainThreadBudgetMs)
    if (result) return result
    await yieldToMain()
  }
  return []
}

function historyFit(boundaries: ReadonlySet<string>, events: AgentEvent[], fromStart: boolean, anchor?: string, budget = readerBytes) {
  let bytes = 0, turns = 0, position = 0, hasPagedBody = false
  let cut = fromStart ? 0 : events.length
  const first = events[0]!.seq
  const end = events.at(-1)!.seq
  const protectedSeq = anchor && sequenceCompare(first, anchor) <= 0 && sequenceCompare(anchor, end) <= 0 ? anchor : undefined
  return function resume(deadline?: number): AgentEvent[] | undefined {
    while (position < events.length) {
      const index = fromStart ? position : events.length - position - 1
      const event = events[index]!
      const nextBytes = bytes + eventBytes(event)
      // Isolate a paged body on an unanchored read. While scrolling, cutting
      // immediately after the anchored turn can evict the rest of the viewport
      // even when it easily fits alongside the new turn.
      hasPagedBody ||= !!event.historyPart
      if (((hasPagedBody && !protectedSeq) || nextBytes > budget || turns >= residentTurns) && cut > 0 && cut < events.length) {
        const keepsAnchor = !protectedSeq || (fromStart
          ? sequenceCompare(events[cut - 1]!.seq, protectedSeq) >= 0
          : sequenceCompare(events[cut]!.seq, protectedSeq) <= 0)
        if (keepsAnchor) return fromStart ? events.slice(0, cut) : events.slice(cut)
      }
      if (position && nextBytes > budget) {
        const start = fromStart ? 0 : index + 1
        const stop = fromStart ? index : events.length
        if (protectedSeq && (sequenceCompare(events[start]!.seq, protectedSeq) > 0 || sequenceCompare(events[stop - 1]!.seq, protectedSeq) < 0)) {
          // The user moved during preparation. Keep the anchor and the
          // nearest contiguous events toward the requested direction.
          const at = events.findIndex(item => item.seq === protectedSeq)
          if (at >= 0) {
            const near = fromStart ? events.slice(0, at + 1) : events.slice(at)
            return historyFit(boundaries, near, !fromStart, undefined, budget)()
          }
        }
        return events.slice(start, stop)
      }
      bytes = nextBytes
      if (fromStart ? boundaries.has(event.seq) : boundaries.has(beforeEvent(event))) {
        turns++
        cut = fromStart ? index + 1 : index
      }
      position++
      if (deadline !== undefined && position < events.length && performance.now() >= deadline) return
    }
    return events
  }
}
