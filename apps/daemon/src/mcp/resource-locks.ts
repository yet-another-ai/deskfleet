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
  locks: Set<string>
  pendingSubmissions: number
}

// Registration-scoped in-memory lock table keyed by the registration's AgentSessions instance.
// Claims stay active while a submission is in flight and auto-expire once the holding Session is idle.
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
    let busy = entry.pendingSubmissions > 0
    if (!busy && typeof agents.journal?.read === "function") {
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
    if (!busy && entry.pendingSubmissions === 0) {
      table.delete(sessionId)
      continue
    }
    for (const lock of entry.locks) active.push({ lock, sessionId })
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
    entry = { locks: new Set(), pendingSubmissions: 0 }
    table.set(sessionId, entry)
  }
  const added: string[] = []
  for (const lock of locks) {
    if (!entry.locks.has(lock)) {
      entry.locks.add(lock)
      added.push(lock)
    }
  }
  entry.pendingSubmissions += 1
  let settled = false
  return {
    commit() {
      if (settled) return
      settled = true
      entry.pendingSubmissions = Math.max(0, entry.pendingSubmissions - 1)
    },
    rollback() {
      if (settled) return
      settled = true
      entry.pendingSubmissions = Math.max(0, entry.pendingSubmissions - 1)
      for (const lock of added) entry.locks.delete(lock)
      if (entry.locks.size === 0 && entry.pendingSubmissions === 0) table.delete(sessionId)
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
    entry = { locks: new Set(), pendingSubmissions: 0 }
    table.set(sessionId, entry)
  }
  for (const lock of locks) entry.locks.add(lock)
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
  for (const lock of locks) entry.locks.delete(lock)
  if (entry.locks.size === 0 && entry.pendingSubmissions === 0) table.delete(sessionId)
}

export function sessionResourceLocks(agents: MachineOperations["agents"], sessionId: string): string[] {
  const entry = claimsByAgents.get(agents as object)?.get(sessionId)
  return entry ? [...entry.locks].sort() : []
}
