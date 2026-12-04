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

// Registration-scoped in-memory lock table keyed by the registration's AgentSessions instance.
// Claims auto-expire as soon as their holding Session is no longer busy.
const claimsByAgents = new WeakMap<object, Map<string, Set<string>>>()

function tableFor(agents: MachineOperations["agents"]): Map<string, Set<string>> {
  let table = claimsByAgents.get(agents as object)
  if (!table) {
    table = new Map()
    claimsByAgents.set(agents as object, table)
  }
  return table
}

export async function activeResourceLocks(agents: MachineOperations["agents"]): Promise<ActiveResourceLock[]> {
  const table = claimsByAgents.get(agents as object)
  if (!table || table.size === 0) return []
  const active: ActiveResourceLock[] = []
  for (const [sessionId, locks] of [...table.entries()]) {
    let busy = false
    if (typeof agents.journal?.read === "function") {
      try {
        const snapshot = await agents.journal.read(sessionId)
        if (snapshot?.session?.archiveState !== "archived" && snapshot?.session?.lifecycle !== "deleting") {
          // Treat sessions with explicit runtime turns/inputs via summarizeSessionSnapshot;
          // for minimal stubs without turns arrays, keep the claim until overwritten/cleared.
          busy = Array.isArray(snapshot.turns) ? summarizeSessionSnapshot(snapshot).busy : true
        }
      } catch {
        busy = false
      }
    }
    if (!busy) {
      table.delete(sessionId)
      continue
    }
    for (const lock of locks) active.push({ lock, sessionId })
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

export function recordResourceLocks(
  agents: MachineOperations["agents"],
  sessionId: string,
  locks: readonly string[] | undefined,
): void {
  if (!locks?.length) return
  const table = tableFor(agents)
  let existing = table.get(sessionId)
  if (!existing) {
    existing = new Set()
    table.set(sessionId, existing)
  }
  for (const lock of locks) existing.add(lock)
}

export function releaseResourceLocks(agents: MachineOperations["agents"], sessionId: string): void {
  claimsByAgents.get(agents as object)?.delete(sessionId)
}

export function sessionResourceLocks(agents: MachineOperations["agents"], sessionId: string): string[] {
  const locks = claimsByAgents.get(agents as object)?.get(sessionId)
  return locks ? [...locks].sort() : []
}
