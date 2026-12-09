import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"
import { computeSaWorkspaceSummary, type SuperMachineSummary, type SuperSessionArchiveState, type SuperWorkspaceId, type SuperWorkspaceSummary } from "@deskfleet/protocol/super-agent"
import { evaluateSessionDefaultsSnapshot } from "../agent/session-defaults.ts"
import { effectiveCoordinatorProfile } from "./profiles.ts"
import { emptyState, publicRoom, roomFor, type SuperUserState } from "./state.ts"
import { roomWithArchives } from "./archive.ts"
import { backfillRoomTicketAccents, roomNeedsTicketAccentBackfill } from "./accent.ts"
import type { SuperAgentRuntime } from "./service-runtime.ts"

// Read projections of the workspace agent: per-workspace unread summaries, the
// machine-wide summary, and the full conversation snapshot returned to clients.

export function workspaceSummary(rt: SuperAgentRuntime, uid: string, workspaceId: SuperWorkspaceId, state: SuperUserState | undefined): SuperWorkspaceSummary {
  const room = roomWithArchives(state?.rooms.find(item => item.workspaceId === workspaceId) ?? roomFor(emptyState(), workspaceId), rt.workerSessions)
  const intents = state?.intents ?? []
  const pub = publicRoom(room, undefined, "", intents, undefined, rt.stopUnconfirmedMs())
  const pendingRequests = rt.workspacePendingRequests(uid, workspaceId, room)
  const activeIntents = intents.filter(intent => intent.roomId === workspaceId && intent.phase !== "withdrawn")
  return computeSaWorkspaceSummary({
    workspaceId,
    messages: pub.messages,
    tickets: pub.tickets,
    pendingRequests,
    lastRead: room.lastRead,
    readErrorKeys: room.readErrorKeys,
    activeIntents,
    extraDelegatedCompletedSeqs: rt.extraDelegatedCompletedSeqs(room),
  })
}

export async function machineSummary(rt: SuperAgentRuntime, uid: string): Promise<SuperMachineSummary> {
  const state = rt.deps.store.get(uid)
  const visibleWorkspaces = await rt.deps.workspaces(uid)
  const allWorkspaces = await rt.deps.workspaces(uid, true)
  const visibleIds = new Set(visibleWorkspaces.map(w => w.id))
  const privateWorkspaceId = allWorkspaces.find(w => !visibleIds.has(w.id))?.id
  const workspaceIds: SuperWorkspaceId[] = [null, ...visibleWorkspaces.map(w => w.id)]
  const sessionArchiveStates: Record<string, SuperSessionArchiveState> = {}
  const mergeArchiveState = (session: Pick<AgentSessionRecord, "id" | "archiveState" | "lastEventSeq" | "lifecycle">) => {
    if (session.lifecycle === "deleting") return
    const existing = sessionArchiveStates[session.id]
    if (!existing) {
      sessionArchiveStates[session.id] = { archiveState: session.archiveState, lastEventSeq: session.lastEventSeq }
      return
    }
    if (BigInt(session.lastEventSeq) >= BigInt(existing.lastEventSeq)) {
      sessionArchiveStates[session.id] = { archiveState: session.archiveState, lastEventSeq: session.lastEventSeq }
    }
  }
  for (const session of await rt.deps.agents.journal.list()) mergeArchiveState(session)
  for (const session of rt.workerSessions.values()) mergeArchiveState(session)
  return {
    workspaces: workspaceIds.map(wid => workspaceSummary(rt, uid, wid, state)),
    ...(privateWorkspaceId ? { privateWorkspaceId } : {}),
    sessionArchiveStates,
    generatedAt: new Date().toISOString(),
  }
}

export async function workspaceSnapshot(rt: SuperAgentRuntime, uid: string, workspaceId: SuperWorkspaceId) {
  let state = rt.deps.store.get(uid)
  const storedRoom = state?.rooms.find(item => item.workspaceId === workspaceId)
  if (storedRoom && roomNeedsTicketAccentBackfill(storedRoom)) {
    await rt.transaction(uid, saved => {
      const target = saved.rooms.find(item => item.workspaceId === workspaceId)
      if (target) backfillRoomTicketAccents(target, rt.workerSessions)
    })
    state = rt.deps.store.get(uid)
  }
  const room = roomWithArchives(state?.rooms.find(item => item.workspaceId === workspaceId) ?? roomFor(emptyState(), workspaceId), rt.workerSessions)
  const providers = rt.deps.providers()
  const coordinator = rt.coordinator(uid, state, providers)
  const effectiveProvider = rt.defaultProvider(uid, room)
  const snapshot = publicRoom(room, coordinator?.id, effectiveProvider, state?.intents ?? [], message => {
    const route = rt.routes.get(JSON.stringify([uid, message.id]))
    return route && route.revision === message.revision ? route.phase : undefined
  }, rt.stopUnconfirmedMs())
  const storedDefaults = rt.storedDefaults(uid)
  if (storedDefaults && (storedDefaults.defaults.executor || storedDefaults.defaults.permissionMode || storedDefaults.defaults.toolApproval || Object.values(storedDefaults.invalidReasons).some(Boolean))) {
    const evaluated = await evaluateSessionDefaultsSnapshot(storedDefaults, {
      providers: () => providers,
      coordinatorOptions: rt.deps.coordinatorOptions,
      agentConfiguration: (params, actor) => rt.deps.agents.handle("_deskfleet/agent/configuration", params, actor) as Promise<AgentConfiguration | null>,
    }, { kind: "user", userId: uid })
    const mergedSelection = { ...(snapshot.workerSelection ?? {}) }
    if (!room.explicitWorkerSelection && evaluated.validation.executor && evaluated.defaults.executor?.provider === effectiveProvider) {
      if (mergedSelection.model === undefined && evaluated.defaults.executor.model !== undefined) {
        mergedSelection.model = evaluated.defaults.executor.model
      }
      if (mergedSelection.reasoningEffort === undefined && evaluated.defaults.executor.reasoningEffort !== undefined
        && (mergedSelection.model === undefined || mergedSelection.model === evaluated.defaults.executor.model)) {
        mergedSelection.reasoningEffort = evaluated.defaults.executor.reasoningEffort
      }
    }
    if (!room.explicitWorkerMode && evaluated.validation.permissionMode && evaluated.defaults.permissionMode?.provider === effectiveProvider) {
      if (mergedSelection.mode === undefined) mergedSelection.mode = evaluated.defaults.permissionMode.mode
    }
    snapshot.workerSelection = mergedSelection
    if (room.workerAutoApprove === undefined) {
      snapshot.workerAutoApprove = evaluated.defaults.toolApproval === "auto"
        && evaluated.validation.toolApproval
        && (!evaluated.defaults.permissionMode || evaluated.defaults.permissionMode.provider === effectiveProvider)
    }
  }
  snapshot.pendingRequests = rt.workspacePendingRequests(uid, workspaceId, room)
  const sessionArchiveStates: Record<string, SuperSessionArchiveState> = {}
  for (const ticket of room.tickets) {
    if (!ticket.sessionId) continue
    const worker = rt.workerSessions.get(ticket.sessionId)
    if (!worker || worker.lifecycle === "deleting") continue
    sessionArchiveStates[ticket.sessionId] = {
      archiveState: worker.archiveState,
      lastEventSeq: worker.lastEventSeq,
    }
  }
  if (Object.keys(sessionArchiveStates).length) snapshot.sessionArchiveStates = sessionArchiveStates
  const delegatedCompletedSeqs = computeSaWorkspaceSummary({
    workspaceId,
    messages: snapshot.messages,
    tickets: snapshot.tickets,
    extraDelegatedCompletedSeqs: rt.extraDelegatedCompletedSeqs(room),
  }).delegatedCompletedSeqs
  if (Object.keys(delegatedCompletedSeqs).length) snapshot.delegatedCompletedSeqs = delegatedCompletedSeqs
  if (rt.deps.followUp) {
    snapshot.followUp = rt.deps.followUp.authSummary(uid, workspaceId)
    if (workspaceId !== null) {
      const runsPage = await rt.deps.followUp.listRuns({ userId: uid, workspaceId, limit: 50 })
      snapshot.followUpRuns = runsPage.runs
      if (runsPage.nextCursor) snapshot.followUpRunsCursor = runsPage.nextCursor
    }
  }
  if (coordinator) {
    snapshot.coordinatorOverrides = rt.coordinatorOverrides(uid, state, coordinator.id, providers)
    snapshot.coordinatorOptions = await rt.deps.coordinatorOptions(coordinator.id, snapshot.coordinatorOverrides.model)
    snapshot.coordinatorSelection = effectiveCoordinatorProfile(coordinator.template ?? coordinator.id, snapshot.coordinatorOverrides, snapshot.coordinatorOptions)
    const measurement = room.coordinatorMeasurement
    if (measurement && measurement.coordinator === coordinator.id && measurement.selection.model === snapshot.coordinatorSelection.model
      && measurement.selection.reasoningEffort === snapshot.coordinatorSelection.reasoningEffort) snapshot.coordinatorUsage = measurement.usage
  }
  if (rt.feedbackEnabled) {
    snapshot.supportsReplyFeedback = true
    snapshot.feedback = rt.feedback.snapshot(uid, room)
  }
  snapshot.supportsProactiveFollowUp = !!rt.deps.followUp
  snapshot.supportsScheduleCommands = !!rt.deps.schedules
  snapshot.supportsAttachmentPreviews = !!rt.deps.attachments
  snapshot.supportsAttachments = !!rt.deps.attachments
  snapshot.workerProviders = providers.map(({ id, name }) => ({ id, name }))
  // Older clients consume these fields separately. Registration grants both roles.
  snapshot.coordinatorProviders = snapshot.workerProviders
  return snapshot
}
