import type { CatalogSnapshot } from "@deskfleet/native"
import type { AgentActor, AgentSnapshot } from "@deskfleet/protocol/agent"
import {
  inferDefaultDeliveryPolicy,
  type AdoptAllSchedulesResult,
  type FollowUpAuthSummary,
  type FollowUpDeliveryPolicy,
  type FollowUpInactiveWindow,
  type FollowUpSourceRecord,
} from "@deskfleet/protocol/super-agent-follow-up"
import { isAuthorizedState, type RevocationReport } from "./follow-up-auth.ts"
import {
  settleScheduleRunsFinishedWhileDisabled,
  type FollowUpProcessorContext,
  type FollowUpServiceDeps,
} from "./follow-up-schedules.ts"
import {
  clearSessionPendingRequests,
  isNewScheduleSession,
  isSaTicketBoundSession,
  migrateSessionSourceWorkspace,
  processSubscribedSession,
} from "./follow-up-sessions.ts"
import type { SubscribeScheduleParams } from "./follow-up-subscriptions.ts"
import { resolveSessionWorkspaceFromData } from "./follow-up-workspace.ts"

export interface ReconcileTakeoverOptions {
  workspaceId?: string
  deliveryPolicy?: FollowUpDeliveryPolicy
  cursorSnapshot?: Map<string, string>
  advanceExistingCursors?: boolean
}

export interface ReconcileTakeoverResult {
  adoptedScheduleCount: number
  adoptedSessionCount: number
  preservedPreferenceCount: number
  skippedOtherOwnerCount: number
}

/** Narrow facade state needed by unified takeover reconciliation and adopt-all mutations. */
export interface FollowUpTakeoverContext {
  proc: FollowUpProcessorContext
  isStopped: () => boolean
  /** Per-user serialization chain for takeover reconciliation. */
  takeoverSync: Map<string, Promise<void>>
  triggerScheduleDrain: () => void
  subscribeSchedule: (params: SubscribeScheduleParams) => Promise<FollowUpSourceRecord>
  authSummary: (userId: string) => FollowUpAuthSummary
  cleanupOnLastRevocation: (userId: string, newAuthVersion: number, actor: AgentActor) => Promise<RevocationReport>
}

/**
 * Reconcile all owned schedules AND ordinary sessions (including unassigned "New Conversation"
 * sessions matching a project directory) for `userId` when unified takeover is active.
 * Starts from the actual takeover moment without replaying history, preserves existing reporting
 * preferences, skips SA tickets and schedule execution sessions, and never auto-creates a workspace.
 */
export async function reconcileTakeoverForUser(
  ctx: FollowUpTakeoverContext,
  userId: string,
  now: string,
  options: ReconcileTakeoverOptions = {},
): Promise<ReconcileTakeoverResult> {
  const previous = ctx.takeoverSync.get(userId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(() => runTakeoverReconcile(ctx, userId, now, options))
  const tracked = next.then(() => undefined, () => undefined)
  ctx.takeoverSync.set(userId, tracked)
  try { return await next } finally {
    if (ctx.takeoverSync.get(userId) === tracked) ctx.takeoverSync.delete(userId)
  }
}

async function runTakeoverReconcile(
  ctx: FollowUpTakeoverContext,
  userId: string,
  now: string,
  options: ReconcileTakeoverOptions,
): Promise<ReconcileTakeoverResult> {
  const deps = ctx.proc.deps
  const proc = ctx.proc
  let adoptedScheduleCount = 0
  let adoptedSessionCount = 0
  let preservedPreferenceCount = 0
  let skippedOtherOwnerCount = 0
  if (ctx.isStopped() || !proc.isTakeoverActive(userId)) {
    return { adoptedScheduleCount, adoptedSessionCount, preservedPreferenceCount, skippedOtherOwnerCount }
  }
  let workspaces
  try { workspaces = await deps.workspaces(userId) }
  catch { return { adoptedScheduleCount, adoptedSessionCount, preservedPreferenceCount, skippedOtherOwnerCount } }
  const allowedWorkspaces = new Set(workspaces.map(ws => ws.id))
  if (options.workspaceId && !allowedWorkspaces.has(options.workspaceId)) {
    return { adoptedScheduleCount, adoptedSessionCount, preservedPreferenceCount, skippedOtherOwnerCount }
  }

  // 1. Owned scheduled tasks in matching project workspaces.
  let hasDeferredPrePause = false
  for (const task of deps.schedules?.snapshot() ?? []) {
    if (!allowedWorkspaces.has(task.workspaceId)) continue
    if (options.workspaceId && task.workspaceId !== options.workspaceId) continue
    const inspected = deps.schedules?.inspectTask(task.id)
    if (!inspected) continue
    if (inspected.ownerUserId !== userId) {
      skippedOtherOwnerCount += 1
      continue
    }
    const existing = deps.followUpStore.getSource(userId, task.workspaceId, "schedule", task.id)
    if (existing?.state.pausedReason === "modified_by_other_member" || existing?.state.pausedReason === "schedule_deleted") {
      continue
    }
    if (existing?.state.optedOut === true && !options.advanceExistingCursors) {
      continue
    }
    if (existing?.state.deliveryPolicy) preservedPreferenceCount += 1
    const deliveryPolicy = existing?.state.deliveryPolicy
      ?? options.deliveryPolicy
      ?? inferDefaultDeliveryPolicy(task.title, task.prompt)
    const targetKind = task.target.kind === "existing" ? "existing" : task.target.context

    if (
      !existing
      || existing.state.pausedReason === "awaiting_authorization"
      || (options.advanceExistingCursors && (!existing.state.enabled || existing.state.pausedReason === "user_stopped"))
    ) {
      const source = await ctx.subscribeSchedule({
        userId,
        workspaceId: task.workspaceId,
        scheduleId: task.id,
        scheduleTitle: task.title,
        targetKind,
        deliveryPolicy,
        enabled: true,
        preserveOptOut: !options.advanceExistingCursors,
        scheduleVersion: inspected.version,
      })
      if (source.state.optedOut) continue
      if (source.state.deferredPrePauseRuns?.length) hasDeferredPrePause = true
      adoptedScheduleCount += 1
    } else if (existing.state.enabled && !existing.state.pausedReason) {
      if (existing.state.deferredPrePauseRuns?.length) hasDeferredPrePause = true
      if (options.advanceExistingCursors) {
        await deps.followUpStore.updateSource(
          userId, task.workspaceId, "schedule", task.id,
          () => existing.state,
          state => {
            state.firstSubscribedAt ??= state.subscribedAt ?? now
            state.subscribedAt = now
            state.scheduleTitle = task.title
            state.scheduleVersion = inspected.version
          },
        )
      }
      adoptedScheduleCount += 1
    }
  }

  // 2. Owned active ready ordinary sessions (workspace-scoped + unassigned "New Conversation" matched by directory).
  //    Resolve target project BEFORE reading per-session details or command history so polling project A
  //    never scans project B's sessions or commands.
  const sessionsToCatchUp: { workspaceId: string; sessionId: string; snapshot: AgentSnapshot }[] = []
  let sessionRecords: Awaited<ReturnType<FollowUpServiceDeps["agents"]["journal"]["list"]>> = []
  try { sessionRecords = await deps.agents.journal.list() }
  catch { sessionRecords = [] }

  const visibleById = new Map(workspaces.map(ws => [ws.id, ws]))
  const hasUnassignedSession = sessionRecords.some(s => s.archiveState === "active" && s.lifecycle === "ready" && !s.workspaceId)
  let catalog: CatalogSnapshot | undefined
  if (hasUnassignedSession && deps.historyCatalog) {
    try { catalog = await deps.historyCatalog() }
    catch { catalog = undefined }
  }
  const historyProjects = deps.superStore.get(userId)?.historyProjects
  const existingBySession = new Map<string, FollowUpSourceRecord[]>()
  for (const src of deps.followUpStore.listSources(userId)) {
    if (src.sourceKind !== "session") continue
    const list = existingBySession.get(src.sourceId) ?? []
    list.push(src)
    existingBySession.set(src.sourceId, list)
  }

  for (const session of sessionRecords) {
    if (ctx.isStopped() || !proc.isTakeoverActive(userId)) break
    if (session.archiveState !== "active" || session.lifecycle !== "ready") continue

    const targetWorkspaceId = resolveSessionWorkspaceFromData(
      session.id, session.workspaceId, workspaces, visibleById, catalog, historyProjects,
    )
    const allForSession = existingBySession.get(session.id) ?? []

    // If polling a specific project A and this session no longer belongs to A, deactivate any stale
    // active subscription on A without scanning project B's snapshot or command history.
    if (options.workspaceId && targetWorkspaceId !== options.workspaceId) {
      const staleInPolledWs = allForSession.find(s => s.workspaceId === options.workspaceId && s.state.enabled && !s.state.pausedReason)
      if (staleInPolledWs) {
        clearSessionPendingRequests(proc, userId, options.workspaceId, session.id)
        await deps.followUpStore.updateSource(
          userId, options.workspaceId, "session", session.id,
          () => staleInPolledWs.state,
          state => {
            state.enabled = false
            state.pausedReason = "ownership_changed"
            state.optedOut = false
          },
        )
      }
      continue
    }
    if (!targetWorkspaceId) {
      for (const stale of allForSession) {
        if (!stale.state.enabled || stale.state.pausedReason) continue
        clearSessionPendingRequests(proc, userId, stale.workspaceId, session.id)
        await deps.followUpStore.updateSource(
          userId, stale.workspaceId, "session", session.id,
          () => stale.state,
          state => {
            state.enabled = false
            state.pausedReason = "ownership_changed"
            state.optedOut = false
          },
        )
      }
      continue
    }

    const existingForTarget = allForSession.find(s => s.workspaceId === targetWorkspaceId)
    const staleActiveOthers = allForSession.filter(s => s.workspaceId !== targetWorkspaceId && s.state.enabled && !s.state.pausedReason)
    const staleAnyOther = staleActiveOthers[0] ?? allForSession.find(s => s.workspaceId !== targetWorkspaceId)

    // Fast path: already actively subscribed to this exact workspace with no migration or cursor reset needed.
    if (existingForTarget && !staleActiveOthers.length && !options.advanceExistingCursors) {
      if (existingForTarget.state.optedOut === true) continue
      if (existingForTarget.state.enabled && !existingForTarget.state.pausedReason) {
        if (existingForTarget.state.scheduleTitle !== session.title) {
          await deps.followUpStore.updateSource(
            userId, targetWorkspaceId, "session", session.id,
            () => existingForTarget.state,
            state => { state.scheduleTitle = session.title },
          )
        }
        continue
      }
    }

    if (isSaTicketBoundSession(proc, userId, session.id)) continue
    if (isNewScheduleSession(proc, session.id)) continue

    // Read command history AT MOST ONCE to verify both creation operationId and user ownership.
    let creation: { operationId: string; actor: AgentActor } | undefined
    try {
      const commands = await deps.agents.journal.commands(session.id)
      creation = commands.find(cmd => cmd.isCanonical && (cmd.method === "_deskfleet/session/create" || cmd.method === "_deskfleet/session/fork"))
    } catch { continue }
    if (!creation || creation.actor.kind !== "user" || creation.actor.userId !== userId) continue
    if (isSaTicketBoundSession(proc, userId, session.id, creation.operationId)) continue
    if (isNewScheduleSession(proc, session.id, creation.operationId)) continue

    let snapshot: AgentSnapshot
    try { snapshot = await deps.agents.journal.read(session.id) }
    catch { continue }

    const desiredCursor = options.cursorSnapshot?.get(session.id) ?? snapshot.session.lastEventSeq

    if (staleActiveOthers.length) {
      const primaryStale = staleActiveOthers[0]!
      for (const extraStale of staleActiveOthers.slice(1)) {
        clearSessionPendingRequests(proc, userId, extraStale.workspaceId, session.id)
        await deps.followUpStore.updateSource(
          userId, extraStale.workspaceId, "session", session.id,
          () => extraStale.state,
          state => {
            state.enabled = false
            state.pausedReason = "ownership_changed"
            state.optedOut = false
          },
        )
      }
      await migrateSessionSourceWorkspace(
        proc, userId, primaryStale.workspaceId, targetWorkspaceId, session.id, snapshot, primaryStale.state,
        { advanceCursor: options.advanceExistingCursors },
      )
      adoptedSessionCount += 1
      const migrated = deps.followUpStore.getSource(userId, targetWorkspaceId, "session", session.id)
      if (migrated?.state.enabled && !migrated.state.pausedReason && BigInt(snapshot.session.lastEventSeq) > BigInt(migrated.state.cursorSeq ?? "0")) {
        sessionsToCatchUp.push({ workspaceId: targetWorkspaceId, sessionId: session.id, snapshot })
      }
      continue
    }

    if (!existingForTarget) {
      const inheritedOptOut = staleAnyOther?.state.optedOut === true && !options.advanceExistingCursors
      if (inheritedOptOut) continue
      await deps.followUpStore.updateSource(
        userId, targetWorkspaceId, "session", session.id,
        () => ({
          enabled: true,
          deliveryPolicy: staleAnyOther?.state.deliveryPolicy ?? "exceptions_only",
          cursorSeq: desiredCursor,
          ownerUserId: userId,
          scheduleTitle: snapshot.session.title,
          lastProgressSeq: desiredCursor,
          lastProgressAt: now,
          optedOut: false,
        }),
        state => { state.scheduleTitle = snapshot.session.title },
      )
      adoptedSessionCount += 1
      if (BigInt(snapshot.session.lastEventSeq) > BigInt(desiredCursor)) {
        sessionsToCatchUp.push({ workspaceId: targetWorkspaceId, sessionId: session.id, snapshot })
      }
    } else {
      if (existingForTarget.state.optedOut === true && !options.advanceExistingCursors) continue
      if (options.advanceExistingCursors || existingForTarget.state.pausedReason === "ownership_changed") {
        await deps.followUpStore.updateSource(
          userId, targetWorkspaceId, "session", session.id,
          () => existingForTarget.state,
          state => {
            state.enabled = true
            state.optedOut = false
            delete state.pausedReason
            state.cursorSeq = snapshot.session.lastEventSeq
            state.lastProgressSeq = snapshot.session.lastEventSeq
            state.lastProgressAt = now
            state.scheduleTitle = snapshot.session.title
          },
        )
        adoptedSessionCount += 1
      }
    }
  }

  if (hasDeferredPrePause) ctx.triggerScheduleDrain()
  for (const item of sessionsToCatchUp) {
    await processSubscribedSession(proc, userId, item.workspaceId, item.sessionId, item.snapshot)
  }
  return { adoptedScheduleCount, adoptedSessionCount, preservedPreferenceCount, skippedOtherOwnerCount }
}

/**
 * Unified persisted "Take over all scheduled tasks" / "Stop all schedule follow-up" mutation shared
 * by both the Settings page and SA main chat. Never touches ordinary sessions or native schedule
 * enabled/trigger/target settings, and strictly enforces per-user ownership and workspace scope.
 */
export async function setAdoptAllSchedules(
  ctx: FollowUpTakeoverContext,
  enabled: boolean,
  actor: AgentActor,
  options: { deliveryPolicy?: FollowUpDeliveryPolicy } = {},
): Promise<AdoptAllSchedulesResult> {
  const deps = ctx.proc.deps
  if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and device are required")
  const uid = actor.userId
  const authorizedActor = await deps.authorize(actor)
  const now = ctx.proc.nowIso()
  const authorized = ctx.proc.isAuthorized(uid)
  let closedTakeoverWindow: FollowUpInactiveWindow | undefined
  let nextVersion = 0
  await deps.followUpStore.updateAuth(uid, state => {
    if (enabled) {
      if (isAuthorizedState(state)) {
        state.takeoverAllSessions = true
        state.takeoverAllSessionsSince = now
        if (state.takeoverStoppedAt) {
          closedTakeoverWindow = { from: state.takeoverStoppedAt, to: now, reason: "takeover_stopped" }
          state.inactiveWindows = [...(state.inactiveWindows ?? []).slice(-49), closedTakeoverWindow]
          delete state.takeoverStoppedAt
        }
      }
    } else {
      if (state.takeoverAllSessions === true) {
        state.authVersion += 1
        state.takeoverStoppedAt ??= now
      }
      state.takeoverAllSessions = false
    }
    state.updatedAt = now
    nextVersion = state.authVersion
  })

  let adoptedCount = 0
  let adoptedSessionCount = 0
  let awaitingAuthorizationCount = 0
  let preservedPreferenceCount = 0
  let stoppedCount = 0
  let skippedOtherOwnerCount = 0

  if (enabled) {
    if (closedTakeoverWindow) {
      await settleScheduleRunsFinishedWhileDisabled(ctx.proc, uid, undefined, closedTakeoverWindow, now)
    }
    if (authorized) {
      const reconciled = await reconcileTakeoverForUser(ctx, uid, now, {
        deliveryPolicy: options.deliveryPolicy,
        advanceExistingCursors: true,
      })
      adoptedCount = reconciled.adoptedScheduleCount
      adoptedSessionCount = reconciled.adoptedSessionCount
      preservedPreferenceCount = reconciled.preservedPreferenceCount
      skippedOtherOwnerCount = reconciled.skippedOtherOwnerCount
    } else {
      const allowedWorkspaces = new Set((await deps.workspaces(uid)).map(ws => ws.id))
      for (const task of deps.schedules?.snapshot() ?? []) {
        if (!allowedWorkspaces.has(task.workspaceId)) continue
        const inspected = deps.schedules?.inspectTask(task.id)
        if (!inspected) continue
        if (inspected.ownerUserId !== uid) {
          skippedOtherOwnerCount += 1
          continue
        }
        const existing = deps.followUpStore.getSource(uid, task.workspaceId, "schedule", task.id)
        const deliveryPolicy = existing?.state.deliveryPolicy
          ?? options.deliveryPolicy
          ?? inferDefaultDeliveryPolicy(task.title, task.prompt)
        if (existing?.state.deliveryPolicy) preservedPreferenceCount += 1
        const targetKind = task.target.kind === "existing" ? "existing" : task.target.context
        await ctx.subscribeSchedule({
          userId: uid,
          workspaceId: task.workspaceId,
          scheduleId: task.id,
          scheduleTitle: task.title,
          targetKind,
          deliveryPolicy,
          enabled: false,
          awaitingAuthorization: true,
          scheduleVersion: inspected.version,
        })
        awaitingAuthorizationCount += 1
      }
    }
  } else {
    await ctx.cleanupOnLastRevocation(uid, nextVersion, authorizedActor)
    const scheduleSources = deps.followUpStore.listSources(uid).filter(s => s.sourceKind === "schedule")
    for (const src of scheduleSources) {
      if ((src.state.enabled && !src.state.pausedReason) || src.state.pausedReason === "awaiting_authorization") {
        await ctx.subscribeSchedule({
          userId: uid,
          workspaceId: src.workspaceId,
          scheduleId: src.sourceId,
          scheduleTitle: src.state.scheduleTitle ?? src.sourceId,
          targetKind: src.state.targetKind ?? "directory",
          deliveryPolicy: src.state.deliveryPolicy,
          enabled: false,
          scheduleVersion: src.state.scheduleVersion,
        })
        stoppedCount += 1
      }
    }
  }

  return {
    enabled,
    authorized,
    adoptedCount,
    adoptedSessionCount,
    awaitingAuthorizationCount,
    preservedPreferenceCount,
    stoppedCount,
    skippedOtherOwnerCount,
    summary: ctx.authSummary(uid),
  }
}
