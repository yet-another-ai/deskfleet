import { z } from "zod"
import { AgentSessionNotFoundError, timestamp, type AgentJournal } from "../agent/store.ts"
import type { MachineOperations } from "../machine/operations.ts"

export interface ActiveResourceLock {
  lock: string
  sessionId: string
}

const lockTokenPattern = /^[a-z0-9][a-z0-9:._/-]{0,63}$/u

export const resourceLocksSchema = z
  .array(z.string().trim().toLowerCase().regex(lockTokenPattern, "Invalid resource lock name"))
  .max(8)
  .transform(locks => [...new Set(locks)])

interface SessionLockEntry {
  committed: Set<string>
  pending: Map<string, number>
  revision: number
}

// Registration-scoped in-memory lock table keyed by the registration's AgentSessions instance.
// Per-lock pending reference counts protect overlapping in-flight submissions, while committed
// locks auto-expire once the holding Session is idle. Committed locks are also mirrored onto
// the Session journal so a daemon restart can restore them while the Session stays busy.
const claimsByAgents = new WeakMap<MachineOperations["agents"], Map<string, SessionLockEntry>>()
const restoredAgents = new WeakSet<MachineOperations["agents"]>()

function tableFor(agents: MachineOperations["agents"]): Map<string, SessionLockEntry> {
  let table = claimsByAgents.get(agents)
  if (!table) {
    table = new Map()
    claimsByAgents.set(agents, table)
  }
  return table
}

function sortedLocks(locks: Iterable<string>): string[] {
  return [...new Set(locks)].sort()
}

function sameLocks(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((lock, index) => lock === right[index])
}

export function isMissingSessionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  if (error instanceof AgentSessionNotFoundError) return true
  if ((error as { code?: unknown }).code === "AGENT_SESSION_NOT_FOUND") return true
  const message = error instanceof Error ? error.message : String(error)
  return /\b(?:agent\s+)?session(?:\s+\S+)?\s+(?:was\s+not\s+found|does\s+not\s+exist)\b|\bunknown\s+(?:agent\s+)?session\b/iu.test(message)
}

/** Mirror locks onto the Session record so restarts can restore them. */
export async function persistSessionResourceLocks(
  journal: AgentJournal,
  sessionId: string,
  locks: readonly string[],
): Promise<void> {
  const next = sortedLocks(locks)
  await journal.serial(sessionId, async () => {
    const current = await journal.session(sessionId)
    const previous = sortedLocks(current.resourceLocks ?? [])
    if (sameLocks(previous, next)) return
    const { resourceLocks: _cleared, ...rest } = current
    const session = {
      ...rest,
      ...(next.length ? { resourceLocks: next } : {}),
      updatedAt: timestamp(),
      lastEventSeq: String(BigInt(current.lastEventSeq) + 1n),
    }
    await journal.commit(current, {
      session,
      events: [journal.event(sessionId, "session", session)],
    })
  })
}

/** Committed locks only. Pending in-flight reservations stay process-local. */
export function sessionCommittedResourceLocks(agents: MachineOperations["agents"], sessionId: string): string[] {
  const entry = claimsByAgents.get(agents)?.get(sessionId)
  if (!entry) return []
  return sortedLocks(entry.committed)
}

/**
 * Persist locks inside the Session journal queue. Re-reads the live committed
 * set under the queue so a concurrent claim, rollback, or idle clear cannot
 * overwrite with a stale snapshot. Pass `claimed` for an in-flight reservation
 * that should survive a crash after submit acceptance but before commit.
 */
export async function persistLiveCommittedResourceLocks(
  agents: MachineOperations["agents"],
  sessionId: string,
  claimed: readonly string[] = [],
): Promise<void> {
  await agents.journal.serial(sessionId, async () => {
    const next = sortedLocks([...sessionCommittedResourceLocks(agents, sessionId), ...claimed])
    const current = await agents.journal.session(sessionId)
    const previous = sortedLocks(current.resourceLocks ?? [])
    if (sameLocks(previous, next)) return
    const { resourceLocks: _cleared, ...rest } = current
    const session = {
      ...rest,
      ...(next.length ? { resourceLocks: next } : {}),
      updatedAt: timestamp(),
      lastEventSeq: String(BigInt(current.lastEventSeq) + 1n),
    }
    await agents.journal.commit(current, {
      session,
      events: [agents.journal.event(sessionId, "session", session)],
    })
  })
}

/** Rebuild the in-memory table from durable Session records after recovery. */
export async function restoreResourceLocks(agents: MachineOperations["agents"]): Promise<void> {
  if (restoredAgents.has(agents)) return
  restoredAgents.add(agents)
  const table = tableFor(agents)
  const sessions = await agents.journal.list()
  const busyIds = sessions
    .filter(session => session.resourceLocks?.length
      && session.archiveState !== "archived"
      && session.lifecycle !== "deleting")
    .map(session => session.id)
  const telemetry = busyIds.length ? await agents.journal.telemetry(busyIds) : {}
  for (const session of sessions) {
    const locks = sortedLocks(session.resourceLocks ?? [])
    if (!locks.length) continue
    if (session.archiveState === "archived" || session.lifecycle === "deleting") {
      await persistSessionResourceLocks(agents.journal, session.id, []).catch(() => {})
      continue
    }
    if (telemetry[session.id]?.busy) {
      let entry = table.get(session.id)
      if (!entry) {
        entry = { committed: new Set(), pending: new Map(), revision: 0 }
        table.set(session.id, entry)
      }
      for (const lock of locks) entry.committed.add(lock)
      continue
    }
    // Interrupted-only Sessions become idle in recovery; drop stale durable locks.
    table.delete(session.id)
    await persistSessionResourceLocks(agents.journal, session.id, []).catch(() => {})
  }
}

export async function activeResourceLocks(agents: MachineOperations["agents"]): Promise<ActiveResourceLock[]> {
  const table = claimsByAgents.get(agents)
  if (!table || table.size === 0) return []
  const active: ActiveResourceLock[] = []
  const cleared: string[] = []
  for (const [sessionId, observed] of [...table.entries()]) {
    if (observed.committed.size > 0) {
      const revision = observed.revision
      let busy = false
      try {
        busy = (await agents.journal.telemetry([sessionId]))[sessionId]?.busy ?? false
      } catch (error) {
        // Only prune on definitive missing/deleted session errors; preserve claims across transient read failures.
        busy = !isMissingSessionError(error)
      }
      if (!busy && observed.revision === revision) {
        observed.committed.clear()
        cleared.push(sessionId)
      }
    }
    // Stop can remove an entire entry during the read. Report its replacement
    // without applying the previous entry's idle observation to it.
    const entry = table.get(sessionId)
    if (!entry) continue
    const held = new Set<string>([...entry.committed, ...entry.pending.keys()])
    if (held.size === 0) {
      table.delete(sessionId)
      continue
    }
    for (const lock of held) active.push({ lock, sessionId })
  }
  for (const sessionId of cleared) {
    // Re-read committed locks inside the journal queue so a newer claim that
    // landed after the idle observation cannot be wiped by this clear.
    await persistLiveCommittedResourceLocks(agents, sessionId).catch(() => {})
  }
  active.sort((a, b) => a.lock.localeCompare(b.lock) || a.sessionId.localeCompare(b.sessionId))
  return active
}

export async function findResourceLockConflicts(
  agents: MachineOperations["agents"],
  requested: readonly string[],
  excludeSessionId?: string,
): Promise<ActiveResourceLock[]> {
  if (requested.length === 0) return []
  const wanted = new Set(requested)
  const active = await activeResourceLocks(agents)
  return active.filter(entry => wanted.has(entry.lock) && entry.sessionId !== excludeSessionId)
}

export function beginResourceLockClaim(
  agents: MachineOperations["agents"],
  sessionId: string,
  locks: readonly string[] | undefined,
): { commit(): void; rollback(): void } {
  if (!locks?.length) return { commit() {}, rollback() {} }
  const table = tableFor(agents)
  let entry = table.get(sessionId)
  if (!entry) {
    entry = { committed: new Set(), pending: new Map(), revision: 0 }
    table.set(sessionId, entry)
  }
  const uniqueLocks = [...new Set(locks)]
  for (const lock of uniqueLocks) {
    entry.pending.set(lock, (entry.pending.get(lock) ?? 0) + 1)
  }
  let settled = false
  const settle = (commit: boolean) => {
    if (settled || table.get(sessionId) !== entry) return
    settled = true
    if (commit) entry.revision++
    for (const lock of uniqueLocks) {
      if (commit) entry.committed.add(lock)
      const next = (entry.pending.get(lock) ?? 0) - 1
      if (next > 0) entry.pending.set(lock, next)
      else entry.pending.delete(lock)
    }
    if (!entry.committed.size && !entry.pending.size) table.delete(sessionId)
  }
  return { commit: () => settle(true), rollback: () => settle(false) }
}

export function releaseResourceLocks(
  agents: MachineOperations["agents"],
  sessionId: string,
  locks?: readonly string[],
): void {
  const table = claimsByAgents.get(agents)
  if (!table) return
  const entry = table.get(sessionId)
  if (!entry) return
  // A stop may finish before a pending submission commits. Only its
  // matching commit or rollback may release an in-flight reservation.
  if (!locks) entry.committed.clear()
  else for (const lock of locks) entry.committed.delete(lock)
  if (entry.committed.size === 0 && entry.pending.size === 0) table.delete(sessionId)
}

export function sessionResourceLocks(agents: MachineOperations["agents"], sessionId: string): string[] {
  const entry = claimsByAgents.get(agents)?.get(sessionId)
  if (!entry) return []
  return sortedLocks([...entry.committed, ...entry.pending.keys()])
}
