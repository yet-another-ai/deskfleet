import { z } from "zod"
import { AgentSessionNotFoundError } from "../agent/store.ts"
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
}

// Registration-scoped in-memory lock table keyed by the registration's AgentSessions instance.
// Per-lock pending reference counts protect overlapping in-flight submissions, while committed
// locks auto-expire once the holding Session is idle.
const claimsByAgents = new WeakMap<MachineOperations["agents"], Map<string, SessionLockEntry>>()

function tableFor(agents: MachineOperations["agents"]): Map<string, SessionLockEntry> {
  let table = claimsByAgents.get(agents)
  if (!table) {
    table = new Map()
    claimsByAgents.set(agents, table)
  }
  return table
}

export function isMissingSessionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  if (error instanceof AgentSessionNotFoundError) return true
  if ((error as { code?: unknown }).code === "AGENT_SESSION_NOT_FOUND") return true
  const message = error instanceof Error ? error.message : String(error)
  return /\b(?:agent\s+)?session(?:\s+\S+)?\s+(?:was\s+not\s+found|does\s+not\s+exist)\b|\bunknown\s+(?:agent\s+)?session\b/iu.test(message)
}

export async function activeResourceLocks(agents: MachineOperations["agents"]): Promise<ActiveResourceLock[]> {
  const table = claimsByAgents.get(agents)
  if (!table || table.size === 0) return []
  const active: ActiveResourceLock[] = []
  for (const [sessionId, entry] of [...table.entries()]) {
    if (entry.committed.size > 0) {
      let busy = false
      try {
        busy = (await agents.journal.telemetry([sessionId]))[sessionId]?.busy ?? false
      } catch (error) {
        // Only prune on definitive missing/deleted session errors; preserve claims across transient read failures.
        busy = !isMissingSessionError(error)
      }
      if (!busy) entry.committed.clear()
    }
    const held = new Set<string>([...entry.committed, ...entry.pending.keys()])
    if (held.size === 0) {
      table.delete(sessionId)
      continue
    }
    for (const lock of held) active.push({ lock, sessionId })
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
    entry = { committed: new Set(), pending: new Map() }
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
  if (!locks) {
    table.delete(sessionId)
    return
  }
  const entry = table.get(sessionId)
  if (!entry) return
  for (const lock of locks) {
    entry.committed.delete(lock)
    entry.pending.delete(lock)
  }
  if (entry.committed.size === 0 && entry.pending.size === 0) table.delete(sessionId)
}

export function sessionResourceLocks(agents: MachineOperations["agents"], sessionId: string): string[] {
  const entry = claimsByAgents.get(agents)?.get(sessionId)
  if (!entry) return []
  return [...new Set([...entry.committed, ...entry.pending.keys()])].sort()
}
