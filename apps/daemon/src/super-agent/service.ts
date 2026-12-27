import type { AgentActor, AgentSessionRecord } from "@deskfleet/protocol/agent"
import { isValidAccentSlot, type SuperHistory, type SuperMachineSummary, type SuperSnapshot, type SuperWorkspaceId, type SuperWorkspaceSummary } from "@deskfleet/protocol/super-agent"
import type { FollowUpAuthReceipt, FollowUpRunsPage, FollowUpSourceRecord, FollowUpSourcesResponse, SuperFeedbackProcessResult, SuperFeedbackPush, SuperFeedbackSubscribeResult, SuperWorkerReportReceipt } from "@deskfleet/protocol/super-agent"
import { projectWorkers } from "./history.ts"
import { leaveArchivedTicket, ticketLifecycle } from "./archive.ts"
import { backfillRoomTicketAccents, releaseTicketAccentOccupancy, restoreTicketAccentOccupancy, roomNeedsTicketAccentBackfill, syncRoomAccentOccupancy } from "./accent.ts"
import { parseSuperFeedbackSubscribe } from "./feedback-helpers.ts"
import { handleWorkerFeedbackReport, observeLiveWorkerAcpEvent, observeLiveWorkerPreview } from "./feedback-service.ts"
import { knownWorkspace, SuperAgentRuntime, type SuperAgentDependencies } from "./service-runtime.ts"
import { SuperDispatchLifecycle } from "./dispatch-lifecycle.ts"
import { SuperRouteScheduler } from "./route-scheduler.ts"
import { handleSuperRequest, type SuperHandlerContext, type SuperUserActor } from "./service-handlers.ts"
import { observeUserState, roomFor } from "./state.ts"

export type { SuperUserState } from "./state.ts"
export type { SuperFollowUpHost } from "./service-runtime.ts"

/** A personal front desk inside an existing authenticated machine registration. Workers retain their normal lifecycle. */
export class SuperAgentService {
  readonly #rt: SuperAgentRuntime
  readonly #lifecycle: SuperDispatchLifecycle
  readonly #routes: SuperRouteScheduler
  readonly #handlers: SuperHandlerContext
  #unsubscribe?: () => void
  #unsubscribePreview?: () => void
  constructor(deps: SuperAgentDependencies) {
    this.#rt = new SuperAgentRuntime(deps)
    this.#lifecycle = new SuperDispatchLifecycle(this.#rt)
    this.#routes = new SuperRouteScheduler(this.#rt, this.#lifecycle)
    this.#handlers = { rt: this.#rt, lifecycle: this.#lifecycle, routes: this.#routes }
  }

  get feedbackEnabled(): boolean {
    return this.#rt.feedbackEnabled
  }
  feedbackMetrics() { return this.#rt.feedback.metrics() }
  notifySnapshotDirty(userId: string, workspaceId: SuperWorkspaceId, sourceMessageId?: string) {
    this.#rt.feedback.notifySnapshotDirty(userId, workspaceId, sourceMessageId)
  }
  isSaWorkerSession(sessionId: string, creationOperationId?: string): boolean {
    if (this.#rt.watchers.has(sessionId)) return true
    for (const uid of this.#rt.deps.store.users()) {
      const state = this.#rt.deps.store.get(uid)
      if (!state) continue
      if (state.rooms.some(r => r.tickets.some(t => t.sessionId === sessionId))) return true
      if (creationOperationId && state.intents.some(i => i.createId === creationOperationId && i.phase !== "withdrawn")) return true
    }
    return false
  }
  async subscribeFeedback(value: unknown, actor: AgentActor, push: (event: SuperFeedbackPush) => void): Promise<{ initial: SuperFeedbackSubscribeResult; unsubscribe: () => void }> {
    if (this.#rt.stop.signal.aborted) throw new Error("Workspace agent is stopping")
    if (!this.#rt.feedbackEnabled) throw new Error("Reply feedback is unavailable on this host")
    if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and device are required")
    const parsed = parseSuperFeedbackSubscribe(value)
    if (parsed.workspaceId !== null) knownWorkspace(await this.#rt.deps.workspaces(actor.userId), parsed.workspaceId)
    return this.#rt.feedback.subscribe(actor.userId, parsed.workspaceId, parsed, push)
  }
  async reportFromWorker(sessionId: string, value: unknown, actor: AgentActor): Promise<SuperWorkerReportReceipt> {
    if (this.#rt.stop.signal.aborted) throw new Error("Workspace agent is stopping")
    const workers = await projectWorkers(this.#rt.deps, actor.userId ?? "")
    return handleWorkerFeedbackReport({ sessionId, value, actor, workers, getState: uid => this.#rt.deps.store.get(uid), transaction: (uid, edit) => this.#rt.transaction(uid, edit), hub: this.#rt.feedback, attribution: this.#rt.attribution })
  }
  /** True while a foreground interactive user message is actively routing in this workspace. */
  isInteractiveBusy(userId: string, workspaceId: SuperWorkspaceId): boolean {
    const room = this.#rt.deps.store.get(userId)?.rooms.find(r => r.workspaceId === workspaceId)
    if (!room) return false
    return room.messages.some(m => m.role === "user" && m.state === "routing" && this.#rt.routes.has(JSON.stringify([userId, m.id])))
  }

  /** Inspect SA delegation context for a Worker session (used by MCP schedule bridge to avoid duplicate creates). */
  workerDelegationForSession(sessionId: string): { userId: string; workspaceId: SuperWorkspaceId; sourceMessageId: string; hasNativeScheduleId?: string } | undefined {
    for (const uid of this.#rt.deps.store.users()) {
      const state = this.#rt.deps.store.get(uid)
      if (!state) continue
      const intent = state.intents.findLast(item => item.sessionId === sessionId)
      if (!intent) continue
      const room = state.rooms.find(r => r.workspaceId === intent.roomId)
      const nativeSchedule = room?.messages.findLast(m => m.sourceMessageId === intent.messageId && m.provenance?.origin === "schedule_receipt" && m.provenance.scheduleId)
      return {
        userId: uid,
        workspaceId: intent.roomId,
        sourceMessageId: intent.messageId,
        ...(nativeSchedule?.provenance?.scheduleId ? { hasNativeScheduleId: nativeSchedule.provenance.scheduleId } : {}),
      }
    }
    return undefined
  }
  async init() {
    this.#unsubscribe = this.#rt.deps.agents.onEvent(event => {
      if (event.kind === "command") return
      this.#rt.attribution.observeEvent(event)
      if (event.kind === "acp") {
        const watchers = this.#rt.watchers.get(event.sessionId)
        if (!watchers?.size) return
        for (const uid of observeLiveWorkerAcpEvent({ event, watchers, sessions: this.#rt.workerSessions, getState: id => observeUserState(this.#rt.deps.store, id), hub: this.#rt.feedback, attribution: this.#rt.attribution })) this.#lifecycle.replay(uid, event.sessionId)
        return
      }
      if (event.kind === "turn" || event.kind === "input") this.#lifecycle.reconcileFeedback(event.sessionId)
      if (event.kind === "session") {
        const session = event.payload as AgentSessionRecord
        const previous = this.#rt.workerSessions.get(session.id)
        this.#rt.workerSessions.set(session.id, session)
        if (session.archiveState !== "active" && previous?.archiveState !== session.archiveState) {
          const becameInactive = previous?.archiveState === "active"
          for (const uid of this.#rt.watchers.get(session.id) ?? []) this.#rt.track(this.#rt.transaction(uid, state => {
            const changedRooms: SuperWorkspaceId[] = []
            for (const room of state.rooms) {
              const ticket = room.tickets.find(item => item.sessionId === session.id)
              if (ticket) {
                if (becameInactive || session.archiveState === "archived") {
                  ticket.archivedAt = session.updatedAt
                }
                if (becameInactive) {
                  leaveArchivedTicket(state, room, ticket.id)
                  releaseTicketAccentOccupancy(room, ticket)
                }
                changedRooms.push(room.workspaceId)
              }
            }
            return changedRooms
          }).then(changedRooms => {
            for (const wid of changedRooms) this.#rt.feedback.notifySnapshotDirty(uid, wid)
          }))
        } else if (session.archiveState === "active" && previous && previous.archiveState !== "active") {
          for (const uid of this.#rt.watchers.get(session.id) ?? []) this.#rt.track(this.#rt.transaction(uid, state => {
            const changedRooms: SuperWorkspaceId[] = []
            for (const room of state.rooms) {
              const ticket = room.tickets.find(item => item.sessionId === session.id)
              if (ticket) {
                const hadArchivedAt = ticket.archivedAt !== undefined
                delete ticket.archivedAt
                if (restoreTicketAccentOccupancy(room, ticket) || hadArchivedAt) {
                  changedRooms.push(room.workspaceId)
                }
              }
            }
            return changedRooms
          }).then(changedRooms => {
            for (const wid of changedRooms) this.#rt.feedback.notifySnapshotDirty(uid, wid)
          }))
        }
      }
      for (const uid of this.#rt.watchers.get(event.sessionId) || []) this.#lifecycle.replay(uid, event.sessionId)
    })
    this.#unsubscribePreview = this.#rt.deps.agents.onPreview?.(preview => {
      const watchers = this.#rt.watchers.get(preview.sessionId)
      if (!watchers?.size) return
      observeLiveWorkerPreview({ preview, watchers, sessions: this.#rt.workerSessions, getState: id => observeUserState(this.#rt.deps.store, id), hub: this.#rt.feedback, attribution: this.#rt.attribution })
    })
    for (const session of await this.#rt.deps.agents.journal.list()) {
      if (!this.#rt.workerSessions.has(session.id)) this.#rt.workerSessions.set(session.id, session)
    }
    for (const uid of this.#rt.deps.store.users()) {
      let state = this.#rt.deps.store.get(uid)
      if (!state) continue
      // A Worker may have been archived or restored from the regular UI while this front desk was offline.
      const inactive = state.rooms.flatMap(room => room.tickets.filter(ticket => ticketLifecycle(ticket, this.#rt.workerSessions).archiveState
        && (room.focusTicketId === ticket.id || room.pendingQuestion?.ticketId === ticket.id || room.recentTicketIds.includes(ticket.id)
          || state!.intents.some(intent => intent.ticketId === ticket.id && !intent.stop && (intent.phase === "planned" || intent.phase === "working"))))
        .map(ticket => ({ workspaceId: room.workspaceId, ticketId: ticket.id })))
      const needsAccentSync = state.rooms.some(room =>
        roomNeedsTicketAccentBackfill(room)
        || room.tickets.some(ticket => {
          if (!isValidAccentSlot(ticket.accentSlot)) return false
          const archived = Boolean(ticketLifecycle(ticket, this.#rt.workerSessions).archiveState)
          return archived ? ticket.accentCounted !== false : ticket.accentCounted === false
        }))
      if (inactive.length || needsAccentSync) {
        await this.#rt.transaction(uid, saved => {
          for (const { workspaceId, ticketId } of inactive) leaveArchivedTicket(saved, roomFor(saved, workspaceId), ticketId)
          for (const room of saved.rooms) {
            backfillRoomTicketAccents(room, this.#rt.workerSessions)
            syncRoomAccentOccupancy(room, this.#rt.workerSessions)
          }
        })
        state = this.#rt.deps.store.get(uid)!
      }
      for (const room of state.rooms) {
        for (const ticket of room.tickets) if (ticket.sessionId) {
          this.#rt.watch(uid, ticket.sessionId)
          if (ticketLifecycle(ticket, this.#rt.workerSessions).workerContext) this.#lifecycle.replay(uid, ticket.sessionId)
        }
        for (const ticket of room.tickets) if (ticket.objective && !ticket.archiveState) this.#lifecycle.advanceObjective(uid, room.workspaceId, ticket.id)
        for (const message of room.messages) if (message.role === "user" && message.state === "routing") this.#routes.scheduleRoute(uid, room.workspaceId, message.id)
      }
      for (const intent of state.intents) {
        if (intent.stop) {
          if (intent.stop.state === "stopping") this.#rt.scheduleStopTimeout(uid, intent)
          if (intent.stop.state === "stopping" || intent.stop.state === "unconfirmed") this.#lifecycle.scheduleStop(uid, intent)
          continue
        }
        if (intent.phase === "planned" || intent.phase === "working") this.#lifecycle.scheduleDispatch(uid, intent)
        if (intent.phase === "uncertain") this.#rt.track(this.#lifecycle.reconcile(uid, intent))
      }
    }
  }
  async close() {
    this.#rt.stop.abort()
    for (const timer of this.#rt.stopTimers.values()) clearTimeout(timer)
    this.#rt.stopTimers.clear()
    this.#unsubscribe?.(); this.#unsubscribePreview?.(); this.#rt.feedback.close(); this.#rt.attribution.clear()
    while (this.#rt.live.size) await Promise.allSettled([...this.#rt.live])
  }


  handle(method: "_deskfleet/super-agent/summary", value: unknown, actor: AgentActor): Promise<SuperMachineSummary>
  handle(method: "_deskfleet/super-agent/markRead", value: unknown, actor: AgentActor): Promise<SuperWorkspaceSummary>
  handle(method: "_deskfleet/super-agent/history", value: unknown, actor: AgentActor): Promise<SuperHistory>
  handle(method: "_deskfleet/super-agent/followUpAuth", value: unknown, actor: AgentActor): Promise<FollowUpAuthReceipt>
  handle(method: "_deskfleet/super-agent/followUpSources", value: unknown, actor: AgentActor): Promise<FollowUpSourcesResponse>
  handle(method: "_deskfleet/super-agent/followUpUpdateSource", value: unknown, actor: AgentActor): Promise<FollowUpSourceRecord>
  handle(method: "_deskfleet/super-agent/followUpRuns", value: unknown, actor: AgentActor): Promise<FollowUpRunsPage>
  handle(method: "_deskfleet/super-agent/feedbackProcess", value: unknown, actor: AgentActor): Promise<SuperFeedbackProcessResult>
  handle(method: string, value: unknown, actor: AgentActor): Promise<SuperSnapshot>
  async handle(method: string, value: unknown, actor: AgentActor): Promise<SuperSnapshot | SuperMachineSummary | SuperWorkspaceSummary | SuperHistory | FollowUpAuthReceipt | FollowUpSourcesResponse | FollowUpSourceRecord | FollowUpRunsPage | SuperFeedbackProcessResult> {
    if (this.#rt.stop.signal.aborted) throw new Error("Workspace agent is stopping")
    if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and device are required")
    return handleSuperRequest(this.#handlers, method, value, actor as SuperUserActor)
  }
}
