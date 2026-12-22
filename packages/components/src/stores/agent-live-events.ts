import type { AgentEvent } from "@deskfleet/protocol/agent"
import { shallowReactive, shallowRef, toRaw, type ShallowRef } from "vue"
import { readerPrefixLength, sequenceCompare, type AgentSessionView } from "./agent-sessions-shared.ts"

export function followsTail(events: AgentEvent[], additions: AgentEvent[]): boolean {
  let previous = events.at(-1)?.seq
  for (const event of additions) {
    if (previous !== undefined && sequenceCompare(event.seq, previous) <= 0) return false
    previous = event.seq
  }
  return true
}

/** Usage and pending inputs follow the live suffix even while the reader pages.
 * Keep array identity across appends so incremental selectors can skip history. */
export function createLiveEvents() {
  const suffixes = new WeakMap<AgentEvent[], { offset: number; events: AgentEvent[] }>()
  const detached = new WeakMap<AgentSessionView, ShallowRef<AgentEvent[]>>()

  function read(view: AgentSessionView, ordered: () => AgentEvent[]): AgentEvent[] {
    if (view.hasLater || view.printing) {
      if (view.historySeq === "0") return []
      let tail = detached.get(view)
      if (!tail) {
        tail = shallowRef(shallowReactive(ordered()))
        detached.set(view, tail)
      }
      return tail.value
    }
    detached.delete(view)
    const offset = readerPrefixLength(view)
    if (!offset) return view.events
    // A prepend, trim, or preview rollback replaces the display array. Only
    // copy references once for this window, without tracking each array index.
    let suffix = suffixes.get(view.events)
    if (suffix?.offset !== offset) {
      suffix = { offset, events: shallowReactive(toRaw(view.events).slice(offset)) }
      suffixes.set(view.events, suffix)
    }
    return suffix.events
  }

  function append(display: AgentEvent[], additions: AgentEvent[]): void {
    const suffix = suffixes.get(display)
    display.push(...additions)
    suffix?.events.push(...additions)
  }

  // Detached readers follow commits only. A repaired gap or journal trim
  // replaces the source, forcing selectors to discard any stale results.
  function commit(view: AgentSessionView, additions: AgentEvent[] | undefined, ordered: () => AgentEvent[]): void {
    const tail = detached.get(view)
    if (!tail) return
    if (!view.hasLater && !view.printing) detached.delete(view)
    else if (!additions || !followsTail(tail.value, additions)) tail.value = shallowReactive(ordered())
    else tail.value.push(...additions)
  }

  return { read, append, commit }
}
