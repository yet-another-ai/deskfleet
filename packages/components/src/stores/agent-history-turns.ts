import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import { mainThreadBudgetMs, yieldToMain } from "../services/yield-to-main.ts"
import { sequenceCompare } from "./agent-sessions-shared.ts"

export const pageTurns = 6
export const residentTurns = 24
export const residentBytes = 8 * 1024 * 1024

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
 * UTF-16 serialized size bounds the events we keep between renders. An
 * individual turn remains indivisible, even if it exceeds the soft limit. */
export function eventBytes(event: AgentEvent): number {
  const cached = sizes.get(event)
  if (cached !== undefined) return cached
  const size = JSON.stringify(event).length * 2
  sizes.set(event, size)
  return size
}

export function fitHistory(snapshot: AgentSnapshot, events: AgentEvent[], fromStart: boolean, anchor?: string): AgentEvent[] {
  const end = events.at(-1)?.seq
  if (!end) return events
  // Live journal trimming is atomic. Its events already have cached sizes.
  return historyFit(new Set(turnEdges(snapshot, end)), events, fromStart, anchor)()!
}

/** Cold events can contain megabytes of tool output. Allow the browser to
 * handle input between batches without ever publishing an incomplete turn. */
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

function historyFit(boundaries: ReadonlySet<string>, events: AgentEvent[], fromStart: boolean, anchor?: string) {
  let bytes = 0, turns = 0, position = 0
  let cut = fromStart ? 0 : events.length
  const first = events[0]!.seq
  const end = events.at(-1)!.seq
  const protectedSeq = anchor && sequenceCompare(first, anchor) <= 0 && sequenceCompare(anchor, end) <= 0 ? anchor : undefined
  return function resume(deadline?: number): AgentEvent[] | undefined {
    while (position < events.length) {
      const index = fromStart ? position : events.length - position - 1
      const event = events[index]!
      bytes += eventBytes(event)
      if ((bytes > residentBytes || turns >= residentTurns) && cut > 0 && cut < events.length) {
        const keepsAnchor = !protectedSeq || (fromStart
          ? sequenceCompare(events[cut - 1]!.seq, protectedSeq) >= 0
          : sequenceCompare(events[cut]!.seq, protectedSeq) <= 0)
        if (keepsAnchor) return fromStart ? events.slice(0, cut) : events.slice(cut)
      }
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
