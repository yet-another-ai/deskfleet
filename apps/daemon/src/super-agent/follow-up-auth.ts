import { randomUUID } from "node:crypto"
import type { AgentActor } from "@deskfleet/protocol/agent"
import { turnSteering } from "@deskfleet/protocol/agent"
import {
  inferDefaultDeliveryPolicy,
  type FollowUpAuthMutation,
  type FollowUpAuthReceipt,
  type FollowUpAuthState,
  type FollowUpAuthSummary,
  type FollowUpInactiveWindow,
  type FollowUpSourceRecord,
} from "@deskfleet/protocol/super-agent-follow-up"
import type { SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { inspectTurnOwnership } from "./follow-up-evidence.ts"
import type { FollowUpProcessorContext, FollowUpServiceDeps } from "./follow-up-context.ts"
import { appendInactiveWindow, settleScheduleRunsFinishedWhileDisabled } from "./follow-up-schedules.ts"
import { refreshSessionPendingRequests } from "./follow-up-sessions.ts"
import type { SubscribeScheduleParams } from "./follow-up-subscriptions.ts"
import type { ReconcileTakeoverOptions } from "./follow-up-takeover.ts"
import { activeTurn } from "./worker.ts"

export function activeGrants(state: FollowUpAuthState | undefined) {
  if (!state || state.globalDisabled) return []
  return Object.values(state.grants).filter(grant => grant.enabled)
}

export function isAuthorizedState(state: FollowUpAuthState | undefined): boolean {
  return activeGrants(state).length > 0
}

export function isTakeoverActiveState(state: FollowUpAuthState | undefined): boolean {
  return isAuthorizedState(state) && state?.takeoverAllSessions === true
}

export type RevocationReport = NonNullable<FollowUpAuthReceipt["revocationReport"]>

/** Narrow facade state needed by authorization mutations and revocation / re-enable cleanup. */
export interface FollowUpAuthContext extends FollowUpProcessorContext {
  isTakeoverEnabled: (userId: string) => boolean
  authSummary: (userId: string, workspaceId?: SuperWorkspaceId) => FollowUpAuthSummary
  workspaceTriage: ReadonlyMap<string, { controller: AbortController }>
  triggerScheduleDrain: () => void
  subscribeSchedule: (params: SubscribeScheduleParams) => Promise<FollowUpSourceRecord>
  reconcileTakeoverForUser: (userId: string, now: string, options?: ReconcileTakeoverOptions) => Promise<unknown>
}

export function buildAuthSummary(
  deps: Pick<FollowUpServiceDeps, "followUpStore" | "superStore">,
  consumerEnabled: boolean,
  userId: string,
  workspaceId?: SuperWorkspaceId,
): FollowUpAuthSummary {
  const auth = deps.followUpStore.getAuth(userId)
  const grants = activeGrants(auth)
  const authorized = consumerEnabled && grants.length > 0
  const takeoverAllSessions = auth?.takeoverAllSessions === true
  const takeoverActive = authorized && takeoverAllSessions
  const userState = deps.superStore.get(userId)
  const hasLegacySuperState = !!userState && userState.rooms.some(room => room.messages.length > 0 || room.tickets.length > 0)
  const sources = deps.followUpStore.listSources(userId, workspaceId ?? undefined)
  const subscribedScheduleCount = takeoverActive
    ? sources.filter(s => s.sourceKind === "schedule" && s.state.enabled && !s.state.pausedReason).length
    : 0
  const pendingAuthScheduleCount = sources.filter(s => s.sourceKind === "schedule" && s.state.pausedReason === "awaiting_authorization").length
  const subscribedSessionCount = takeoverActive
    ? sources.filter(s => s.sourceKind === "session" && s.state.enabled && !s.state.pausedReason).length
    : 0
  return {
    authorized,
    authVersion: auth?.authVersion ?? 0,
    globalDisabled: auth?.globalDisabled === true,
    activeDeviceCount: grants.length,
    devices: Object.values(auth?.grants ?? {}),
    autoEnrollOrdinarySessions: auth?.autoEnrollOrdinarySessions ?? true,
    ordinarySessionRuleMode: auth?.ordinarySessionRuleMode ?? "active",
    takeoverAllSessions,
    ...(auth?.takeoverAllSessionsSince ? { takeoverAllSessionsSince: auth.takeoverAllSessionsSince } : {}),
    pendingAuthScheduleCount,
    needsConsent: auth === undefined && hasLegacySuperState,
    subscribedScheduleCount,
    subscribedSessionCount,
    pendingTriageCount: 0,
  }
}

/** Handle authorized device enable / disable / revoke_all / configure / status mutations. */
export async function handleAuth(ctx: FollowUpAuthContext, mutation: FollowUpAuthMutation, actor: AgentActor): Promise<FollowUpAuthReceipt> {
  const deps = ctx.deps
  if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and device are required")
  const uid = actor.userId
  if (mutation.action === "status") {
    const summary = ctx.authSummary(uid)
    return { status: "unchanged", authVersion: summary.authVersion, authorized: summary.authorized, activeDeviceCount: summary.activeDeviceCount, stoppedAllBackground: !summary.authorized, summary }
  }
  const authorizedActor = await deps.authorize(actor)
  const now = ctx.nowIso()
  let wasAuthorized = false
  let wasTakeoverActive = false
  let becameUnauthorized = false
  let becameAuthorized = false
  let becameTakeoverInactive = false
  let becameTakeoverActive = false
  let closedRevokedWindow: FollowUpInactiveWindow | undefined
  let closedTakeoverWindow: FollowUpInactiveWindow | undefined
  let outcome: "applied" | "stale_ignored" | "unchanged" = "applied"
  let nextVersion = 0

  await deps.followUpStore.updateAuth(uid, state => {
    wasAuthorized = isAuthorizedState(state)
    wasTakeoverActive = isTakeoverActiveState(state)
    if (mutation.action === "enable") {
      // Stale offline device cannot re-open authorization after a newer global/device revocation.
      if (mutation.expectedAuthVersion !== undefined && mutation.expectedAuthVersion < state.authVersion) {
        outcome = "stale_ignored"
        nextVersion = state.authVersion
        return
      }
      state.authVersion += 1
      state.globalDisabled = false
      state.grants[mutation.installationId!] = {
        installationId: mutation.installationId!,
        ...(mutation.deviceLabel ? { deviceLabel: mutation.deviceLabel } : {}),
        ...(mutation.platform ? { platform: mutation.platform } : {}),
        enabled: true,
        authVersion: state.authVersion,
        updatedAt: now,
      }
      if (mutation.autoEnrollOrdinarySessions !== undefined) state.autoEnrollOrdinarySessions = mutation.autoEnrollOrdinarySessions
      if (mutation.ordinarySessionRuleMode !== undefined) state.ordinarySessionRuleMode = mutation.ordinarySessionRuleMode
      if (mutation.takeoverAllSessions !== undefined) {
        state.takeoverAllSessions = mutation.takeoverAllSessions
        if (mutation.takeoverAllSessions) {
          state.takeoverAllSessionsSince = now
        }
      }
      state.updatedAt = now
      nextVersion = state.authVersion
    } else if (mutation.action === "disable") {
      const existing = state.grants[mutation.installationId!]
      // Strictly idempotent: disabling an unknown or already-disabled installation MUST NOT
      // bump authVersion or create a grant record (prevents classic device interference).
      if (!existing || !existing.enabled) {
        outcome = "unchanged"
        nextVersion = state.authVersion
        return
      }
      state.authVersion += 1
      existing.enabled = false
      existing.authVersion = state.authVersion
      existing.updatedAt = now
      state.updatedAt = now
      nextVersion = state.authVersion
    } else if (mutation.action === "revoke_all") {
      state.authVersion += 1
      state.globalDisabled = true
      state.revokedAllAtVersion = state.authVersion
      state.takeoverAllSessions = false
      for (const grant of Object.values(state.grants)) {
        grant.enabled = false
        grant.authVersion = state.authVersion
        grant.updatedAt = now
      }
      state.updatedAt = now
      nextVersion = state.authVersion
    } else if (mutation.action === "configure") {
      if (mutation.takeoverAllSessions === true && !isAuthorizedState(state)) {
        throw new Error("Background authorization is required before enabling full session takeover")
      }
      if (mutation.autoEnrollOrdinarySessions !== undefined) state.autoEnrollOrdinarySessions = mutation.autoEnrollOrdinarySessions
      if (mutation.ordinarySessionRuleMode !== undefined) state.ordinarySessionRuleMode = mutation.ordinarySessionRuleMode
      if (mutation.takeoverAllSessions !== undefined) {
        const prevFlag = state.takeoverAllSessions === true
        state.takeoverAllSessions = mutation.takeoverAllSessions
        if (mutation.takeoverAllSessions) {
          state.takeoverAllSessionsSince = now
        }
        if (prevFlag !== mutation.takeoverAllSessions) state.authVersion += 1
      }
      state.updatedAt = now
      nextVersion = state.authVersion
    }
    const nowAuthorized = isAuthorizedState(state)
    const nowTakeoverActive = isTakeoverActiveState(state)
    becameUnauthorized = wasAuthorized && !nowAuthorized
    becameAuthorized = !wasAuthorized && nowAuthorized
    becameTakeoverInactive = wasTakeoverActive && !nowTakeoverActive
    becameTakeoverActive = !wasTakeoverActive && nowTakeoverActive
    if (becameUnauthorized || (mutation.action === "revoke_all" && !nowAuthorized)) {
      // Preserve the earliest revocation cutoff when already unauthorized so a second revoke_all
      // never moves the window forward past runs that completed while unauthorized.
      state.lastRevokedAt ??= now
    } else if (becameAuthorized) {
      if (state.lastRevokedAt) {
        closedRevokedWindow = { from: state.lastRevokedAt, to: now, reason: "auth_revoked" }
        state.inactiveWindows = appendInactiveWindow(state.inactiveWindows, closedRevokedWindow)
        delete state.lastRevokedAt
      }
      state.firstAuthorizedAt ??= now
      state.authorizedSince = now
    }
    if (becameTakeoverInactive || (mutation.takeoverAllSessions === false && !nowTakeoverActive) || (mutation.action === "revoke_all" && !nowTakeoverActive)) {
      state.takeoverStoppedAt ??= now
    } else if (becameTakeoverActive) {
      if (state.takeoverStoppedAt) {
        closedTakeoverWindow = { from: state.takeoverStoppedAt, to: now, reason: "takeover_stopped" }
        state.inactiveWindows = appendInactiveWindow(state.inactiveWindows, closedTakeoverWindow)
        delete state.takeoverStoppedAt
      }
    }
  })

  let revocationReport: FollowUpAuthReceipt["revocationReport"]
  if (becameUnauthorized || becameTakeoverInactive || mutation.action === "revoke_all") {
    revocationReport = await cleanupOnLastRevocation(ctx, uid, nextVersion, authorizedActor)
  } else if (becameTakeoverActive) {
    if (closedRevokedWindow) {
      await settleScheduleRunsFinishedWhileDisabled(ctx, uid, undefined, closedRevokedWindow, now)
    }
    if (closedTakeoverWindow) {
      await settleScheduleRunsFinishedWhileDisabled(ctx, uid, undefined, closedTakeoverWindow, now)
    }
    await advanceCursorsAndCheckOpenTodosOnReenable(ctx, uid, now)
    await ctx.reconcileTakeoverForUser(uid, now, { advanceExistingCursors: true })
  } else if (becameAuthorized && !ctx.isTakeoverEnabled(uid)) {
    // Authorized without unified takeover: keep existing inactive windows closed cleanly, do NOT auto-takeover!
    if (closedRevokedWindow) {
      await settleScheduleRunsFinishedWhileDisabled(ctx, uid, undefined, closedRevokedWindow, now)
    }
  }
  const summary = ctx.authSummary(uid)
  return {
    status: outcome,
    authVersion: summary.authVersion,
    authorized: summary.authorized,
    activeDeviceCount: summary.activeDeviceCount,
    stoppedAllBackground: !summary.authorized,
    ...(revocationReport ? { revocationReport } : {}),
    summary,
  }
}

/**
 * When the last authorization is revoked:
 * 1. Abort all in-flight read-only analyses (late results are fenced by authVersion).
 * 2. Cancel unstarted/pending automated actions.
 * 3. For already-accepted pure-auto dispatches: withdraw queued input or safely cancel exclusive turn (`requireUnshared: true`).
 * 4. Preserve shared turns, completed actions, and native scheduled tasks untouched.
 */
export async function cleanupOnLastRevocation(
  ctx: Pick<FollowUpAuthContext, "deps" | "metrics" | "pendingRequests" | "nowIso" | "workspaceTriage">,
  userId: string,
  newAuthVersion: number,
  actor: AgentActor,
): Promise<RevocationReport> {
  const deps = ctx.deps
  ctx.metrics.revocationCleanups += 1
  let abortedAnalyses = 0
  let cancelledPendingActions = 0
  let withdrawnInputs = 0
  let cancelledTurns = 0
  let preservedSharedTurns = 0

  for (const [key, entry] of ctx.workspaceTriage) {
    if (key.startsWith(`${userId}\0`)) {
      entry.controller.abort()
      abortedAnalyses += 1
    }
  }
  const pendingRequests = ctx.pendingRequests
  const clearedWorkspaces = new Set<string>()
  for (const key of [...pendingRequests.keys()]) {
    if (key.startsWith(`["${userId}",`)) {
      pendingRequests.delete(key)
      const parsed = JSON.parse(key) as [string, string]
      if (parsed[1]) clearedWorkspaces.add(parsed[1])
    }
  }
  for (const wid of clearedWorkspaces) deps.onRoomChanged?.(userId, wid)

  const now = ctx.nowIso()
  const PAGE_SIZE = 200
  for (const targetStatus of ["pending", "dispatched"] as const) {
    let cursor: { createdAt: string; id: string } | undefined
    const seenIds = new Set<string>()
    for (;;) {
      const page = await deps.followUpStore.listActions(userId, targetStatus, PAGE_SIZE, cursor)
      if (!page.length) break
      for (const action of page) {
        if (seenIds.has(action.id)) continue
        seenIds.add(action.id)
        if (action.status === "pending") {
          await deps.followUpStore.upsertAction({ ...action, status: "cancelled", authVersion: newAuthVersion, reason: "Authorization revoked before dispatch", updatedAt: now })
          cancelledPendingActions += 1
          continue
        }
        if (action.status === "dispatched" && action.sessionId && action.inputId) {
          try {
            const snapshot = await deps.agents.journal.read(action.sessionId)
            const input = snapshot.inputs.find(item => item.id === action.inputId)
            if (input?.state === "pending") {
              await deps.agents.handle("_deskfleet/input/withdraw", { sessionId: action.sessionId, inputId: input.id, operationId: randomUUID() }, actor)
              withdrawnInputs += 1
              await deps.followUpStore.upsertAction({ ...action, status: "cancelled", authVersion: newAuthVersion, reason: "Withdrawn queued automated input on revocation", updatedAt: now })
              continue
            }
            const turn = input?.turnId
              ? snapshot.turns.find(t => t.id === input.turnId)
              : snapshot.turns.findLast(t => t.initialInputId === action.inputId)
            if (turn && activeTurn(turn)) {
              const shared = turnSteering(snapshot.inputs, turn.id)
              const ownership = inspectTurnOwnership(snapshot, turn.id, userId)
              if (shared || !ownership.isSaOrigin || snapshot.inputs.filter(i => i.turnId === turn.id || i.id === turn.initialInputId).length > 1) {
                preservedSharedTurns += 1
                await deps.followUpStore.upsertAction({ ...action, status: "superseded", authVersion: newAuthVersion, reason: "Preserved shared turn containing human work", updatedAt: now })
              } else {
                await deps.agents.handle("_deskfleet/turn/cancel", { sessionId: action.sessionId, turnId: turn.id, operationId: randomUUID(), requireUnshared: true }, actor)
                cancelledTurns += 1
                await deps.followUpStore.upsertAction({ ...action, status: "cancelled", authVersion: newAuthVersion, reason: "Cancelled exclusive automated turn on revocation", updatedAt: now })
              }
            } else {
              await deps.followUpStore.upsertAction({ ...action, status: "completed", updatedAt: now })
            }
          } catch {
            // Best-effort cleanup; leave accurate state if session is unavailable.
          }
        }
      }
      if (page.length < PAGE_SIZE) break
      const last = page.at(-1)!
      cursor = { createdAt: last.createdAt, id: last.id }
    }
  }

  return { cancelledPendingActions, abortedAnalyses, withdrawnInputs, cancelledTurns, preservedSharedTurns }
}

/** Re-enabling skips historical replay during disabled time and checks once over still-open real pending requests. */
export async function advanceCursorsAndCheckOpenTodosOnReenable(
  ctx: FollowUpAuthContext,
  userId: string,
  now = ctx.nowIso(),
  revokedWindow?: FollowUpInactiveWindow,
): Promise<void> {
  const deps = ctx.deps
  if (revokedWindow) {
    await settleScheduleRunsFinishedWhileDisabled(ctx, userId, undefined, revokedWindow, now)
  }
  const auth = deps.followUpStore.getAuth(userId)
  const sources = deps.followUpStore.listSources(userId)
  let hasDeferredPrePause = false
  for (const src of sources) {
    if (src.sourceKind === "schedule" && src.state.pausedReason === "awaiting_authorization" && !src.state.optedOut) {
      const inspected = deps.schedules?.inspectTask(src.sourceId)
      if (!inspected || inspected.ownerUserId !== userId) continue
      if (src.state.deferredPrePauseRuns?.length) hasDeferredPrePause = true
      let closedPausedWindow: FollowUpInactiveWindow | undefined
      await deps.followUpStore.updateSource(
        userId, src.workspaceId, "schedule", src.sourceId,
        () => src.state,
        state => {
          state.enabled = true
          state.optedOut = false
          delete state.pausedReason
          state.scheduleTitle = inspected.task.title
          state.scheduleVersion = inspected.version
          if (state.pausedAt) {
            closedPausedWindow = { from: state.pausedAt, to: now, reason: "schedule_paused" }
            state.inactiveWindows = appendInactiveWindow(state.inactiveWindows, closedPausedWindow)
            delete state.pausedAt
          }
          state.firstSubscribedAt ??= state.subscribedAt ?? now
          state.subscribedAt = now
        },
      )
      if (closedPausedWindow) {
        await settleScheduleRunsFinishedWhileDisabled(ctx, userId, src.sourceId, closedPausedWindow, now)
      }
      continue
    }
    if (src.sourceKind === "schedule" && src.state.enabled && !src.state.pausedReason) {
      if (src.state.deferredPrePauseRuns?.length) hasDeferredPrePause = true
      await deps.followUpStore.updateSource(
        userId, src.workspaceId, "schedule", src.sourceId,
        () => src.state,
        state => {
          state.firstSubscribedAt ??= state.subscribedAt ?? now
          state.subscribedAt = now
        },
      )
      continue
    }
    if (src.sourceKind !== "session" || !src.state.enabled || src.state.pausedReason) continue
    try {
      const snapshot = await deps.agents.journal.read(src.sourceId)
      await deps.followUpStore.updateSource(
        userId, src.workspaceId, "session", src.sourceId,
        () => src.state,
        state => {
          state.cursorSeq = snapshot.session.lastEventSeq
          state.lastProgressSeq = snapshot.session.lastEventSeq
          state.lastProgressAt = now
          if (state.lastErrorKey?.startsWith("stall:")) {
            delete state.lastErrorKey
            delete state.lastErrorCount
          }
        },
      )
      await refreshSessionPendingRequests(ctx, userId, src.workspaceId, src.sourceId, snapshot)
    } catch { /* session may be gone */ }
  }
  // If persistent global session takeover is enabled, attach any owned schedules created while unauthorized
  // that have not been explicitly opted out.
  if (auth?.takeoverAllSessions && deps.schedules) {
    let allowedWorkspaces: Set<string>
    try {
      allowedWorkspaces = new Set((await deps.workspaces(userId)).map(ws => ws.id))
    } catch (error) {
      console.warn("[deskfleet] follow-up failed to list visible workspaces on re-enable; skipping schedule auto-attach:", error)
      if (hasDeferredPrePause) ctx.triggerScheduleDrain()
      return
    }
    for (const task of deps.schedules.snapshot()) {
      if (!allowedWorkspaces.has(task.workspaceId)) continue
      const inspected = deps.schedules.inspectTask(task.id)
      if (!inspected || inspected.ownerUserId !== userId) continue
      if (deps.followUpStore.getSource(userId, task.workspaceId, "schedule", task.id)) continue
      await ctx.subscribeSchedule({
        userId,
        workspaceId: task.workspaceId,
        scheduleId: task.id,
        scheduleTitle: task.title,
        targetKind: task.target.kind === "existing" ? "existing" : task.target.context,
        deliveryPolicy: inferDefaultDeliveryPolicy(task.title, task.prompt),
        enabled: true,
        scheduleVersion: inspected.version,
      })
    }
  }
  if (hasDeferredPrePause) ctx.triggerScheduleDrain()
}
