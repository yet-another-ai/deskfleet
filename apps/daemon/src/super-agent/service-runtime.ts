import type { CatalogSnapshot } from "@deskfleet/native"
import type { AgentActor, AgentSessionRecord } from "@deskfleet/protocol/agent"
import { isConfirmedStoppedTurn, type SuperCoordinatorOptions, type SuperCoordinatorPhase, type SuperWorkerRequest, type SuperWorkspace, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { archivedTicketError, type FollowUpAuthReceipt, type FollowUpRunRecord, type FollowUpRunsPage, type FollowUpSourceRecord, type FollowUpSourcesResponse } from "@deskfleet/protocol/super-agent"
import type { FollowUpAuthMutation, FollowUpAuthSummary, FollowUpSourceKind, FollowUpSourceUpdateRequest } from "@deskfleet/protocol/super-agent-follow-up"
import { resolveDefaultCoordinator, resolveDefaultExecutorProvider, type SessionDefaultsStore } from "../agent/session-defaults.ts"
import type { SuperAttachmentStore } from "./attachments.ts"
import type { SuperDecisionModel, routeSuperMessage } from "./router.ts"
import { emptyState, errorText, publicRoom, roomFor, STOP_UNCONFIRMED_MS, visibleStopState, type DispatchIntent, type SuperRoom, type SuperStateStore, type SuperUserState } from "./state.ts"
import type { SuperWorkers } from "./worker.ts"
import type { WorkerQuestion } from "./worker-question.ts"
import type { WorkerRegistration } from "./target.ts"
import type { ScheduleCommandHost } from "./schedule.ts"
import { roomWithArchives, ticketLifecycle } from "./archive.ts"
import { SuperFeedbackHub } from "./feedback.ts"
import { WorkerFeedbackAttribution } from "./feedback-attribution.ts"

export interface SuperFollowUpHost {
  pendingRequestsForWorkspace(userId: string, workspaceId: SuperWorkspaceId): (SuperWorkerRequest & { ticketId: string; sourceKind?: FollowUpSourceKind; sourceId?: string; sourceTitle?: string })[]
  authSummary(userId: string, workspaceId?: SuperWorkspaceId): FollowUpAuthSummary
  isTakeoverActive(userId: string): boolean
  syncWorkspaceTakeover(userId: string, workspaceId: SuperWorkspaceId): Promise<void>
  handleAuth(mutation: FollowUpAuthMutation, actor: AgentActor): Promise<FollowUpAuthReceipt>
  listSources(userId: string, workspaceId: SuperWorkspaceId, actor: AgentActor): Promise<FollowUpSourcesResponse>
  updateSource(update: FollowUpSourceUpdateRequest, actor: AgentActor): Promise<FollowUpSourceRecord>
  listRuns(params: { userId: string; workspaceId?: SuperWorkspaceId; sourceKind?: FollowUpSourceKind; sourceId?: string; cursor?: { createdAt: string; id: string }; limit?: number }): Promise<FollowUpRunsPage>
  archiveRun?(params: { workspaceId: string; runRecordId: string; archived: boolean }, actor: AgentActor): Promise<FollowUpRunRecord>
}

export interface SuperAgentDependencies {
  historyCatalog?: () => Promise<CatalogSnapshot>
  historyOwners?: (ids: string[]) => Promise<Record<string, AgentActor>>
  historyChanged?: () => void
  agents: SuperWorkers
  followUp?: SuperFollowUpHost
  schedules?: ScheduleCommandHost
  registration?: () => WorkerRegistration | undefined
  attachments?: SuperAttachmentStore
  defaultCoordinator?: string
  coordinatorOptions: (id: string, model?: string) => Promise<SuperCoordinatorOptions>
  coordinatorModel: (id: string) => SuperDecisionModel
  store: SuperStateStore
  sessionDefaults?: SessionDefaultsStore
  authorize: (actor: AgentActor) => Promise<AgentActor>
  workspaces: (userId: string, includeDefaultWorker?: boolean) => Promise<SuperWorkspace[]>
  providers: () => { id: string; name: string; template?: string }[]
  ensureDefaultWorkspace: (userId: string) => Promise<string>
  route?: typeof routeSuperMessage
  /** Feature/rollback toggle for real-time main-conversation feedback; defaults to enabled unless DESKFLEET_DISABLE_REPLY_FEEDBACK=1. */
  enableReplyFeedback?: boolean
  /** Override stop confirmation timeout before emitting snapshot_dirty for unconfirmed stops (default 15s). */
  stopUnconfirmedMs?: number
}

export interface ActiveRoute {
  controller: AbortController
  revision?: number
  phase: SuperCoordinatorPhase
}

export interface PendingWorkerRequests {
  ticketId: string
  requests: SuperWorkerRequest[]
  questions: WorkerQuestion[]
}

export function knownWorkspace(catalog: SuperWorkspace[], id: string): SuperWorkspace {
  const project = catalog.find(item => item.id === id)
  if (!project) throw new Error("Workspace not found in this registration")
  return project
}

export function bindWorker(room: SuperRoom, ticket: SuperRoom["tickets"][number], session: AgentSessionRecord) {
  if (ticket.sessionId && ticket.sessionId !== session.id) throw new Error("The ticket already has a different worker")
  ticket.sessionId = session.id
  if (ticket.objectiveId) {
    const assignment = room.tickets.find(t => t.id === ticket.objectiveId)?.objective?.assignments.find(a => a.ticketId === ticket.id)
    if (assignment) assignment.sessionId = session.id
  }
  ticket.lastEventSeq ??= session.lastEventSeq
  for (const message of room.messages) if (message.ticketId === ticket.id && !message.sessionId) message.sessionId = session.id
}

/**
 * Shared state and primitives of one workspace agent: durable-state transactions,
 * provider resolution, job queues, Worker watches, and stop-confirmation timers.
 */
export class SuperAgentRuntime {
  readonly deps: SuperAgentDependencies
  readonly queues = new Map<string, Promise<void>>()
  readonly live = new Set<Promise<void>>()
  readonly watchers = new Map<string, Set<string>>()
  readonly workerSessions = new Map<string, AgentSessionRecord>()
  readonly pendingRequests = new Map<string, PendingWorkerRequests>()
  readonly stop = new AbortController()
  readonly routes = new Map<string, ActiveRoute>()
  readonly stopTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly feedback = new SuperFeedbackHub()
  readonly attribution = new WorkerFeedbackAttribution()
  constructor(deps: SuperAgentDependencies) { this.deps = deps }

  get feedbackEnabled(): boolean {
    return this.deps.enableReplyFeedback ?? process.env.DESKFLEET_DISABLE_REPLY_FEEDBACK !== "1"
  }
  stopUnconfirmedMs(): number {
    return this.deps.stopUnconfirmedMs ?? STOP_UNCONFIRMED_MS
  }
  clearStopTimers(uid: string, intentId: string) {
    const prefix = JSON.stringify([uid, intentId]).slice(0, -1) + ","
    for (const [key, timer] of this.stopTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.stopTimers.delete(key)
      }
    }
  }
  scheduleStopTimeout(uid: string, intent: DispatchIntent) {
    if (this.stop.signal.aborted || !intent.stop || intent.stop.state !== "stopping") return
    const timeoutMs = this.stopUnconfirmedMs()
    const timerKey = JSON.stringify([uid, intent.id, intent.stop.cancelId])
    if (this.stopTimers.has(timerKey)) return
    const remaining = Math.max(0, intent.stop.requestedAt + timeoutMs + 1 - Date.now())
    const timer = setTimeout(() => {
      this.stopTimers.delete(timerKey)
      if (this.stop.signal.aborted) return
      const live = this.deps.store.get(uid)?.intents.find(item => item.id === intent.id)
      if (!live?.stop || live.stop.cancelId !== intent.stop!.cancelId) return
      if (visibleStopState(live.stop, timeoutMs) === "unconfirmed") {
        this.feedback.notifySnapshotDirty(uid, live.roomId, live.messageId)
      }
    }, remaining)
    timer.unref()
    this.stopTimers.set(timerKey, timer)
  }
  extraDelegatedCompletedSeqs(room: SuperRoom): Record<string, string> {
    const seqs: Record<string, string> = {}
    for (const ticket of room.tickets) {
      if (!ticket.sessionId || !ticket.lastDeliveredSeq) continue
      const existing = seqs[ticket.sessionId]
      if (!existing || BigInt(ticket.lastDeliveredSeq) > BigInt(existing)) seqs[ticket.sessionId] = ticket.lastDeliveredSeq
    }
    return seqs
  }
  workspacePendingRequests(uid: string, workspaceId: SuperWorkspaceId, room: SuperRoom) {
    const requests = room.tickets.flatMap(ticket => {
      const pending = !ticket.archiveState && ticket.sessionId && this.pendingRequests.get(JSON.stringify([uid, ticket.sessionId]))
      return pending && pending.ticketId === ticket.id ? pending.requests.map(request => ({ ...request, ticketId: ticket.id })) : []
    })
    if (this.deps.followUp) {
      const seen = new Set(requests.map(r => JSON.stringify([r.item.sessionId, r.kind, r.item.id])))
      for (const extra of this.deps.followUp.pendingRequestsForWorkspace(uid, workspaceId)) {
        const key = JSON.stringify([extra.item.sessionId, extra.kind, extra.item.id])
        if (!seen.has(key)) { seen.add(key); requests.push(extra) }
      }
    }
    return requests
  }

  storedDefaults(uid: string) {
    return this.deps.sessionDefaults?.getForUser(uid)
  }
  coordinator(uid: string, state: SuperUserState | undefined, configured = this.deps.providers()) {
    if (state?.coordinatorExplicit && state.coordinatorProviderId !== undefined) {
      return configured.find(provider => provider.id === state.coordinatorProviderId)
    }
    const stored = this.storedDefaults(uid)
    const configuredDefault = stored ? resolveDefaultCoordinator(stored, configured) : undefined
    if (configuredDefault) return configured.find(provider => provider.id === configuredDefault.provider.id)
    if (state?.coordinatorProviderId !== undefined) return configured.find(provider => provider.id === state.coordinatorProviderId)
    const preferred = configured.filter(provider => (provider.template ?? provider.id) === this.deps.defaultCoordinator)
    return preferred.length === 1 ? preferred[0] : configured.length === 1 ? configured[0] : undefined
  }
  coordinatorOverrides(uid: string, state: SuperUserState | undefined, coordinatorId: string, configured = this.deps.providers()) {
    if (state?.coordinatorExplicit) return state.coordinatorOverrides?.[coordinatorId] ?? {}
    const stored = this.storedDefaults(uid)
    const configuredDefault = stored ? resolveDefaultCoordinator(stored, configured) : undefined
    if (configuredDefault && configuredDefault.provider.id === coordinatorId) return configuredDefault.overrides
    return state?.coordinatorOverrides?.[coordinatorId] ?? {}
  }
  transaction<R>(uid: string, edit: (state: SuperUserState) => R) {
    return this.deps.store.update(uid, () => ({ ...emptyState(), coordinatorProviderId: this.coordinator(uid, undefined)?.id }), edit)
  }
  defaultExecutorProvider(uid: string) {
    const configured = this.deps.providers()
    const stored = this.storedDefaults(uid)
    return (stored && resolveDefaultExecutorProvider(stored, configured)) || configured[0]?.id || ""
  }
  room(uid: string, workspaceId: SuperWorkspaceId) {
    const room = this.deps.store.get(uid)?.rooms.find(room => room.workspaceId === workspaceId)
      ?? roomFor(emptyState(), workspaceId, this.defaultExecutorProvider(uid))
    return roomWithArchives(room, this.workerSessions)
  }
  defaultProvider(uid: string, room: SuperRoom) {
    const configured = this.deps.providers()
    if (room.explicitProvider) {
      return configured.find(p => p.id === room.provider)?.id || this.defaultExecutorProvider(uid)
    }
    const stored = this.storedDefaults(uid)
    const preferred = stored ? resolveDefaultExecutorProvider(stored, configured) : undefined
    return preferred || configured.find(p => p.id === room.provider)?.id || configured[0]?.id || ""
  }

  track(job: Promise<void>) {
    this.live.add(job)
    void job.catch(error => console.error("Workspace agent:", errorText(error))).finally(() => this.live.delete(job))
  }
  queue(key: string, fn: () => Promise<void>) {
    const next = (this.queues.get(key) || Promise.resolve()).catch(() => {}).then(async () => { if (!this.stop.signal.aborted) await fn() })
    this.queues.set(key, next)
    this.track(next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key) }))
  }
  watch(uid: string, sessionId: string) {
    const users = this.watchers.get(sessionId) || new Set<string>()
    users.add(uid); this.watchers.set(sessionId, users)
  }

  checkTicketTarget(room: SuperRoom, id: string | undefined) {
    const ticket = id && room.tickets.find(item => item.id === id)
    if (ticket && (ticketLifecycle(ticket, this.workerSessions).archiveState || ticket.objectiveId && room.tickets.find(t => t.id === ticket.objectiveId)?.archiveState)) throw new Error(archivedTicketError)
  }

  isConfirmedStoppedTurn(room: SuperRoom, intents: DispatchIntent[], sourceMessageId: string): boolean {
    const relevantIntents = intents.filter(intent => intent.roomId === room.workspaceId && intent.messageId === sourceMessageId && intent.operation !== "stop")
    for (const intent of relevantIntents) {
      if (intent.stop) {
        const stopState = visibleStopState(intent.stop, this.stopUnconfirmedMs())
        if (stopState === "stopping" || stopState === "unconfirmed" || stopState === "finished") return false
      } else if (intent.phase === "planned" || intent.phase === "working" || intent.phase === "uncertain") {
        return false
      }
    }
    const pub = publicRoom(roomWithArchives(room, this.workerSessions), undefined, "", intents, undefined, this.stopUnconfirmedMs())
    return isConfirmedStoppedTurn(pub.messages, pub.tickets, sourceMessageId)
  }
}
