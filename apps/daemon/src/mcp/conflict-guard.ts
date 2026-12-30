import type { MachineOperations } from "../machine/operations.ts"
import { findResourceLockConflicts, isMissingSessionError } from "./resource-locks.ts"
import { summarizeSessionSnapshot } from "./telemetry.ts"

type Agents = MachineOperations["agents"]
type Destination = { sessionId: string } | { createId: string; directoryWorkspace?: string }
interface Options {
  resourceLocks?: string[]
  allowConcurrentDirectory?: boolean
  forceResourceLock?: boolean
}
interface Claim {
  sessionId?: string
  directoryWorkspace?: string
  locks: string[]
}

interface Admission {
  done: Promise<void>
  claim?: Claim
}

// A create has no Session ID until provisioning starts. Keep its reservation
// under the submission operation ID in the target registration meanwhile.
const admissions = new WeakMap<Agents, Map<string, Admission>>()

/** Publish what the request already knows. No journal I/O. */
function provisionalClaim(target: Destination, locks: string[]): Claim {
  if ("createId" in target) {
    return { directoryWorkspace: target.directoryWorkspace, locks }
  }
  return { sessionId: target.sessionId, locks }
}

async function enrichClaim(agents: Agents, target: Destination, claim: Claim): Promise<Claim> {
  if ("createId" in target) {
    if (claim.sessionId) return claim
    const created = await agents.journal.command(target.createId)
    return created?.sessionId ? { ...claim, sessionId: created.sessionId } : claim
  }
  if (claim.directoryWorkspace !== undefined) return claim
  try {
    const session = await agents.journal.session(target.sessionId)
    const directoryWorkspace = session.context === "directory" && !session.superAgent ? session.workspaceId : undefined
    return { ...claim, directoryWorkspace }
  } catch (error) {
    if (!isMissingSessionError(error)) throw error
    // The command handler owns validation of missing/deleted Sessions.
    return claim
  }
}

function directoryConflict(workspaceId: string, holder: string): Error {
  return new Error(
    `Directory Workspace ${workspaceId} already has active directory Session(s): ${holder}. `
    + 'Use context="worktree" for isolated Git work, choose another machine, or pass allowConcurrentDirectory=true to override.',
  )
}

function resourceConflict(detail: string): Error {
  return new Error(
    `Resource lock conflict on this machine: ${detail}. Choose another idle machine, wait for the holding Session to finish, or pass forceResourceLock=true to override.`,
  )
}

function checkPending(
  pending: Map<string, Admission>,
  submitId: string,
  target: Claim,
  options: Options,
): void {
  for (const [id, { claim }] of pending) {
    if (id === submitId || !claim || (target.sessionId && target.sessionId === claim.sessionId)) continue
    if (!options.allowConcurrentDirectory && target.directoryWorkspace && target.directoryWorkspace === claim.directoryWorkspace) {
      throw directoryConflict(target.directoryWorkspace, claim.sessionId ?? "dispatch in progress")
    }
    if (!options.forceResourceLock) {
      const lock = target.locks.find(value => claim.locks.includes(value))
      if (lock) throw resourceConflict(`${lock} (dispatch in progress)`)
    }
  }
}

/** Busy directory Sessions that would collide with a new directory Session in this Workspace. */
export async function findBusyDirectoryConflicts(
  agents: Pick<Agents, "journal">,
  workspaceId: string,
  excludeSessionId?: string,
): Promise<string[]> {
  const conflicts: string[] = []
  for (const session of await agents.journal.list()) {
    if (session.workspaceId !== workspaceId || session.context !== "directory" || session.superAgent
      || session.archiveState === "archived" || session.lifecycle === "deleting" || session.id === excludeSessionId) continue
    try {
      if (summarizeSessionSnapshot(await agents.journal.read(session.id)).busy) conflicts.push(session.id)
    } catch (error) {
      if (!isMissingSessionError(error)) throw error
    }
  }
  return conflicts
}

export function directoryConflictError(workspaceId: string, holder: string): Error {
  return directoryConflict(workspaceId, holder)
}

export function isDirectoryConflictError(error: unknown): boolean {
  return error instanceof Error && /already has active directory Session\(s\)/u.test(error.message)
}

export function resourceLockConflictError(detail: string): Error {
  return resourceConflict(detail)
}

async function checkActive(agents: Agents, claim: Claim, options: Options): Promise<void> {
  const { directoryWorkspace, sessionId, locks } = claim
  if (directoryWorkspace && !options.allowConcurrentDirectory) {
    const conflicts = await findBusyDirectoryConflicts(agents, directoryWorkspace, sessionId)
    if (conflicts.length) throw directoryConflict(directoryWorkspace, conflicts.join(", "))
  }
  if (locks.length && !options.forceResourceLock) {
    const conflicts = await findResourceLockConflicts(agents, locks, sessionId)
    if (conflicts.length) throw resourceConflict(conflicts.map(c => `${c.lock} (held by Session ${c.sessionId})`).join(", "))
  }
}

/** Reserve before reading active owners. Release only once submission has
 * published its journal entry and committed locks, or a failure rolls back. */
export async function withDispatchReservation<T>(
  agents: Agents, submitId: string, target: Destination, options: Options,
  deliver: (replay: boolean) => Promise<T>,
): Promise<T> {
  let pending = admissions.get(agents)
  if (!pending) {
    pending = new Map()
    admissions.set(agents, pending)
  }
  // Serialize only duplicate request IDs. Re-check after each waiter so two
  // duplicates cannot both observe a free slot.
  while (pending.has(submitId)) await pending.get(submitId)!.done
  let finish!: () => void
  // Claim the submitId slot before any await so concurrent duplicates cannot
  // both pass the wait. Leave claim unset until after the receipt check so a
  // replay does not advertise locks, and a peer holding them cannot block it.
  const entry: Admission = { done: new Promise<void>(resolve => { finish = resolve }) }
  pending.set(submitId, entry)
  try {
    if (await agents.journal.command(submitId)) return await deliver(true)
    const locks = options.resourceLocks ?? []
    // Publish directory (create) and locks before any further await so peers
    // cannot slip through enrichment / busy scans.
    entry.claim = provisionalClaim(target, locks)
    checkPending(pending, submitId, entry.claim, options)
    const claim = await enrichClaim(agents, target, entry.claim)
    // No await between testing all dimensions and publishing the enriched claim.
    checkPending(pending, submitId, claim, options)
    entry.claim = claim
    await checkActive(agents, claim, options)
    return await deliver(false)
  } finally {
    pending.delete(submitId)
    finish()
  }
}
