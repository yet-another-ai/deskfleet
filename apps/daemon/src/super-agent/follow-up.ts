import type { AgentActor, AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import type {
  AdoptAllSchedulesResult,
  FollowUpAuthMutation,
  FollowUpAuthReceipt,
  FollowUpAuthSummary,
  FollowUpDeliveryPolicy,
  FollowUpMetricsSnapshot,
  FollowUpRunRecord,
  FollowUpRunsPage,
  FollowUpSourceKind,
  FollowUpSourceRecord,
  FollowUpSourceUpdateRequest,
  FollowUpSourcesResponse,
} from "@deskfleet/protocol/super-agent-follow-up"
import type { SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import {
  buildAuthSummary,
  cleanupOnLastRevocation,
  handleAuth,
  isAuthorizedState,
  isTakeoverActiveState,
  type FollowUpAuthContext,
} from "./follow-up-auth.ts"
import { FollowUpScheduleDrain } from "./follow-up-drain.ts"
import { classifyJournalReadError } from "./follow-up-evidence.ts"
import type { FollowUpProcessorContext, FollowUpServiceDeps, PendingFollowUpRequest } from "./follow-up-schedules.ts"
import {
  checkStalledSession,
  clearSessionPendingRequests,
  handleOrdinarySessionEvent,
  migrateSessionSourceWorkspace,
  processSubscribedSession,
  syncScheduleSessionRequests,
} from "./follow-up-sessions.ts"
import {
  archiveRun,
  getScheduleRun,
  getScheduleSubscription,
  listRuns,
  listSources,
  subscribeSchedule,
  updateSource,
  type FollowUpSubscriptionContext,
  type ScheduleSubscriptionView,
  type SubscribeScheduleParams,
} from "./follow-up-subscriptions.ts"
import {
  reconcileTakeoverForUser,
  setAdoptAllSchedules,
  type FollowUpTakeoverContext,
  type ReconcileTakeoverOptions,
  type ReconcileTakeoverResult,
} from "./follow-up-takeover.ts"
import { resolveSessionWorkspace } from "./follow-up-workspace.ts"

export type { FollowUpServiceDeps } from "./follow-up-schedules.ts"

/**
 * Manages per-registration background follow-up authorization, durable schedule event consumption,
 * ordinary project session observation, bounded triage, and revocation cleanup.
 *
 * Public facade: authorization lives in `follow-up-auth.ts`, takeover reconciliation in
 * `follow-up-takeover.ts`, source subscriptions and run history in `follow-up-subscriptions.ts`,
 * and the schedule private-event drain loop in `follow-up-drain.ts`.
 */
export class SuperFollowUpService {
  readonly #deps: FollowUpServiceDeps
  readonly #stop = new AbortController()
  readonly #live = new Set<Promise<void>>()
  readonly #workspaceTriage = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  readonly #pendingRequests = new Map<string, PendingFollowUpRequest[]>()
  readonly #sessionLastSeq = new Map<string, string>()
  readonly #sessionLastActivityAt = new Map<string, number>()
  readonly #sessionQueues = new Map<string, Promise<void>>()
  readonly #takeoverSync = new Map<string, Promise<void>>()
  #catalogSync: Promise<void> = Promise.resolve()
  readonly #unsubscribes: (() => void)[] = []
  #consumerEnabled = true
  #stallTimer?: ReturnType<typeof setTimeout>
  readonly #metrics: FollowUpMetricsSnapshot = {
    deliveredRuns: 0,
    quietRuns: 0,
    duplicateSuppressed: 0,
    crossUserBlocked: 0,
    disabledStateTriageCalls: 0,
    autoSupplements: 0,
    humanQuestions: 0,
    revocationCleanups: 0,
    shadowDecisions: 0,
    byEntry: {},
    byTargetKind: {},
  }
  readonly #ctx: FollowUpProcessorContext
  readonly #facade: FollowUpAuthContext & FollowUpTakeoverContext & FollowUpSubscriptionContext
  readonly #drain: FollowUpScheduleDrain

  constructor(deps: FollowUpServiceDeps) {
    this.#deps = deps
    this.#ctx = {
      deps,
      metrics: this.#metrics,
      now: () => this.#now(),
      nowIso: () => this.#nowIso(),
      bump: (map, key) => { map[key] = (map[key] ?? 0) + 1 },
      isAuthorized: userId => this.isAuthorized(userId),
      isTakeoverActive: userId => this.isTakeoverActive(userId),
      resolveSessionWorkspace: (userId, snapshot) => this.#resolveSessionWorkspace(userId, snapshot),
      syncScheduleSessionRequests: sessionId => syncScheduleSessionRequests(this.#ctx, sessionId),
      waitForTakeoverSync: () => this.#waitForTakeoverSync(),
      lastSessionActivityMs: sessionId => this.#sessionLastActivityAt.get(sessionId),
      authVersion: userId => this.authVersion(userId),
      runBoundedTriage: (userId, workspaceId, work) => this.#runBoundedTriage(userId, workspaceId, work),
      pendingRequests: this.#pendingRequests,
    }
    this.#facade = {
      proc: this.#ctx,
      isStopped: () => this.#stop.signal.aborted,
      isTakeoverActive: userId => this.isTakeoverActive(userId),
      isTakeoverEnabled: userId => this.isTakeoverEnabled(userId),
      authSummary: (userId: string, workspaceId?: SuperWorkspaceId) => this.authSummary(userId, workspaceId),
      workspaceTriage: this.#workspaceTriage,
      takeoverSync: this.#takeoverSync,
      triggerScheduleDrain: () => this.#triggerScheduleDrain(),
      subscribeSchedule: params => this.subscribeSchedule(params),
      reconcileTakeoverForUser: (userId, now, options) => this.#reconcileTakeoverForUser(userId, now, options),
      cleanupOnLastRevocation: (userId, newAuthVersion, actor) => cleanupOnLastRevocation(this.#facade, userId, newAuthVersion, actor),
    }
    this.#drain = new FollowUpScheduleDrain({
      proc: this.#ctx,
      isHalted: () => this.#stop.signal.aborted || !this.#consumerEnabled,
      track: job => this.#track(job),
    })
  }

  #now(): Date { return this.#deps.now?.() ?? new Date() }
  #nowIso(): string { return this.#now().toISOString() }

  #track(job: Promise<void>): Promise<void> {
    this.#live.add(job)
    void job.catch(error => console.error("Super follow-up:", error instanceof Error ? error.message : String(error))).finally(() => this.#live.delete(job))
    return job
  }

  async init(): Promise<void> {
    await this.#deps.followUpStore.init()
    try {
      for (const session of await this.#deps.agents.journal.list()) {
        this.#sessionLastSeq.set(session.id, session.lastEventSeq)
      }
    } catch { /* ignore startup journal list error */ }
    this.#deps.schedules?.setSubscriberCheck((scheduleId, ownerUserId) => this.hasActiveScheduleSubscriber(scheduleId, ownerUserId))
    this.#deps.schedules?.setAutoAdoptCheck?.(ownerUserId => this.hasAdoptAllSchedules(ownerUserId))
    if (this.#deps.schedules) {
      this.#unsubscribes.push(this.#deps.schedules.onPrivateEvent(() => this.#triggerScheduleDrain()))
    }
    this.#unsubscribes.push(this.#deps.agents.onEvent(event => this.#onAgentEvent(event)))
    if (this.#deps.agents.onPreview) {
      this.#unsubscribes.push(this.#deps.agents.onPreview(preview => {
        if (preview.sessionId) this.#sessionLastActivityAt.set(preview.sessionId, this.#now().getTime())
      }))
    }
    if (this.#deps.onCatalogChanged) {
      this.#unsubscribes.push(this.#deps.onCatalogChanged(() => this.#onCatalogChanged()))
    }
    for (const uid of this.#deps.followUpStore.users()) {
      if (this.isTakeoverActive(uid)) {
        await this.#reconcileTakeoverForUser(uid, this.#nowIso(), { advanceExistingCursors: false })
      }
    }
    await this.drainScheduleEvents()
    await this.#reconcileSubscribedSessions()
    this.#scheduleStallCheck()
  }

  async close(): Promise<void> {
    this.#stop.abort()
    this.#drain.clearRetry()
    this.#clearStallCheck()
    for (const unsubscribe of this.#unsubscribes.splice(0)) unsubscribe()
    for (const entry of this.#workspaceTriage.values()) entry.controller.abort()
    while (this.#live.size) await Promise.allSettled([...this.#live])
    await this.#deps.followUpStore.close()
  }

  /** Independent kill-switch: disables background follow-up consumption while leaving native schedules intact. */
  setConsumerEnabled(enabled: boolean): void {
    this.#consumerEnabled = enabled
    if (!enabled) {
      this.#drain.clearRetry()
      this.#clearStallCheck()
      for (const entry of this.#workspaceTriage.values()) entry.controller.abort()
    } else {
      this.#triggerScheduleDrain()
      this.#scheduleStallCheck()
    }
  }

  /** Called when central authorization connectivity recovers: resets retry backoff and drains deferred schedule events immediately. */
  notifyAuthorizeRecovered(): void {
    if (this.#stop.signal.aborted || !this.#consumerEnabled) return
    this.#drain.resetBackoff()
    this.#triggerScheduleDrain()
  }

  #clearStallCheck(): void {
    if (this.#stallTimer) {
      clearTimeout(this.#stallTimer)
      this.#stallTimer = undefined
    }
  }

  #scheduleStallCheck(): void {
    if (this.#stop.signal.aborted || !this.#consumerEnabled || this.#stallTimer) return
    const intervalMs = this.#deps.stallCheckIntervalMs ?? 60_000
    if (intervalMs <= 0) return
    this.#stallTimer = setTimeout(() => {
      this.#stallTimer = undefined
      this.#track(this.checkStalledSessions().finally(() => this.#scheduleStallCheck()))
    }, intervalMs)
    this.#stallTimer.unref()
  }

  /** Run one periodic stall-recheck sweep across all active subscribed ordinary Worker sessions. */
  async checkStalledSessions(): Promise<void> {
    if (this.#stop.signal.aborted || !this.#consumerEnabled) return
    const sources = this.#deps.followUpStore.listSources()
      .filter(src => src.sourceKind === "session" && src.state.enabled && !src.state.pausedReason)
    for (const src of sources) {
      if (this.#stop.signal.aborted || !this.#consumerEnabled) break
      if (!this.isTakeoverActive(src.userId)) continue
      await this.#enqueueSessionWork(src.sourceId, async () => {
        await checkStalledSession(this.#ctx, src.userId, src.workspaceId, src.sourceId)
      })
    }
  }

  isConsumerEnabled(): boolean { return this.#consumerEnabled }

  /** Safe downgrade/rollback checkpoint: stops consumer, flushes pending schedule acks, and returns durable cursors. */
  async prepareRollback(): Promise<{ drainedEvents: number; cursors: { userId: string; workspaceId: string; sourceKind: FollowUpSourceKind; sourceId: string; cursorSeq?: string }[] }> {
    this.setConsumerEnabled(false)
    while (this.#live.size) await Promise.allSettled([...this.#live])
    const pending = this.#deps.schedules?.pendingPrivateEvents() ?? []
    if (pending.length && this.#deps.schedules) {
      await this.#deps.schedules.ackPrivateEvents(pending.map(event => event.id))
    }
    const cursors = this.#deps.followUpStore.listSources().map(src => ({
      userId: src.userId, workspaceId: src.workspaceId, sourceKind: src.sourceKind,
      sourceId: src.sourceId, cursorSeq: src.state.cursorSeq,
    }))
    return { drainedEvents: pending.length, cursors }
  }

  metrics(): FollowUpMetricsSnapshot { return structuredClone(this.#metrics) }

  isAuthorized(userId: string): boolean {
    if (!this.#consumerEnabled) return false
    return isAuthorizedState(this.#deps.followUpStore.getAuth(userId))
  }

  isTakeoverEnabled(userId: string): boolean {
    if (!this.#consumerEnabled) return false
    return this.#deps.followUpStore.getAuth(userId)?.takeoverAllSessions === true
  }

  isTakeoverActive(userId: string): boolean {
    if (!this.#consumerEnabled) return false
    return isTakeoverActiveState(this.#deps.followUpStore.getAuth(userId))
  }

  authVersion(userId: string): number {
    return this.#deps.followUpStore.getAuth(userId)?.authVersion ?? 0
  }

  hasAdoptAllSchedules(userId: string): boolean {
    return this.isTakeoverActive(userId)
  }

  hasActiveScheduleSubscriber(scheduleId: string, ownerUserId?: string): boolean {
    if (!this.#consumerEnabled) return false
    const sources = this.#deps.followUpStore.listSources().filter(src =>
      src.sourceKind === "schedule" && src.sourceId === scheduleId)
    if (sources.some(src => src.state.enabled && !src.state.pausedReason && this.isTakeoverActive(src.userId))) {
      return true
    }
    const owner = ownerUserId ?? this.#deps.schedules?.inspectTask(scheduleId)?.ownerUserId
    if (!owner || !this.isTakeoverActive(owner)) return false
    // Respect explicit per-schedule stop/opt-out or awaiting/ownership pause records.
    return !sources.some(src => src.userId === owner)
  }

  getScheduleSubscription(userId: string, workspaceId: string, scheduleId: string): ScheduleSubscriptionView | undefined {
    return getScheduleSubscription(this.#facade, userId, workspaceId, scheduleId)
  }

  authSummary(userId: string, workspaceId?: SuperWorkspaceId): FollowUpAuthSummary {
    return buildAuthSummary(this.#deps, this.#consumerEnabled, userId, workspaceId)
  }

  pendingRequestsForWorkspace(userId: string, workspaceId: SuperWorkspaceId): PendingFollowUpRequest[] {
    if (!workspaceId || !this.isTakeoverActive(userId)) return []
    return structuredClone(this.#pendingRequests.get(JSON.stringify([userId, workspaceId])) ?? [])
  }

  /** Wait for any in-flight catalog-triggered takeover reconciliation to complete. */
  async waitForTakeoverSync(): Promise<void> {
    await this.#waitForTakeoverSync()
  }

  async #waitForTakeoverSync(): Promise<void> {
    await this.#catalogSync.catch(() => {})
    if (this.#takeoverSync.size) {
      await Promise.allSettled([...this.#takeoverSync.values()])
    }
  }

  /** Synchronize takeover for a specific project workspace (safety net when a workspace is opened or sent to). */
  async syncWorkspaceTakeover(userId: string, workspaceId: string): Promise<void> {
    if (this.#stop.signal.aborted || !this.isTakeoverActive(userId)) return
    await this.#reconcileTakeoverForUser(userId, this.#nowIso(), { workspaceId, advanceExistingCursors: false })
  }

  #onCatalogChanged(): void {
    if (this.#stop.signal.aborted || !this.#consumerEnabled) return
    const activeUsers = this.#deps.followUpStore.users().filter(uid => this.isTakeoverActive(uid))
    if (!activeUsers.length) return
    // Snapshot every known session's current event seq SYNCHRONOUSLY before any subsequent events arrive.
    const cursorSnapshot = new Map(this.#sessionLastSeq)
    const now = this.#nowIso()
    const next = this.#catalogSync.catch(() => {}).then(async () => {
      for (const uid of activeUsers) {
        if (this.#stop.signal.aborted || !this.isTakeoverActive(uid)) continue
        await this.#reconcileTakeoverForUser(uid, now, { cursorSnapshot, advanceExistingCursors: false })
      }
    })
    this.#catalogSync = next
    this.#track(next)
  }

  #resolveSessionWorkspace(userId: string, snapshot: AgentSnapshot): Promise<string | undefined> {
    return resolveSessionWorkspace(this.#deps, userId, snapshot)
  }

  #reconcileTakeoverForUser(userId: string, now: string, options: ReconcileTakeoverOptions = {}): Promise<ReconcileTakeoverResult> {
    return reconcileTakeoverForUser(this.#facade, userId, now, options)
  }

  /** Handle authorized device enable / disable / revoke_all / configure / status mutations. */
  handleAuth(mutation: FollowUpAuthMutation, actor: AgentActor): Promise<FollowUpAuthReceipt> {
    return handleAuth(this.#facade, mutation, actor)
  }

  /**
   * Unified persisted "Take over all scheduled tasks" / "Stop all schedule follow-up" mutation shared
   * by both the Settings page and SA main chat. Never touches ordinary sessions or native schedule
   * enabled/trigger/target settings, and strictly enforces per-user ownership and workspace scope.
   */
  setAdoptAllSchedules(
    enabled: boolean,
    actor: AgentActor,
    options: { deliveryPolicy?: FollowUpDeliveryPolicy } = {},
  ): Promise<AdoptAllSchedulesResult> {
    return setAdoptAllSchedules(this.#facade, enabled, actor, options)
  }

  subscribeSchedule(params: SubscribeScheduleParams): Promise<FollowUpSourceRecord> {
    return subscribeSchedule(this.#facade, params)
  }

  listSources(userId: string, workspaceId: SuperWorkspaceId, actor: AgentActor): Promise<FollowUpSourcesResponse> {
    return listSources(this.#facade, userId, workspaceId, actor)
  }

  updateSource(request: FollowUpSourceUpdateRequest, actor: AgentActor): Promise<FollowUpSourceRecord> {
    return updateSource(this.#facade, request, actor)
  }

  getScheduleRun(userId: string, workspaceId: string, scheduleId: string, runId: string): Promise<FollowUpRunRecord | undefined> {
    return getScheduleRun(this.#facade, userId, workspaceId, scheduleId, runId)
  }

  listRuns(params: {
    userId: string
    workspaceId?: string
    sourceKind?: FollowUpSourceKind
    sourceId?: string
    cursor?: { createdAt: string; id: string }
    limit?: number
  }): Promise<FollowUpRunsPage> {
    return listRuns(this.#facade, params)
  }

  archiveRun(
    params: { workspaceId: string; runRecordId: string; archived: boolean },
    actor: AgentActor,
  ): Promise<FollowUpRunRecord> {
    return archiveRun(this.#facade, params, actor)
  }

  #triggerScheduleDrain(): void {
    this.#drain.trigger()
  }

  /**
   * Two-store commit consumer:
   * 1. Reads unacknowledged private events from ScheduledTasks.
   * 2. Commits run records, source updates, and main-chat deliveries into SQLite.
   * 3. ONLY acknowledges events in ScheduledTasks after SQLite commits succeed.
   */
  drainScheduleEvents(): Promise<void> {
    return this.#drain.drain()
  }

  async #runBoundedTriage<T>(userId: string, workspaceId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (!this.#consumerEnabled || !this.isTakeoverActive(userId)) {
      return undefined
    }
    const key = `${userId}\0${workspaceId}`
    const prior = this.#workspaceTriage.get(key)
    if (prior) await prior.promise.catch(() => {})
    if (this.#stop.signal.aborted || !this.#consumerEnabled || !this.isTakeoverActive(userId)) return undefined
    if (this.#deps.isInteractiveBusy?.(userId, workspaceId)) {
      await new Promise(resolve => setTimeout(resolve, 25))
      if (this.#stop.signal.aborted || !this.#consumerEnabled || !this.isTakeoverActive(userId)) return undefined
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([this.#stop.signal, controller.signal])
    let result: T | undefined
    const promise = (async () => {
      result = await work(signal)
    })()
    this.#workspaceTriage.set(key, { controller, promise })
    try { await promise } finally {
      if (this.#workspaceTriage.get(key)?.controller === controller) this.#workspaceTriage.delete(key)
    }
    return result
  }

  #enqueueSessionWork(sessionId: string, work: () => Promise<void>): Promise<void> {
    const prior = this.#sessionQueues.get(sessionId) ?? Promise.resolve()
    const next = prior.catch(() => {}).then(async () => {
      if (this.#stop.signal.aborted || !this.#consumerEnabled) return
      await work()
    })
    const tracked = next.finally(() => {
      if (this.#sessionQueues.get(sessionId) === tracked) this.#sessionQueues.delete(sessionId)
    })
    this.#sessionQueues.set(sessionId, tracked)
    return this.#track(tracked)
  }

  #onAgentEvent(event: AgentEvent): void {
    this.#sessionLastSeq.set(event.sessionId, event.seq)
    if (event.kind !== "command") {
      this.#sessionLastActivityAt.set(event.sessionId, this.#now().getTime())
    }
    if (this.#stop.signal.aborted || !this.#consumerEnabled) return
    // Ignore streaming token chunks and command audit noise; wake only on meaningful state transitions.
    if (event.kind === "acp" || event.kind === "command") return
    void this.#enqueueSessionWork(event.sessionId, async () => {
      await handleOrdinarySessionEvent(this.#ctx, event)
    })
  }

  async #reconcileSubscribedSessions(): Promise<void> {
    if (!this.#consumerEnabled) return
    const sources = this.#deps.followUpStore.listSources().filter(src => src.sourceKind === "session" && src.state.enabled && !src.state.pausedReason)
    for (const src of sources) {
      if (!this.isTakeoverActive(src.userId)) continue
      try {
        const snapshot = await this.#deps.agents.journal.read(src.sourceId)
        const resolved = await this.#resolveSessionWorkspace(src.userId, snapshot)
        if (!resolved) {
          clearSessionPendingRequests(this.#ctx, src.userId, src.workspaceId, src.sourceId)
          continue
        }
        let effectiveWorkspaceId = src.workspaceId
        if (resolved !== src.workspaceId) {
          await migrateSessionSourceWorkspace(this.#ctx, src.userId, src.workspaceId, resolved, src.sourceId, snapshot, src.state)
          effectiveWorkspaceId = resolved
        }
        await processSubscribedSession(this.#ctx, src.userId, effectiveWorkspaceId, src.sourceId, snapshot)
      } catch (error) {
        if (classifyJournalReadError(error) === "not_found") {
          clearSessionPendingRequests(this.#ctx, src.userId, src.workspaceId, src.sourceId)
        }
      }
    }
    // Also restore pending approval/question cards for active scheduled runs across restarts.
    const activeScheduleSessions = new Set<string>()
    for (const task of this.#deps.schedules?.snapshot() ?? []) {
      for (const run of task.runs) {
        if ((run.state === "running" || run.state === "claimed") && run.sessionId) {
          activeScheduleSessions.add(run.sessionId)
        }
      }
    }
    for (const sessionId of activeScheduleSessions) {
      await syncScheduleSessionRequests(this.#ctx, sessionId)
    }
  }
}
