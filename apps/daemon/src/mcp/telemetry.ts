import type { AgentSessionRecord, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import type { CatalogSnapshot } from "@deskfleet/native"
import type { SystemStatus } from "@deskfleet/protocol/system"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import type { MachineOperations } from "../machine/operations.ts"
import { activeResourceLocks, isMissingSessionError, sessionResourceLocks, type ActiveResourceLock } from "./resource-locks.ts"

export interface SessionRuntimeSummary {
  runState: string
  busy: boolean
  activeTurnId?: string
  pendingInputCount: number
  pendingPermissionCount: number
  pendingElicitationCount: number
  worktreePaths?: string[]
  resourceLocks?: string[]
}

export type EnrichedSessionRecord = AgentSessionRecord & {
  runtime?: SessionRuntimeSummary
}

export interface MachineRuntimeStatus {
  system: SystemStatus
  activeSessionCount: number
  busySessionCount: number
  activeTurnCount: number
  pendingInputCount: number
  pendingPermissionCount: number
  pendingElicitationCount: number
  activeDirectoryWorkspaces: string[]
  activeResourceLocks?: ActiveResourceLock[]
  activeTerminalCount: number
  terminals?: TerminalSummary[]
}

const isActiveTurn = (turn: AgentTurn) =>
  turn.state === "starting" || turn.state === "running" || turn.state === "cancelling"

export function summarizeSessionSnapshot(
  snapshot: AgentSnapshot,
  worktreePaths?: string[],
): SessionRuntimeSummary {
  const latestRun = snapshot.runs.at(-1)
  const activeTurn = snapshot.turns.findLast(isActiveTurn)
  const pendingInputCount = snapshot.inputs.filter(input => input.state === "pending" || input.state === "dispatching").length
  const pendingPermissionCount = snapshot.permissions.filter(item => item.state === "pending").length
  const pendingElicitationCount = snapshot.elicitations.filter(item => item.state === "pending").length
  const runState = snapshot.session.archiveState === "archived"
    ? "archived"
    : latestRun?.state ?? (activeTurn ? "running" : "idle")
  // An ACP provider run stays "running" while warm and idle between turns, so
  // busyness tracks active turns, pending/dispatching inputs, or pending prompts.
  const busy = Boolean(activeTurn)
    || pendingInputCount > 0
    || pendingPermissionCount > 0
    || pendingElicitationCount > 0
  return {
    runState,
    busy,
    ...(activeTurn ? { activeTurnId: activeTurn.id } : {}),
    pendingInputCount,
    pendingPermissionCount,
    pendingElicitationCount,
    ...(worktreePaths?.length ? { worktreePaths } : {}),
  }
}

function worktreePathMap(catalog: CatalogSnapshot): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const workspace of catalog.workspaces) {
    for (const tree of workspace.worktrees) {
      if (tree.sessionId) map.set(tree.sessionId, tree.directories.map(d => d.path))
    }
  }
  for (const tree of catalog.sessions) {
    if (tree.sessionId) map.set(tree.sessionId, tree.directories.map(d => d.path))
  }
  return map
}

export async function enrichSessionRecords(
  operations: MachineOperations,
  sessions: AgentSessionRecord[],
  options: { includeWorktreePaths?: boolean } = {},
): Promise<EnrichedSessionRecord[]> {
  const paths = options.includeWorktreePaths
    ? worktreePathMap(await operations.catalog.native.snapshot())
    : undefined
  return Promise.all(sessions.map(async session => {
    if (session.archiveState === "archived") {
      return {
        ...session,
        runtime: {
          runState: "archived",
          busy: false,
          pendingInputCount: 0,
          pendingPermissionCount: 0,
          pendingElicitationCount: 0,
          ...(paths?.get(session.id)?.length ? { worktreePaths: paths.get(session.id) } : {}),
        },
      }
    }
    let snapshot: AgentSnapshot
    try {
      snapshot = await operations.agents.journal.read(session.id)
    } catch (error) {
      if (isMissingSessionError(error)) return session
      throw error
    }
    const locks = sessionResourceLocks(operations.agents, session.id)
    return {
      ...session,
      runtime: {
        ...summarizeSessionSnapshot(snapshot, paths?.get(session.id)),
        ...(locks.length ? { resourceLocks: locks } : {}),
      },
    }
  }))
}

export async function collectMachineRuntimeStatus(
  operations: MachineOperations,
  options: { includeTerminals?: boolean } = {},
): Promise<MachineRuntimeStatus> {
  const [system, sessions, terminals] = await Promise.all([
    operations.systemStatus(),
    operations.agents.journal.list(),
    Promise.resolve(operations.terminals.list()),
  ])
  const activeSessions = sessions.filter(session => session.archiveState !== "archived" && session.lifecycle !== "deleting")
  const enriched = await enrichSessionRecords(operations, activeSessions)
  let busySessionCount = 0
  let activeTurnCount = 0
  let pendingInputCount = 0
  let pendingPermissionCount = 0
  let pendingElicitationCount = 0
  const activeDirectoryWorkspaces = new Set<string>()
  for (const session of enriched) {
    const rt = session.runtime
    if (!rt) continue
    if (rt.busy) busySessionCount++
    if (rt.activeTurnId) activeTurnCount++
    pendingInputCount += rt.pendingInputCount
    pendingPermissionCount += rt.pendingPermissionCount
    pendingElicitationCount += rt.pendingElicitationCount
    if (rt.busy && session.context === "directory" && session.workspaceId) {
      activeDirectoryWorkspaces.add(session.workspaceId)
    }
  }
  const activeTerminalCount = terminals.filter(t => t.status === "running").length
  const locks = await activeResourceLocks(operations.agents)
  return {
    system,
    activeSessionCount: activeSessions.length,
    busySessionCount,
    activeTurnCount,
    pendingInputCount,
    pendingPermissionCount,
    pendingElicitationCount,
    activeDirectoryWorkspaces: [...activeDirectoryWorkspaces].sort(),
    ...(locks.length ? { activeResourceLocks: locks } : {}),
    activeTerminalCount,
    ...(options.includeTerminals ? { terminals } : {}),
  }
}
