import { z } from "zod"
import type { MachineOperations } from "../machine/operations.ts"
import { summarizeSessionSnapshot } from "./telemetry.ts"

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
const claimsByAgents = new WeakMap<object, Map<string, SessionLockEntry>>()

function tableFor(agents: MachineOperations["agents"]): Map<string, SessionLockEntry> {
  let table = claimsByAgents.get(agents as object)
  if (!table) {
    table = new Map()
    claimsByAgents.set(agents as object, table)
  }
  return table
}

function isMissingSessionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const code = (error as { code?: unknown }).code
  if (code === "ENOENT") return true
  const message = error instanceof Error ? error.message : String(error)
  return /\bnot found\b|\bunknown session\b|\bdeleted\b|\bdoes not exist\b/iu.test(message)
}

export async function activeResourceLocks(agents: MachineOperations["agents"]): Promise<ActiveResourceLock[]> {
  const table = claimsByAgents.get(agents as object)
  if (!table || table.size === 0) return []
  const active: ActiveResourceLock[] = []
  for (const [sessionId, entry] of [...table.entries()]) {
    if (entry.committed.size > 0) {
      let busy = false
      if (typeof agents.journal?.read === "function") {
        try {
          const snapshot = await agents.journal.read(sessionId)
          if (snapshot?.session?.archiveState !== "archived" && snapshot?.session?.lifecycle !== "deleting") {
            // Treat sessions with explicit runtime turns/inputs via summarizeSessionSnapshot;
            // for minimal stubs without turns arrays, keep the claim until overwritten/cleared.
            busy = Array.isArray(snapshot.turns) ? summarizeSessionSnapshot(snapshot).busy : true
          }
        } catch (error) {
          // Only prune on definitive missing/deleted session errors; preserve claims across transient read failures.
          busy = !isMissingSessionError(error)
        }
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
  const decrementPending = () => {
    for (const lock of uniqueLocks) {
      const next = (entry.pending.get(lock) ?? 0) - 1
      if (next > 0) entry.pending.set(lock, next)
      else entry.pending.delete(lock)
    }
  }
  let settled = false
  return {
    commit() {
      if (settled) return
      settled = true
      if (table.get(sessionId) !== entry) return
      for (const lock of uniqueLocks) entry.committed.add(lock)
      decrementPending()
    },
    rollback() {
      if (settled) return
      settled = true
      if (table.get(sessionId) !== entry) return
      decrementPending()
      if (entry.committed.size === 0 && entry.pending.size === 0) table.delete(sessionId)
    },
  }
}

export function recordResourceLocks(
  agents: MachineOperations["agents"],
  sessionId: string,
  locks: readonly string[] | undefined,
): void {
  if (!locks?.length) return
  const table = tableFor(agents)
  let entry = table.get(sessionId)
  if (!entry) {
    entry = { committed: new Set(), pending: new Map() }
    table.set(sessionId, entry)
  }
  for (const lock of locks) entry.committed.add(lock)
}

export function releaseResourceLocks(
  agents: MachineOperations["agents"],
  sessionId: string,
  locks?: readonly string[],
): void {
  const table = claimsByAgents.get(agents as object)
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
  const entry = claimsByAgents.get(agents as object)?.get(sessionId)
  if (!entry) return []
  return [...new Set([...entry.committed, ...entry.pending.keys()])].sort()
}
