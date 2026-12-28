import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import { toRaw, type Ref } from "vue"
import { eventBytes, fitHistory, readerBytes, residentBytes } from "./agent-history-turns.ts"
import type { useAgentSessionJournal } from "./agent-sessions-journal.ts"
import { readerPrefixLength, type AgentSessionView } from "./agent-sessions-shared.ts"

interface Options {
  views: Ref<Record<string, AgentSessionView>>
  journal: ReturnType<typeof useAgentSessionJournal>
  cold: Set<string>
  evicted(id: string): void
}

/** An inactive Session may still be waiting for a response on this client. */
export function inactiveSnapshot(snapshot: AgentSnapshot): AgentSnapshot {
  return {
    ...snapshot,
    turns: snapshot.turns.filter(turn => ["starting", "running", "cancelling"].includes(turn.state)),
    inputs: snapshot.inputs.filter(input => input.state !== "delivered" && input.state !== "withdrawn"),
    permissions: snapshot.permissions.filter(permission => permission.state === "pending"),
    elicitations: snapshot.elicitations.filter(question => question.state === "pending"),
    runs: snapshot.runs.slice(-1),
  }
}

export function hasActiveSessionState(snapshot: AgentSnapshot | null | undefined): boolean {
  if (!snapshot) return false
  return snapshot.turns.some(turn => ["starting", "running", "cancelling"].includes(turn.state))
    || snapshot.inputs.some(input => input.state !== "delivered" && input.state !== "withdrawn")
    || snapshot.permissions.some(permission => permission.state === "pending")
    || snapshot.elicitations.some(question => question.state === "pending")
}

/** Keep recently visited readers warm within one shared budget. Other views
 * keep their actionable state, not a hidden transcript or a gap-repair cursor. */
export function useHistoryRetention({ views, journal, cold, evicted }: Options) {
  const inactive = new Map<string, number>()

  function evict(id: string): void {
    inactive.delete(id)
    const previous = views.value[id]
    if (!previous) return
    cold.add(id)
    journal.forgetJournal(id)
    evicted(id)
    views.value[id] = {
      snapshot: previous.snapshot ? inactiveSnapshot(previous.snapshot) : null,
      snapshotSeq: previous.snapshotSeq, historySeq: "0", events: [], loading: false, error: null,
    }
  }

  function enforceBudget(): void {
    let total = 0
    for (const [key, extra] of inactive) total += extra + (journal.sizes.get(key) ?? 0)
    for (const [key, extra] of inactive) {
      if (inactive.size <= 2 && total <= residentBytes) break
      total -= extra + (journal.sizes.get(key) ?? 0)
      evict(key)
    }
  }

  function retain(id: string, loading: boolean): void {
    const current = views.value[id]
    if (!current || cold.has(id)) return
    // Invalidate the view identity now, so a late page cannot restart a read.
    if (loading) return evict(id)
    if (current.readers !== undefined && current.snapshot) {
      // The pane releases its growing range here. A later visit can restore
      // the saved anchor through normal history lookup.
      const displayed = toRaw(current.events)
      const limited = fitHistory(current.snapshot, displayed, false, undefined, readerBytes)
      if (limited !== displayed) {
        current.events = limited
        current.hasEarlier = true
      }
    }
    const extra = current.hasLater ? current.events : current.events.slice(0, readerPrefixLength(current))
    const retainedBytes = extra.reduce((n, event) => n + eventBytes(event), 0)
    inactive.delete(id)
    inactive.set(id, retainedBytes)
    enforceBudget()
  }

  function activate(id: string): void {
    inactive.delete(id)
    if (!cold.delete(id)) return
    // Reopening requires a fresh subscription. Never promote a summary to a
    // complete snapshot or use its cursor to skip the authoritative suffix.
    delete views.value[id]
  }

  function forget(id: string): void {
    inactive.delete(id)
    cold.delete(id)
  }

  return { retain, activate, forget, enforceBudget, inactive: (id: string) => inactive.has(id) }
}
