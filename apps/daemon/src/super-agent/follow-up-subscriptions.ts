import type { AgentActor } from "@deskfleet/protocol/agent"
import {
  inferDefaultDeliveryPolicy,
  type FollowUpAuthSummary,
  type FollowUpDeliveryPolicy,
  type FollowUpInactiveWindow,
  type FollowUpRunRecord,
  type FollowUpRunsPage,
  type FollowUpSourceKind,
  type FollowUpSourceRecord,
  type FollowUpSourceState,
  type FollowUpSourceUpdateRequest,
  type FollowUpSourcesResponse,
} from "@deskfleet/protocol/super-agent-follow-up"
import type { SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { settleScheduleRunsFinishedWhileDisabled, type FollowUpProcessorContext } from "./follow-up-schedules.ts"
import { clearSessionPendingRequests, refreshSessionPendingRequests } from "./follow-up-sessions.ts"
import { ownedByActor } from "./target.ts"

/** Narrow facade state needed by schedule/session subscription and run-history operations. */
export interface FollowUpSubscriptionContext {
  proc: FollowUpProcessorContext
  isTakeoverActive: (userId: string) => boolean
  isTakeoverEnabled: (userId: string) => boolean
  authSummary: (userId: string, workspaceId?: SuperWorkspaceId) => FollowUpAuthSummary
  triggerScheduleDrain: () => void
}

export interface SubscribeScheduleParams {
  userId: string
  workspaceId: string
  scheduleId: string
  scheduleTitle: string
  targetKind: "worktree" | "directory" | "existing"
  deliveryPolicy: FollowUpDeliveryPolicy
  enabled: boolean
  awaitingAuthorization?: boolean
  optOutOnCreate?: boolean
  preserveOptOut?: boolean
  reconfirmOwnership?: boolean
  scheduleVersion?: number
}

export interface ScheduleSubscriptionView {
  enabled: boolean
  awaitingAuthorization?: boolean
  pausedReason?: FollowUpSourceState["pausedReason"]
  deliveryPolicy: FollowUpDeliveryPolicy
}

type LiveSessionState = { archiveState: string } | undefined

function applyEvidenceAvailability(run: FollowUpRunRecord, live: LiveSessionState): void {
  if (!live) run.evidenceAvailability = "deleted"
  else if (live.archiveState !== "active") run.evidenceAvailability = "archived"
  else if (run.evidenceAvailability !== "restricted" && run.evidenceAvailability !== "partial") run.evidenceAvailability = "available"
}

export function getScheduleSubscription(
  ctx: FollowUpSubscriptionContext,
  userId: string,
  workspaceId: string,
  scheduleId: string,
): ScheduleSubscriptionView | undefined {
  const deps = ctx.proc.deps
  const takeoverActive = ctx.isTakeoverActive(userId)
  const src = deps.followUpStore.getSource(userId, workspaceId, "schedule", scheduleId)
  if (src) {
    const awaitingAuthorization = src.state.pausedReason === "awaiting_authorization"
    return {
      enabled: takeoverActive && src.state.enabled && !src.state.pausedReason,
      ...(awaitingAuthorization ? { awaitingAuthorization: true } : {}),
      ...(src.state.pausedReason ? { pausedReason: src.state.pausedReason } : {}),
      deliveryPolicy: src.state.deliveryPolicy,
    }
  }
  if (!ctx.isTakeoverEnabled(userId)) return undefined
  const inspected = deps.schedules?.inspectTask(scheduleId)
  if (!inspected || inspected.task.workspaceId !== workspaceId || inspected.ownerUserId !== userId) return undefined
  return {
    enabled: takeoverActive,
    ...(!takeoverActive ? { awaitingAuthorization: true, pausedReason: "awaiting_authorization" as const } : {}),
    deliveryPolicy: inferDefaultDeliveryPolicy(inspected.task.title, inspected.task.prompt),
  }
}

export async function subscribeSchedule(ctx: FollowUpSubscriptionContext, params: SubscribeScheduleParams): Promise<FollowUpSourceRecord> {
  const deps = ctx.proc.deps
  const now = ctx.proc.nowIso()
  const previous = deps.followUpStore.getSource(params.userId, params.workspaceId, "schedule", params.scheduleId)
  const wasActive = !!previous && previous.state.enabled && !previous.state.pausedReason
  const stageAwaitingAuth = params.awaitingAuthorization === true
  let closedPausedWindow: FollowUpInactiveWindow | undefined
  const { record } = await deps.followUpStore.updateSource(
    params.userId,
    params.workspaceId,
    "schedule",
    params.scheduleId,
    () => ({
      enabled: stageAwaitingAuth ? false : params.enabled,
      deliveryPolicy: params.deliveryPolicy,
      ownerUserId: params.userId,
      scheduleVersion: params.scheduleVersion ?? 1,
      scheduleTitle: params.scheduleTitle,
      targetKind: params.targetKind,
      ...(stageAwaitingAuth
        ? { pausedReason: "awaiting_authorization" as const, optedOut: false }
        : params.enabled
          ? { firstSubscribedAt: now, subscribedAt: now, optedOut: false }
          : { pausedReason: "user_stopped" as const, pausedAt: now, optedOut: true }),
    }),
    state => {
      // A user opt-out can commit after the takeover scan reads the source.
      if (params.preserveOptOut && state.optedOut) return
      state.deliveryPolicy = params.deliveryPolicy
      state.scheduleTitle = params.scheduleTitle
      state.targetKind = params.targetKind
      if (params.scheduleVersion !== undefined) state.scheduleVersion = params.scheduleVersion
      if (stageAwaitingAuth) {
        state.enabled = false
        state.pausedReason = "awaiting_authorization"
        state.optedOut = false
        return
      }
      state.enabled = params.enabled
      if (params.enabled) {
        state.optedOut = false
        state.firstSubscribedAt ??= state.subscribedAt ?? now
        if (!wasActive) {
          if (state.pausedAt) {
            closedPausedWindow = { from: state.pausedAt, to: now, reason: "schedule_paused" }
            state.inactiveWindows = [...(state.inactiveWindows ?? []).slice(-49), closedPausedWindow]
            delete state.pausedAt
          }
          state.subscribedAt = now
        } else {
          state.subscribedAt ??= now
        }
        if (params.reconfirmOwnership || state.pausedReason === "user_stopped" || state.pausedReason === "awaiting_authorization") {
          delete state.pausedReason
        }
      } else {
        if (params.optOutOnCreate) {
          state.pausedAt = now
          delete state.firstSubscribedAt
          delete state.subscribedAt
          delete state.deferredPrePauseRuns
        } else if (wasActive || (state.firstSubscribedAt && !state.pausedAt)) {
          state.pausedAt = now
        }
        state.pausedReason = "user_stopped"
        state.optedOut = true
      }
    },
  )
  if (closedPausedWindow && record.state.enabled && !record.state.pausedReason) {
    await settleScheduleRunsFinishedWhileDisabled(ctx.proc, params.userId, params.scheduleId, closedPausedWindow, now)
  }
  if (!wasActive && record.state.enabled && !record.state.pausedReason && record.state.deferredPrePauseRuns?.length) {
    ctx.triggerScheduleDrain()
  }
  return record
}

export async function listSources(
  ctx: FollowUpSubscriptionContext,
  userId: string,
  workspaceId: SuperWorkspaceId,
  actor: AgentActor,
): Promise<FollowUpSourcesResponse> {
  const deps = ctx.proc.deps
  const sources = deps.followUpStore.listSources(userId, workspaceId ?? undefined)
  const subscribedScheduleIds = new Set(
    sources
      .filter(s => s.sourceKind === "schedule" && ((s.state.enabled && !s.state.pausedReason) || s.state.pausedReason === "awaiting_authorization"))
      .map(s => s.sourceId),
  )
  const subscribedSessionIds = new Set(sources.filter(s => s.sourceKind === "session" && s.state.enabled).map(s => s.sourceId))

  const adoptableSchedules: FollowUpSourcesResponse["adoptableSchedules"] = []
  for (const task of deps.schedules?.snapshot() ?? []) {
    if (workspaceId !== null && task.workspaceId !== workspaceId) continue
    if (subscribedScheduleIds.has(task.id)) continue
    const inspected = deps.schedules?.inspectTask(task.id)
    if (!inspected || inspected.ownerUserId !== userId) continue
    adoptableSchedules.push({
      id: task.id, title: task.title, workspaceId: task.workspaceId, enabled: task.enabled,
      nextRunAt: task.nextRunAt, targetKind: task.target.kind === "existing" ? "existing" : task.target.context,
    })
  }

  const adoptableSessions: FollowUpSourcesResponse["adoptableSessions"] = []
  for (const session of await deps.agents.journal.list()) {
    if (!session.workspaceId) continue
    if (workspaceId !== null && session.workspaceId !== workspaceId) continue
    if (session.archiveState !== "active" || session.lifecycle !== "ready") continue
    if (subscribedSessionIds.has(session.id)) continue
    if (!await ownedByActor(deps.agents, session.id, actor)) continue
    adoptableSessions.push({
      id: session.id, title: session.title, workspaceId: session.workspaceId,
      updatedAt: session.updatedAt, lastEventSeq: session.lastEventSeq,
    })
  }

  return {
    workspaceId,
    auth: ctx.authSummary(userId, workspaceId),
    sources,
    adoptableSchedules,
    adoptableSessions,
  }
}

export async function updateSource(
  ctx: FollowUpSubscriptionContext,
  request: FollowUpSourceUpdateRequest,
  actor: AgentActor,
): Promise<FollowUpSourceRecord> {
  const deps = ctx.proc.deps
  if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and device are required")
  const uid = actor.userId
  await deps.authorize(actor)
  const workspaces = await deps.workspaces(uid)
  if (!workspaces.some(ws => ws.id === request.workspaceId)) throw new Error("Workspace not found in this registration")

  if (request.sourceKind === "schedule") {
    const inspected = deps.schedules?.inspectTask(request.sourceId)
    if (!inspected || inspected.task.workspaceId !== request.workspaceId) throw new Error("Scheduled task was not found in this workspace")
    if (inspected.ownerUserId !== uid && inspected.createdByUserId !== uid) {
      ctx.proc.metrics.crossUserBlocked += 1
      throw new Error("Cannot subscribe to a schedule whose ownership cannot be verified for this user")
    }
    const existing = deps.followUpStore.getSource(uid, request.workspaceId, "schedule", request.sourceId)
    const wasActive = !!existing && existing.state.enabled && !existing.state.pausedReason
    const enabled = request.enabled ?? (request.adopt ? true : existing?.state.enabled ?? true)
    const deliveryPolicy = request.deliveryPolicy ?? existing?.state.deliveryPolicy ?? inferDefaultDeliveryPolicy(inspected.task.title, inspected.task.prompt)
    const now = ctx.proc.nowIso()
    let closedPausedWindow: FollowUpInactiveWindow | undefined
    const { record } = await deps.followUpStore.updateSource(
      uid, request.workspaceId, "schedule", request.sourceId,
      () => ({
        enabled, deliveryPolicy, ownerUserId: uid, scheduleVersion: inspected.version,
        scheduleTitle: inspected.task.title, targetKind: inspected.task.target.kind === "existing" ? "existing" : inspected.task.target.context,
        ...(enabled ? { firstSubscribedAt: now, subscribedAt: now } : { pausedAt: now }),
      }),
      state => {
        state.enabled = enabled
        state.deliveryPolicy = deliveryPolicy
        state.scheduleTitle = inspected.task.title
        state.scheduleVersion = inspected.version
        if (request.reconfirmOwnership || request.adopt) {
          state.ownerUserId = uid
          delete state.pausedReason
        }
        if (request.enabled === false) {
          if (wasActive || (state.firstSubscribedAt && !state.pausedAt)) state.pausedAt = now
          state.pausedReason = "user_stopped"
          state.optedOut = true
        } else if (enabled) {
          state.optedOut = false
          state.firstSubscribedAt ??= state.subscribedAt ?? now
          if (state.pausedReason === "user_stopped" || state.pausedReason === "awaiting_authorization") delete state.pausedReason
          if (!wasActive) {
            if (state.pausedAt) {
              closedPausedWindow = { from: state.pausedAt, to: now, reason: "schedule_paused" }
              state.inactiveWindows = [...(state.inactiveWindows ?? []).slice(-49), closedPausedWindow]
              delete state.pausedAt
            }
            state.subscribedAt = now
          } else {
            state.subscribedAt ??= now
          }
        }
        if (request.stopIssueKey) {
          state.stoppedIssueKeys = [...new Set([...(state.stoppedIssueKeys ?? []), request.stopIssueKey])]
        }
      },
    )
    if (closedPausedWindow && record.state.enabled && !record.state.pausedReason) {
      await settleScheduleRunsFinishedWhileDisabled(ctx.proc, uid, request.sourceId, closedPausedWindow, now)
    }
    if (!wasActive && record.state.enabled && !record.state.pausedReason && record.state.deferredPrePauseRuns?.length) {
      ctx.triggerScheduleDrain()
    }
    return record
  }

  // Ordinary session source (supports both workspace-scoped and directory-attributed sessions)
  const snapshot = await deps.agents.journal.read(request.sourceId)
  const matchedWorkspace = snapshot.session.workspaceId ?? await ctx.proc.resolveSessionWorkspace(uid, snapshot)
  if (matchedWorkspace !== request.workspaceId) throw new Error("Session does not belong to this workspace")
  if (!await ownedByActor(deps.agents, request.sourceId, actor)) {
    ctx.proc.metrics.crossUserBlocked += 1
    throw new Error("Only sessions created or forked by you can be followed in your personal Super Agent")
  }
  const existing = deps.followUpStore.getSource(uid, request.workspaceId, "session", request.sourceId)
  const wasActive = !!existing && existing.state.enabled && !existing.state.pausedReason
  const enabled = request.enabled ?? (request.adopt ? true : existing?.state.enabled ?? true)
  const now = ctx.proc.nowIso()
  const { record } = await deps.followUpStore.updateSource(
    uid, request.workspaceId, "session", request.sourceId,
    () => ({
      enabled,
      deliveryPolicy: request.deliveryPolicy ?? "exceptions_only",
      cursorSeq: snapshot.session.lastEventSeq,
      ownerUserId: uid,
      scheduleTitle: snapshot.session.title,
      lastProgressSeq: snapshot.session.lastEventSeq,
      lastProgressAt: now,
    }),
    state => {
      state.enabled = enabled
      if (request.deliveryPolicy) state.deliveryPolicy = request.deliveryPolicy
      state.scheduleTitle = snapshot.session.title
      // When resuming a paused/stopped single ordinary session, advance the cursor past events that
      // happened while paused so old paused-period failures are never replayed on the next turn.
      if (!state.cursorSeq || (!wasActive && enabled)) {
        state.cursorSeq = snapshot.session.lastEventSeq
        state.lastProgressSeq = snapshot.session.lastEventSeq
        state.lastProgressAt = now
        if (state.lastErrorKey?.startsWith("stall:")) {
          delete state.lastErrorKey
          delete state.lastErrorCount
        }
      }
      if (request.enabled === false) { state.pausedReason = "user_stopped"; state.optedOut = true }
      else if (request.enabled === true || request.adopt) { state.optedOut = false; delete state.pausedReason }
      if (request.stopIssueKey) {
        state.stoppedIssueKeys = [...new Set([...(state.stoppedIssueKeys ?? []), request.stopIssueKey])]
      }
    },
  )
  if (record.state.enabled) {
    await refreshSessionPendingRequests(ctx.proc, uid, request.workspaceId, request.sourceId, snapshot)
  } else {
    clearSessionPendingRequests(ctx.proc, uid, request.workspaceId, request.sourceId)
  }
  return record
}

export async function getScheduleRun(
  ctx: FollowUpSubscriptionContext,
  userId: string,
  workspaceId: string,
  scheduleId: string,
  runId: string,
): Promise<FollowUpRunRecord | undefined> {
  const deps = ctx.proc.deps
  const run = await deps.followUpStore.getRun(userId, workspaceId, "schedule", scheduleId, `run:${runId}`)
  if (!run) return undefined
  if (run.sessionId) {
    const liveSessions = new Map((await deps.agents.journal.list()).map(s => [s.id, s]))
    applyEvidenceAvailability(run, liveSessions.get(run.sessionId))
  }
  return run
}

export async function listRuns(
  ctx: FollowUpSubscriptionContext,
  params: {
    userId: string
    workspaceId?: string
    sourceKind?: FollowUpSourceKind
    sourceId?: string
    cursor?: { createdAt: string; id: string }
    limit?: number
  },
): Promise<FollowUpRunsPage> {
  const deps = ctx.proc.deps
  const page = await deps.followUpStore.listRuns(params)
  const liveSessions = new Map((await deps.agents.journal.list()).map(s => [s.id, s]))
  for (const run of page.runs) {
    if (!run.sessionId) continue
    applyEvidenceAvailability(run, liveSessions.get(run.sessionId))
  }
  return page
}

export async function archiveRun(
  ctx: FollowUpSubscriptionContext,
  params: { workspaceId: string; runRecordId: string; archived: boolean },
  actor: AgentActor,
): Promise<FollowUpRunRecord> {
  const deps = ctx.proc.deps
  if (actor.kind !== "user" || !actor.userId || !actor.deviceId) {
    throw new Error("A verified user and device are required")
  }
  const uid = actor.userId
  await deps.authorize(actor)
  const workspaces = await deps.workspaces(uid)
  if (!workspaces.some(ws => ws.id === params.workspaceId)) {
    throw new Error("Workspace not found in this registration")
  }
  const now = ctx.proc.nowIso()
  const updated = await deps.followUpStore.setRunArchive({
    userId: uid,
    workspaceId: params.workspaceId,
    runRecordId: params.runRecordId,
    archived: params.archived,
    archivedAt: params.archived ? now : undefined,
    updatedAt: now,
  })
  if (!updated) throw new Error("Unknown follow-up run in this workspace")
  if (updated.sessionId) {
    const liveSessions = new Map((await deps.agents.journal.list()).map(s => [s.id, s]))
    applyEvidenceAvailability(updated, liveSessions.get(updated.sessionId))
  }
  return updated
}
