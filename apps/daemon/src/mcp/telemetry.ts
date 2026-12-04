import type { AgentSessionRecord, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import type { CatalogSnapshot } from "@deskfleet/native"
import type { SystemStatus } from "@deskfleet/protocol/system"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import type { MachineOperations } from "../machine/operations.ts"
import { activeResourceLocks, sessionResourceLocks, type ActiveResourceLock } from "./resource-locks.ts"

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
  system?: SystemStatus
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

function hasLiveSnapshotShape(snapshot: unknown): snapshot is AgentSnapshot {
  if (!snapshot || typeof snapshot !== "object") return false
  const record = snapshot as Record<string, unknown>
  return Array.isArray(record.turns)
    || Array.isArray(record.inputs)
    || Array.isArray(record.permissions)
    || Array.isArray(record.elicitations)
    || Array.isArray(record.runs)
}

export function summarizeSessionSnapshot(
  snapshot: AgentSnapshot,
  worktreePaths?: string[],
): SessionRuntimeSummary {
  const turns = Array.isArray(snapshot.turns) ? snapshot.turns : []
  const inputs = Array.isArray(snapshot.inputs) ? snapshot.inputs : []
  const permissions = Array.isArray(snapshot.permissions) ? snapshot.permissions : []
  const elicitations = Array.isArray(snapshot.elicitations) ? snapshot.elicitations : []
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs : []
  const latestRun = runs.at(-1)
  const activeTurn = turns.findLast(isActiveTurn)
  const pendingInputCount = inputs.filter(input => input.state === "pending" || input.state === "dispatching").length
  const pendingPermissionCount = permissions.filter(item => item.state === "pending").length
  const pendingElicitationCount = elicitations.filter(item => item.state === "pending").length
  const runState = snapshot.session?.archiveState === "archived"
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

function worktreePathMap(catalog: CatalogSnapshot | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (!catalog) return map
  for (const workspace of catalog.workspaces ?? []) {
    for (const tree of workspace.worktrees ?? []) {
      if (tree.sessionId) map.set(tree.sessionId, tree.directories.map(d => d.path))
    }
  }
  for (const tree of catalog.sessions ?? []) {
    if (tree.sessionId) map.set(tree.sessionId, tree.directories.map(d => d.path))
  }
  return map
}

export async function enrichSessionRecords(
  operations: MachineOperations,
  sessions: AgentSessionRecord[],
  options: { includeWorktreePaths?: boolean } = {},
): Promise<EnrichedSessionRecord[]> {
  const read = operations.agents?.journal?.read
  if (typeof read !== "function") return sessions
  const paths = options.includeWorktreePaths
    ? worktreePathMap(await operations.catalog?.native?.snapshot?.().catch(() => undefined))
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
    try {
      const snapshot = await read.call(operations.agents.journal, session.id)
      if (!hasLiveSnapshotShape(snapshot)) return session
      const locks = sessionResourceLocks(operations.agents, session.id)
      return {
        ...session,
        runtime: {
          ...summarizeSessionSnapshot(snapshot, paths?.get(session.id)),
          ...(locks.length ? { resourceLocks: locks } : {}),
        },
      }
    } catch {
      return session
    }
  }))
}

export function hasMachineTelemetryCapability(operations: MachineOperations): boolean {
  return typeof operations.systemStatus === "function"
    || typeof operations.terminals?.list === "function"
    || typeof operations.agents?.journal?.read === "function"
}

export async function collectMachineRuntimeStatus(
  operations: MachineOperations,
  options: { includeTerminals?: boolean } = {},
): Promise<MachineRuntimeStatus | undefined> {
  if (!hasMachineTelemetryCapability(operations)) return undefined
  const [system, sessions, terminals] = await Promise.all([
    typeof operations.systemStatus === "function"
      ? operations.systemStatus().catch(() => undefined)
      : Promise.resolve(undefined),
    typeof operations.agents?.journal?.list === "function"
      ? operations.agents.journal.list().catch(() => [] as AgentSessionRecord[])
      : Promise.resolve([] as AgentSessionRecord[]),
    typeof operations.terminals?.list === "function"
      ? Promise.resolve().then(() => operations.terminals.list()).catch(() => [] as TerminalSummary[])
      : Promise.resolve([] as TerminalSummary[]),
  ])
  const activeSessions = sessions.filter(session => session.archiveState !== "archived" && session.lifecycle !== "deleting")
  const enriched = await enrichSessionRecords(operations, activeSessions)
  const hasRealRuntime = typeof operations.systemStatus === "function"
    || typeof operations.terminals?.list === "function"
    || enriched.some(session => session.runtime !== undefined)
  if (!hasRealRuntime) return undefined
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
  const locks = operations.agents ? await activeResourceLocks(operations.agents) : []
  return {
    ...(system ? { system } : {}),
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
