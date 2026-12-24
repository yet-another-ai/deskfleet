import type { AgentSessionSummary as CentralAgentSessionSummary } from "@deskfleet/client/central"
import type { SaVisibleMarkerRef, SuperSessionArchiveState, SuperWorkspaceActivity, SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import type { AgentSessionSummary } from "../stores/fleet-types.ts"
import { mergeSessionUnreadKind, sessionUnreadKind, type SessionActivity, type SessionUnreadKind } from "./agent-conversation.ts"
import type { SidebarSessionFilter } from "../composables/useSidebarFilter.ts"

export type SessionIndicatorState = SessionActivity | "archiving"

const INDICATOR_RANK: Record<SessionIndicatorState, number> = {
  archiving: 4,
  permission: 3,
  question: 2,
  working: 1,
}

export function mergeSidebarIndicator(
  left: SessionIndicatorState | SuperWorkspaceActivity | false | undefined,
  right: SessionIndicatorState | SuperWorkspaceActivity | false | undefined,
): SessionIndicatorState | false {
  const a = left || false
  const b = right || false
  if (!a) return b
  if (!b) return a
  return INDICATOR_RANK[b] > INDICATOR_RANK[a] ? b : a
}

export interface WorkspaceSaViewState {
  workspaceId: SuperWorkspaceId
  latestVisible?: SaVisibleMarkerRef
  lastRead?: SaVisibleMarkerRef
  unread: boolean
  working: SuperWorkspaceActivity
  saActive: boolean
  activeDelegatedSessionIds: string[]
  delegatedCompletedSeqs: Record<string, string>
  workerSessionIds?: string[]
}

export interface UnopenedSessionSummary {
  id: string
  workspaceId?: string
  archiveState: string
  lastEventSeq?: string
  lastCompletedSeq?: string
  lastReadSeq?: string
  markedUnreadSeq?: string
  working: SessionIndicatorState | false
}

export interface MachineSaSummaryRecord {
  status: "unknown" | "ready" | "error"
  workspaces: Record<string, WorkspaceSaViewState>
  privateWorkspaceId?: string
  unopenedSessions?: UnopenedSessionSummary[]
  sessionArchiveStates?: Record<string, SuperSessionArchiveState>
  loadedAt?: number
  /** False when only non-SA unopened session metadata has been fetched (classic mode). */
  saLoaded?: boolean
}

export function workspaceSummaryKey(workspaceId: SuperWorkspaceId): string {
  return workspaceId ?? ""
}

export function isDelegatedWorkerResultRepresented(
  session: Pick<AgentSessionSummary, "id" | "lastCompletedSeq">,
  delegatedCompletedSeqs: Readonly<Record<string, string>> | undefined,
): boolean {
  const delivered = delegatedCompletedSeqs?.[session.id]
  const completed = session.lastCompletedSeq
  if (!delivered || !completed) return false
  return BigInt(delivered) >= BigInt(completed)
}

export function resolveSessionIndicator(
  session: { id: string; archiveState?: string },
  isWorking: (id: string) => SessionActivity | false,
): SessionIndicatorState | false {
  if (session.archiveState === "archiving") return "archiving"
  if (session.archiveState === "archived") return false
  return isWorking(session.id)
}

export function summarizeUnopenedCentralSession(item: CentralAgentSessionSummary): UnopenedSessionSummary {
  const session = item.session
  let working: SessionIndicatorState | false = false
  if (session.archiveState === "archiving") {
    working = "archiving"
  } else if (session.archiveState !== "archived") {
    if (item.permissions.some(permission => permission.state === "pending")) {
      working = "permission"
    } else if (item.elicitations.some(elicitation => elicitation.state === "pending")) {
      working = "question"
    } else if (item.turns.some(turn => turn.state === "starting" || turn.state === "running" || turn.state === "cancelling")) {
      working = "working"
    }
  }
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    archiveState: session.archiveState,
    lastEventSeq: session.lastEventSeq,
    lastCompletedSeq: session.lastCompletedSeq,
    lastReadSeq: session.lastReadSeq,
    markedUnreadSeq: session.markedUnreadSeq,
    working,
  }
}

function reconcileUnopenedCentralSession(
  session: UnopenedSessionSummary,
  authoritative?: SuperSessionArchiveState,
): UnopenedSessionSummary {
  if (!authoritative) return session
  if (session.lastEventSeq) {
    try {
      if (BigInt(authoritative.lastEventSeq) < BigInt(session.lastEventSeq)) return session
    } catch {
      return session
    }
  }
  const archiveState = authoritative.archiveState
  const working: SessionIndicatorState | false = archiveState === "archiving"
    ? "archiving"
    : archiveState === "archived"
      ? false
      : session.working === "archiving"
        ? false
        : session.working
  return { ...session, archiveState, lastEventSeq: authoritative.lastEventSeq, working }
}

export interface WorkspaceSidebarRowSummary {
  workspaceId: SuperWorkspaceId
  /** Working/attention indicator merged across SA and unpinned child Workers (paused when offline). */
  working: SessionIndicatorState | false
  /** SA-only working/attention indicator (paused when offline). */
  saWorking: SessionIndicatorState | false
  /** True iff the SA conversation itself has unread visible content. */
  saUnread: boolean
  /** Highest-priority unread indicator across SA and unpinned child sessions (for collapsed folder headers). */
  unread: SessionUnreadKind | false
  unreadCount: number
  workingCount: number
  matchedWorkers: AgentSessionSummary[]
  matchedSa: boolean
  /** True when this workspace row should be shown under the active filter. */
  visible: boolean
}

export interface MachineSidebarSummaryResult {
  unknown: boolean
  counts: { unread: number; working: number; unknown?: boolean }
  machineWorking: SessionIndicatorState | false
  machineUnread: SessionUnreadKind | false
  defaultWorkspace: WorkspaceSidebarRowSummary
  workspaces: Map<string, WorkspaceSidebarRowSummary>
  unassigned: {
    matched: AgentSessionSummary[]
    unread: SessionUnreadKind | false
    unreadCount: number
    workingCount: number
    working: SessionIndicatorState | false
  }
  workerUnreadById: Map<string, SessionUnreadKind | false>
  workerWorkingById: Map<string, SessionIndicatorState | false>
}

export interface ComputeMachineSidebarSummaryInput {
  online: boolean
  unopened: boolean
  filter: SidebarSessionFilter
  hiddenWorkspaceIds: ReadonlySet<string>
  defaultSessions: readonly AgentSessionSummary[]
  workspaces: readonly { id: string; allSessions: readonly AgentSessionSummary[] }[]
  unassignedSessions: readonly AgentSessionSummary[]
  sessionIndicator: (session: { id: string; archiveState?: string }) => SessionIndicatorState | false
  isPinned?: (sessionId: string) => boolean
  saSummary?: MachineSaSummaryRecord
}

function summarizeWorkspaceGroup(params: {
  workspaceId: SuperWorkspaceId
  sessions: readonly AgentSessionSummary[]
  wsSa: WorkspaceSaViewState | undefined
  online: boolean
  filter: SidebarSessionFilter
  sessionIndicator: (session: { id: string; archiveState?: string }) => SessionIndicatorState | false
  isPinned?: (sessionId: string) => boolean
  workerUnreadById: Map<string, SessionUnreadKind | false>
  workerWorkingById: Map<string, SessionIndicatorState | false>
}): WorkspaceSidebarRowSummary {
  const { workspaceId, sessions, wsSa, online, filter, sessionIndicator, isPinned, workerUnreadById, workerWorkingById } = params
  const saUnread = wsSa?.unread === true
  const saWorking: SessionIndicatorState | false = online ? (wsSa?.working || false) : false
  const delegatedSet = new Set(wsSa?.activeDelegatedSessionIds ?? [])

  let childWorkingIndicator: SessionIndicatorState | false = false
  let workingWorkerCount = 0
  let unreadWorkerCount = 0
  let unpinnedUnread: SessionUnreadKind | false = false
  let hasWorkingDelegatedChild = false
  const matchedWorkers: AgentSessionSummary[] = []

  for (const session of sessions) {
    const rawIndicator = online ? sessionIndicator(session) : false
    workerWorkingById.set(session.id, rawIndicator)
    const rawUnread = !rawIndicator ? sessionUnreadKind(session) : false
    const represented = rawUnread === "completed" && isDelegatedWorkerResultRepresented(session, wsSa?.delegatedCompletedSeqs)
    const unreadKind: SessionUnreadKind | false = represented ? false : rawUnread
    workerUnreadById.set(session.id, unreadKind)
    const pinned = isPinned?.(session.id) === true

    if (rawIndicator) {
      workingWorkerCount++
      if (!pinned) childWorkingIndicator = mergeSidebarIndicator(childWorkingIndicator, rawIndicator)
      if (delegatedSet.has(session.id)) hasWorkingDelegatedChild = true
    } else if (unreadKind) {
      unreadWorkerCount++
      if (!pinned) unpinnedUnread = mergeSessionUnreadKind(unpinnedUnread, unreadKind)
    }

    if (filter === "all" || (filter === "working" ? Boolean(rawIndicator) : Boolean(unreadKind))) {
      matchedWorkers.push(session)
    }
  }

  // Count SA working once if SA itself is executing (routing / direct answer / unbound pending request)
  // without double-counting an already-counted delegated Worker session.
  const saContributesWorking = Boolean(saWorking) && (!hasWorkingDelegatedChild || (wsSa?.saActive === true && delegatedSet.size === 0))
  const workingCount = online ? workingWorkerCount + (saContributesWorking ? 1 : 0) : 0
  const unreadCount = (saUnread ? 1 : 0) + unreadWorkerCount
  const working = online ? mergeSidebarIndicator(saWorking, childWorkingIndicator) : false
  const unread = mergeSessionUnreadKind(saUnread ? "completed" : false, unpinnedUnread)

  const matchedSa = filter === "unread"
    ? saUnread
    : filter === "working"
      ? Boolean(saWorking) && saContributesWorking
      : true
  const visible = filter === "all" || matchedSa || matchedWorkers.length > 0

  return {
    workspaceId,
    working,
    saWorking,
    saUnread,
    unread,
    unreadCount,
    workingCount,
    matchedWorkers,
    matchedSa,
    visible,
  }
}

/**
 * Unified sidebar summary shared across classic and Owner Agent modes for
 * workspace/chat folders, default workspace, collapsed machine headers, and top filter counts.
 */
export function computeMachineSidebarSummary(input: ComputeMachineSidebarSummaryInput): MachineSidebarSummaryResult {
  const workerUnreadById = new Map<string, SessionUnreadKind | false>()
  const workerWorkingById = new Map<string, SessionIndicatorState | false>()
  const workspacesMap = new Map<string, WorkspaceSidebarRowSummary>()
  const saWorkspaces = input.saSummary?.workspaces ?? {}

  if (input.unopened) {
    const ready = input.saSummary?.status === "ready"
    const allWsEntries = Object.values(saWorkspaces).filter(ws =>
      ws.workspaceId === null || !input.hiddenWorkspaceIds.has(ws.workspaceId),
    )
    const delegatedByWorkspace = new Map<string, Record<string, string>>()
    const activeDelegatedAll = new Set<string>()
    let totalUnread = 0
    let totalWorking = 0
    let machineWorking: SessionIndicatorState | false = false
    let machineUnread: SessionUnreadKind | false = false

    for (const ws of allWsEntries) {
      delegatedByWorkspace.set(workspaceSummaryKey(ws.workspaceId), ws.delegatedCompletedSeqs)
      for (const sid of ws.activeDelegatedSessionIds) activeDelegatedAll.add(sid)
      if (ws.unread) {
        totalUnread++
        machineUnread = mergeSessionUnreadKind(machineUnread, "completed")
      }
      if (input.online && ws.working) {
        machineWorking = mergeSidebarIndicator(machineWorking, ws.working)
      }
    }

    const archiveStates = input.saSummary?.sessionArchiveStates
    const activeSessions = (input.saSummary?.unopenedSessions ?? [])
      .map(session => reconcileUnopenedCentralSession(session, archiveStates?.[session.id]))
      .filter(s => s.archiveState === "active" || s.archiveState === "archiving")
    const workingDelegatedSessions = new Set<string>()
    for (const session of activeSessions) {
      const wsId = session.workspaceId === input.saSummary?.privateWorkspaceId ? null : (session.workspaceId ?? undefined)
      if (wsId && input.hiddenWorkspaceIds.has(wsId)) continue
      const indicator: SessionIndicatorState | false = input.online ? session.working : false
      workerWorkingById.set(session.id, indicator)
      const wsDelegated = wsId !== undefined ? delegatedByWorkspace.get(workspaceSummaryKey(wsId)) : undefined
      const rawUnread = !indicator ? sessionUnreadKind(session) : false
      const represented = rawUnread === "completed" && isDelegatedWorkerResultRepresented(session, wsDelegated)
      const unreadKind: SessionUnreadKind | false = represented ? false : rawUnread
      workerUnreadById.set(session.id, unreadKind)
      const pinned = input.isPinned?.(session.id) === true
      if (indicator) {
        totalWorking++
        if (!pinned) machineWorking = mergeSidebarIndicator(machineWorking, indicator)
        if (activeDelegatedAll.has(session.id)) workingDelegatedSessions.add(session.id)
      } else if (unreadKind) {
        totalUnread++
        if (!pinned) machineUnread = mergeSessionUnreadKind(machineUnread, unreadKind)
      }
    }

    if (input.online) {
      for (const ws of allWsEntries) {
        if (!ws.working) continue
        const coveredByChild = ws.activeDelegatedSessionIds.some(sid => workingDelegatedSessions.has(sid))
        if (!coveredByChild || (ws.saActive && ws.activeDelegatedSessionIds.length === 0)) {
          totalWorking++
        }
      }
    }

    const unknown = !ready
    const defaultSaUnread = saWorkspaces[""]?.unread === true
    const emptyDefault: WorkspaceSidebarRowSummary = {
      workspaceId: null,
      working: input.online ? (saWorkspaces[""]?.working || false) : false,
      saWorking: input.online ? (saWorkspaces[""]?.working || false) : false,
      saUnread: defaultSaUnread,
      unread: defaultSaUnread ? "completed" : false,
      unreadCount: defaultSaUnread ? 1 : 0,
      workingCount: input.online && saWorkspaces[""]?.working ? 1 : 0,
      matchedWorkers: [],
      matchedSa: false,
      visible: input.filter === "all",
    }

    return {
      unknown,
      counts: { unread: totalUnread, working: input.online ? totalWorking : 0, ...(unknown ? { unknown: true } : {}) },
      machineWorking: input.online ? machineWorking : false,
      machineUnread,
      defaultWorkspace: emptyDefault,
      workspaces: workspacesMap,
      unassigned: { matched: [], unread: false, unreadCount: 0, workingCount: 0, working: false },
      workerUnreadById,
      workerWorkingById,
    }
  }

  const defaultWorkspace = summarizeWorkspaceGroup({
    workspaceId: null,
    sessions: input.defaultSessions,
    wsSa: saWorkspaces[""],
    online: input.online,
    filter: input.filter,
    sessionIndicator: input.sessionIndicator,
    isPinned: input.isPinned,
    workerUnreadById,
    workerWorkingById,
  })

  let totalUnread = defaultWorkspace.unreadCount
  let totalWorking = defaultWorkspace.workingCount
  let machineWorking: SessionIndicatorState | false = defaultWorkspace.working
  let machineUnread: SessionUnreadKind | false = defaultWorkspace.unread

  for (const workspace of input.workspaces) {
    const summary = summarizeWorkspaceGroup({
      workspaceId: workspace.id,
      sessions: workspace.allSessions,
      wsSa: saWorkspaces[workspace.id],
      online: input.online,
      filter: input.filter,
      sessionIndicator: input.sessionIndicator,
      isPinned: input.isPinned,
      workerUnreadById,
      workerWorkingById,
    })
    workspacesMap.set(workspace.id, summary)
    totalUnread += summary.unreadCount
    totalWorking += summary.workingCount
    machineWorking = mergeSidebarIndicator(machineWorking, summary.working)
    machineUnread = mergeSessionUnreadKind(machineUnread, summary.unread)
  }

  let unassignedUnread = 0
  let unassignedUnpinnedUnread: SessionUnreadKind | false = false
  let unassignedWorkingCount = 0
  let unassignedWorking: SessionIndicatorState | false = false
  const matchedUnassigned: AgentSessionSummary[] = []
  for (const session of input.unassignedSessions) {
    const rawIndicator = input.online ? input.sessionIndicator(session) : false
    workerWorkingById.set(session.id, rawIndicator)
    const unreadKind: SessionUnreadKind | false = !rawIndicator ? sessionUnreadKind(session) : false
    workerUnreadById.set(session.id, unreadKind)
    const pinned = input.isPinned?.(session.id) === true
    if (rawIndicator) {
      unassignedWorkingCount++
      if (!pinned) unassignedWorking = mergeSidebarIndicator(unassignedWorking, rawIndicator)
    } else if (unreadKind) {
      unassignedUnread++
      if (!pinned) unassignedUnpinnedUnread = mergeSessionUnreadKind(unassignedUnpinnedUnread, unreadKind)
    }
    if (input.filter === "all" || (input.filter === "working" ? Boolean(rawIndicator) : Boolean(unreadKind))) {
      matchedUnassigned.push(session)
    }
  }
  totalUnread += unassignedUnread
  totalWorking += unassignedWorkingCount
  machineWorking = mergeSidebarIndicator(machineWorking, unassignedWorking)
  machineUnread = mergeSessionUnreadKind(machineUnread, unassignedUnpinnedUnread)

  return {
    unknown: false,
    counts: { unread: totalUnread, working: input.online ? totalWorking : 0 },
    machineWorking: input.online ? machineWorking : false,
    machineUnread,
    defaultWorkspace,
    workspaces: workspacesMap,
    unassigned: {
      matched: matchedUnassigned,
      unread: unassignedUnpinnedUnread,
      unreadCount: unassignedUnread,
      workingCount: input.online ? unassignedWorkingCount : 0,
      working: input.online ? unassignedWorking : false,
    },
    workerUnreadById,
    workerWorkingById,
  }
}
