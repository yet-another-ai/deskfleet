import { isDeepStrictEqual } from "node:util"
import type { AgentTurn } from "@deskfleet/protocol/agent"
import type { SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { advanceObjective, observeObjectiveResult, objectiveDispatchFailed, recoverObjectiveDispatch, reviewOwnerEvidence, applyOwnerDecision, parseOwnerDecision, type OwnerDecision, type ObjectiveOwner } from "./objective.ts"
import { objectiveReportTail } from "./report-journal.ts"
import { projectWorkers } from "./history.ts"
import { effectiveCoordinatorProfile } from "./profiles.ts"
import { executeGit, GitPolicyError } from "../git/execution.ts"
import { inspectHistoricalWorker } from "./target.ts"
import { bumpVisibleSeq, errorText, missingCoordinatorProvider, missingWorkerProvider, note, observeUserState, roomFor, type DispatchIntent, type SuperRoom } from "./state.ts"
import { activeTurn, deliverSuperIntent, inspectDispatchRetryOutcome, ownedPendingRequests, projectSuperEvents, resolveWorkingIntentInputs, syncTicketSnapshotStatus, type SuperEventProjectionFeedback } from "./worker.ts"
import { answerFromAssignment, questionAssignment, submitWorkerAnswer, workerQuestion, workerQuestionOwner, type WorkerQuestion } from "./worker-question.ts"
import { observeWorkerInputs, stopWorkspaceDispatch, withdrawDispatch } from "./stop.ts"
import { ticketLifecycle } from "./archive.ts"
import { persistRoomProcessBranch } from "./feedback.ts"
import { publishProjectedWorkerFeedback, reconcilePendingWorkerFeedback } from "./feedback-service.ts"
import { bindWorker, knownWorkspace, type SuperAgentRuntime } from "./service-runtime.ts"

/**
 * Worker dispatch and stop lifecycle: delivers planned intents, confirms stops,
 * reconciles uncertain deliveries, advances objectives, and replays Worker journals.
 */
export class SuperDispatchLifecycle {
  readonly #rt: SuperAgentRuntime
  readonly #replays = new Map<string, { dirty: boolean }>()
  /** Forms that already received a settled automatic attempt (answered or left with the user). Failures stay out so a later replay can retry. */
  readonly #settledWorkerAnswers = new Set<string>()
  readonly #inflightWorkerAnswers = new Set<string>()
  readonly #failedReplays = new Set<string>()
  constructor(runtime: SuperAgentRuntime) { this.#rt = runtime }

  replayFailed(uid: string, sessionId: string): boolean {
    return this.#failedReplays.has(JSON.stringify([uid, sessionId]))
  }

  reconcileFeedback(sessionId: string, filterUid?: string) {
    for (const uid of reconcilePendingWorkerFeedback({ sessionId, filterUid, sessions: this.#rt.workerSessions, getState: id => observeUserState(this.#rt.deps.store, id), hub: this.#rt.feedback, attribution: this.#rt.attribution })) this.replay(uid, sessionId)
  }

  /** Reconcile previously unknown delivery only from durable evidence. This method cannot send work. */
  async reconcile(uid: string, intent: DispatchIntent) {
    const workers = await projectWorkers(this.#rt.deps, uid)
    const inspection = await inspectDispatchRetryOutcome(workers, intent, uid).catch(() => undefined)
    if (!inspection || inspection.outcome === "unconfirmed") return
    const confirmed = inspection.outcome === "delivered"
    const rejected = inspection.outcome === "retry"
    const reconciled = await this.#rt.transaction(uid, state => {
      const live = state.intents.find(item => item.id === intent.id)
      if (live?.phase !== "uncertain") return false
      const room = roomFor(state, intent.roomId)
      const ticket = room.tickets.find(item => item.id === intent.ticketId)
      const original = room.messages.find(item => item.id === intent.messageId)
      if (inspection.session && ticket && !live.sessionId) {
        if (!this.#rt.workerSessions.has(inspection.session.id)) this.#rt.workerSessions.set(inspection.session.id, inspection.session)
        bindWorker(room, ticket, inspection.session)
        live.sessionId = inspection.session.id
        live.workspaceId = inspection.session.workspaceId
        ticket.executionWorkspaceId = inspection.session.workspaceId
      }
      live.phase = rejected ? "failed" : "sent"
      live.error = rejected ? inspection.error || "The original worker operation was rejected." : undefined
      if (confirmed) live.inputId = inspection.inputId
      if (ticket && rejected) objectiveDispatchFailed(room, ticket, live)
      if (ticket && confirmed) recoverObjectiveDispatch(room, ticket, live)
      if (original) {
        original.state = rejected ? "failed" : "assigned"
        original.reason = live.error || "The worker journal confirmed receipt."
        if (rejected) bumpVisibleSeq(room, original)
      }
      const snapshot = inspection.snapshot
      if (ticket && ticket.status === "blocked" && !rejected && snapshot) {
        if (snapshot.turns.some(activeTurn)) ticket.status = "working"
        else if (snapshot.inputs.some(i => i.state === "pending" || i.state === "dispatching")) ticket.status = "queued"
        else if (snapshot.turns.at(-1)?.state === "completed") delete ticket.status
        if ([...snapshot.permissions, ...snapshot.elicitations].some(req => req.state === "pending")) ticket.status = "attention"
      }
      note(room, live.error || "The worker journal confirmed the original delivery.", { kind: "delivery", role: "worker", ticketId: intent.ticketId, sessionId: live.sessionId, sourceMessageId: intent.messageId })
      return true
    })
    if (reconciled) {
      const objectiveId = this.#rt.room(uid, intent.roomId).tickets.find(t => t.id === intent.ticketId)?.objectiveId
      if (objectiveId) this.advanceObjective(uid, intent.roomId, objectiveId)
      if (inspection.session) this.#rt.watch(uid, inspection.session.id)
      this.#rt.feedback.notifySnapshotDirty(uid, intent.roomId, intent.messageId)
    }
  }

  scheduleStop(uid: string, intent: DispatchIntent) {
    // A create/submit already on the wire must save its receipt before resolving this request.
    this.#rt.queue(JSON.stringify(["dispatch", uid, intent.ticketId]), async () => {
      const live = this.#rt.deps.store.get(uid)?.intents.find(item => item.id === intent.id)
      if (!live?.stop || !["stopping", "unconfirmed"].includes(live.stop.state)) return
      const result = await projectWorkers(this.#rt.deps, uid)
        .then(workers => stopWorkspaceDispatch(workers, live, this.#rt.deps.authorize))
        .catch(() => ({ state: "unconfirmed" as const, snapshot: undefined, undelivered: false }))
      if (result.state === live.stop.state && (!result.snapshot || !observeWorkerInputs([live], result.snapshot))) {
        if (live.stop.state === "stopping") this.#rt.scheduleStopTimeout(uid, live)
        return
      }
      const outcome = await this.#rt.transaction(uid, state => {
        const saved = state.intents.find(item => item.id === live.id)
        if (!saved?.stop || saved.stop.cancelId !== live.stop!.cancelId) return undefined
        saved.stop.state = result.state
        const room = roomFor(state, saved.roomId)
        const ticket = room.tickets.find(item => item.id === saved.ticketId)
        if (!saved.sessionId && ticket && result.snapshot) {
          if (!this.#rt.workerSessions.has(result.snapshot.session.id)) this.#rt.workerSessions.set(result.snapshot.session.id, result.snapshot.session)
          bindWorker(room, ticket, result.snapshot.session)
          saved.sessionId = result.snapshot.session.id
          ticket.executionWorkspaceId = saved.workspaceId
        }
        if (result.undelivered) withdrawDispatch(state, room, saved, result.snapshot)
        if (result.snapshot) {
          observeWorkerInputs(state.intents, result.snapshot)
          if (result.state === "stopped" && ticket?.status === "queued" && BigInt(ticket.lastEventSeq ?? "0") <= BigInt(result.snapshot.session.lastEventSeq) &&
            !result.snapshot.turns.some(activeTurn) && !result.snapshot.inputs.some(i => i.state === "pending" || i.state === "dispatching") &&
            !state.intents.some(i => i.ticketId === saved.ticketId && !i.stop && (i.phase === "planned" || i.phase === "working"))) {
            ticket.status = "stopped"
            if (room.pendingQuestion?.ticketId === ticket.id) room.pendingQuestion = undefined
          }
        }
        return { roomId: saved.roomId, messageId: saved.messageId, stopState: saved.stop.state }
      })
      if (outcome) {
        if (outcome.stopState === "stopping") this.#rt.scheduleStopTimeout(uid, live)
        else this.#rt.clearStopTimers(uid, live.id)
        this.#rt.feedback.notifySnapshotDirty(uid, outcome.roomId, outcome.messageId)
      }
      if (!live.sessionId && result.snapshot) {
        this.#rt.watch(uid, result.snapshot.session.id)
        this.replay(uid, result.snapshot.session.id)
      }
    })
  }

  scheduleDispatch(uid: string, intent: DispatchIntent) {
    this.#rt.queue(JSON.stringify(["dispatch", uid, intent.ticketId]), async () => {
      const current = () => this.#rt.deps.store.get(uid)?.intents.find(item => item.id === intent.id)
      for (const prior of this.#rt.deps.store.get(uid)?.intents ?? []) {
        if (prior.ticketId === intent.ticketId && prior.phase === "uncertain") await this.reconcile(uid, prior)
      }
      // The predecessor may have created this Ticket's Session after this intent was enqueued.
      const precheckDirty = await this.#rt.transaction(uid, state => {
        const live = state.intents.find(i => i.id === intent.id)
        const room = roomFor(state, intent.roomId)
        const ticket = room.tickets.find(item => item.id === intent.ticketId)
        if (!live || !ticket || live.phase !== "planned") return false
        const parent = ticket.objectiveId ? room.tickets.find(t => t.id === ticket.objectiveId) : undefined
        const assignment = parent?.objective?.assignments.find(a => a.ticketId === ticket.id)
        if (ticketLifecycle(ticket, this.#rt.workerSessions).archiveState || parent?.archiveState || assignment && assignment.intentId !== live.id) {
          withdrawDispatch(state, room, live)
          return true
        }
        const earlier = state.intents.slice(0, state.intents.indexOf(live)).find(i => i.ticketId === ticket.id && i.phase === "uncertain")
        if (earlier && live.operation !== "stop") {
          live.phase = "failed"; live.error = "A previous worker operation has no confirmed outcome. Inspect the original session before sending more work."
          const source = room.messages.find(m => m.id === live.messageId)
          if (source) {
            source.state = "failed"; source.reason = live.error
            bumpVisibleSeq(room, source)
          }
          ticket.status = "blocked"; ticket.summary = live.error
          note(room, live.error, { kind: "delivery", role: "worker", ticketId: ticket.id, sourceMessageId: live.messageId })
          return true
        }
        if (!live.sessionId && ticket.sessionId) live.sessionId = ticket.sessionId
        return false
      })
      if (precheckDirty) this.#rt.feedback.notifySnapshotDirty(uid, intent.roomId, intent.messageId)
      const workers = await projectWorkers(this.#rt.deps, uid)
      await deliverSuperIntent({
        workers, current, authorize: this.#rt.deps.authorize, suspended: () => this.#rt.stop.signal.aborted,
        autoApproveNewWorker: () => this.#rt.room(uid, intent.roomId).workerAutoApprove,
        inspectHistory: async (sessionId, authority) => {
          const workspace = knownWorkspace(await this.#rt.deps.workspaces(uid, intent.roomId === null), intent.workspaceId || intent.roomId || "")
          await inspectHistoricalWorker(workers, sessionId, workspace, authority)
        },
        workspace: async () => {
          const selected = current()
          if (!selected || !selected.sessionId && !this.#rt.deps.providers().some(item => item.id === selected.provider)) throw new Error(missingWorkerProvider)
          if (this.#rt.stop.signal.aborted) throw new Error("Workspace agent is stopping")
          const id = intent.roomId || await this.#rt.deps.ensureDefaultWorkspace(uid)
          const workspace = knownWorkspace(await this.#rt.deps.workspaces(uid, intent.roomId === null), id)
          if (selected.workspaceId && selected.workspaceId !== workspace.id) throw new Error("The ticket's execution workspace has changed")
          if (selected.context || selected.sessionId) return { id, context: selected.context || "directory" }
          const gitRoots = await Promise.all(workspace.roots.map(async path => {
            try { await executeGit(["-C", path, "rev-parse", "--verify", "HEAD^{commit}"]); return true }
            catch (error) { if (error instanceof GitPolicyError) throw error; return false }
          }))
          return { id, context: gitRoots.length && gitRoots.every(Boolean) ? "worktree" : "directory" }
        },
        loadAttachments: async keys => {
          if (!this.#rt.deps.attachments) throw new Error("Stored workspace attachments are unavailable")
          return this.#rt.deps.attachments.load(uid, keys)
        },
        checkpoint: async (patch, bound) => {
          await this.#rt.transaction(uid, state => {
            const saved = state.intents.find(item => item.id === intent.id)
            // Archiving can cross a native submit. Its confirmed receipt still belongs in the transcript.
            if (!saved || saved.phase === "withdrawn" && (saved.stop || patch.phase !== "sent" || !saved.sessionId)) throw new Error("Dispatch has been withdrawn")
            Object.assign(saved, patch)
            const room = roomFor(state, saved.roomId)
            const ticket = room.tickets.find(item => item.id === saved.ticketId)!
            if (saved.workspaceId) ticket.executionWorkspaceId = saved.workspaceId
            if (patch.provider && ticket.sessionId === saved.sessionId) ticket.provider = patch.provider
            if (bound) {
              if (!this.#rt.workerSessions.has(bound.id)) this.#rt.workerSessions.set(bound.id, bound)
              bindWorker(room, ticket, bound)
            }
            if (saved.inputId && saved.sessionId) {
              const original = room.messages.find(m => m.id === saved.messageId && m.ticketId === saved.ticketId)
              if (original) original.inputId = saved.inputId
              const sourceMsg = original ?? room.messages.find(m => m.id === saved.messageId && m.role === "user")
              persistRoomProcessBranch(room, saved.messageId, sourceMsg?.revision ?? 0, {
                ticketId: saved.ticketId, sessionId: saved.sessionId, inputId: saved.inputId,
                ...(saved.deliveredTurnId ? { turnId: saved.deliveredTurnId } : {}), activityCount: 0,
              })
              for (const report of room.messages) {
                if (report.role !== "worker" || report.sessionId !== saved.sessionId || report.inputId !== saved.inputId) continue
                report.sourceMessageId = saved.messageId
                if (original && report.turnId) original.turnId = report.turnId
              }
            }
            if (saved.phase === "failed" && ticket.objectiveId) objectiveDispatchFailed(room, ticket, saved)
            if (saved.phase === "failed" || saved.phase === "uncertain") {
              const original = room.messages.find(msg => msg.id === saved.messageId)
              if (original) {
                original.state = saved.phase; original.reason = saved.error
                bumpVisibleSeq(room, original)
              }
              ticket.status = "blocked"; ticket.summary = saved.error || "Dispatch failed"
              note(room, ticket.summary, { kind: "delivery", role: "worker", ticketId: ticket.id, sessionId: ticket.sessionId, sourceMessageId: saved.messageId })
            }
          })
          if (patch.phase === "failed" || patch.phase === "uncertain" || patch.phase === "sent" || bound || patch.inputId) {
            this.#rt.feedback.notifySnapshotDirty(uid, intent.roomId, intent.messageId)
          }
          if (bound) this.#rt.watch(uid, bound.id)
          const reconciledSessionId = patch.sessionId ?? bound?.id ?? current()?.sessionId
          if (reconciledSessionId) this.reconcileFeedback(reconciledSessionId, uid)
        },
      })
      const saved = current()
      const parentId = this.#rt.room(uid, intent.roomId).tickets.find(t => t.id === intent.ticketId)?.objectiveId
      if (parentId && saved?.phase === "failed") this.advanceObjective(uid, intent.roomId, parentId)
      if (saved?.sessionId) this.replay(uid, saved.sessionId)
    })
  }

  advanceObjective(uid: string, workspaceId: SuperWorkspaceId, parentId: string) {
    this.#rt.queue(JSON.stringify(["objective", uid, workspaceId, parentId]), async () => {
      const plan = await this.#rt.transaction(uid, state => {
        const room = roomFor(state, workspaceId)
        const parent = room.tickets.find(t => t.id === parentId) as ObjectiveOwner | undefined
        if (!parent?.objective || parent.archiveState) return undefined
        const actor = room.messages.find(m => m.id === parent.objective.sourceMessageId)?.actor
        if (!actor) return undefined
        const intents = advanceObjective(state, room, parent, actor)
        return { intents, parent, actor }
      })
      if (!plan || this.#rt.stop.signal.aborted) return
      this.#rt.feedback.notifySnapshotDirty(uid, workspaceId)
      for (const intent of plan.intents) this.scheduleDispatch(uid, intent)
      const { parent } = plan
      const decisionId = parent.objective.decisionId
      if (parent.objective.state !== "awaiting_owner" || !decisionId) return
      let decision: OwnerDecision
      try {
        await this.#rt.deps.authorize(plan.actor)
        const state = this.#rt.deps.store.get(uid)
        const coordinator = this.#rt.coordinator(uid, state)
        if (!coordinator) throw new Error(missingCoordinatorProvider)
        const overrides = this.#rt.coordinatorOverrides(uid, state, coordinator.id)
        const opts = await this.#rt.deps.coordinatorOptions(coordinator.id, overrides.model)
        const selection = effectiveCoordinatorProfile(coordinator.template ?? coordinator.id, overrides, opts)
        const raw = await this.#rt.deps.coordinatorModel(coordinator.id)(reviewOwnerEvidence(parent), this.#rt.stop.signal, [], { selection })
        decision = parseOwnerDecision(raw)
        if (decision.disposition === "revise" && !parent.objective.assignments.some(a => a.key === decision.assignmentKey && a.role !== "verify")) throw new Error("The owner did not specify which assignment needs revision")
      } catch (error) {
        if (this.#rt.stop.signal.aborted) return
        decision = { disposition: "blocked" as const, text: errorText(error) }
      }
      if (this.#rt.stop.signal.aborted) return
      const revised = await this.#rt.transaction(uid, state => {
        const room = roomFor(state, workspaceId)
        const live = room.tickets.find(t => t.id === parentId) as ObjectiveOwner | undefined
        if (!live?.objective) return false
        applyOwnerDecision(room, live, decisionId, decision)
        return live.objective.state === "working"
      })
      this.#rt.feedback.notifySnapshotDirty(uid, workspaceId)
      if (revised) this.advanceObjective(uid, workspaceId, parentId)
    })
  }

  /**
   * `answered` / `skipped` settle the form. `unavailable` keeps it unsettled so a
   * later replay can try again once the coordinator or source actor is ready.
   * A later user message that already owns this ticket is a deliberate skip:
   * chat routing answers the form, and retrying here would loop forever.
   */
  async #answerFromAssignment(uid: string, room: SuperRoom, question: WorkerQuestion, parent: DispatchIntent): Promise<"answered" | "skipped" | "unavailable"> {
    const source = room.messages.find(m => m.id === parent.messageId && m.role === "user" && m.state !== "stopped")
    if (!source?.actor) return "unavailable"
    const state = this.#rt.deps.store.get(uid)
    const coordinator = this.#rt.coordinator(uid, state)
    if (!coordinator) return "unavailable"
    const live = () => questionAssignment(this.#rt.deps.store.get(uid), room.workspaceId, question.ticketId, source.id)
    if (!live().ticket) return "skipped"
    const actor = await this.#rt.deps.authorize(source.actor)
    const overrides = this.#rt.coordinatorOverrides(uid, state, coordinator.id, this.#rt.deps.providers())
    const selection = effectiveCoordinatorProfile(coordinator.template ?? coordinator.id, overrides,
      await this.#rt.deps.coordinatorOptions(coordinator.id, overrides.model))
    const answer = await answerFromAssignment(this.#rt.deps.coordinatorModel(coordinator.id), selection, question, parent.prompt, this.#rt.stop.signal)
    if (!answer) return "skipped"
    if (!live().ticket) return "skipped"
    const workers = await projectWorkers(this.#rt.deps, uid)
    const authorized = await this.#rt.deps.authorize(actor)
    await submitWorkerAnswer(workers, live, answer, authorized, source.id, this.#rt.stop.signal)
    return "answered"
  }

  replay(uid: string, sessionId: string) {
    if (this.#rt.stop.signal.aborted) return
    const key = JSON.stringify([uid, sessionId])
    const prior = this.#replays.get(key)
    if (prior) { prior.dirty = true; return }
    const slot = { dirty: true }
    this.#replays.set(key, slot)
    this.#rt.track((async () => {
      try {
        do {
          slot.dirty = false
          const state = this.#rt.deps.store.get(uid)
          for (const prior of state?.intents ?? []) if (prior.sessionId === sessionId && prior.phase === "uncertain") await this.reconcile(uid, prior)
          const room = state?.rooms.find(r => r.tickets.some(t => t.sessionId === sessionId))
          const bound = room?.tickets.find(t => t.sessionId === sessionId)
          if (!room || !bound) { this.#rt.pendingRequests.delete(key); return }
          const snapshot = await (await projectWorkers(this.#rt.deps, uid)).journal.read(sessionId)
          if (snapshot.session.workspaceId !== bound.executionWorkspaceId) { this.#rt.pendingRequests.delete(key); return }
          this.#rt.attribution.observeSnapshot(snapshot)
          const resolvedInputs = await resolveWorkingIntentInputs(state?.intents ?? [], sessionId, snapshot, this.#rt.deps.agents.journal)
          const prevPending = this.#rt.pendingRequests.get(key)
          const requests = ownedPendingRequests(bound, snapshot, state?.intents ?? [])
          const assignedQuestions = requests.flatMap(req => {
            const question = workerQuestion(bound.id, req)
            const parent = question && workerQuestionOwner(bound, snapshot, state?.intents ?? [], question.elicitationId)
            return question && parent ? [{ question, parent }] : []
          })
          const nextPending = requests.length && snapshot.session.archiveState === "active" && snapshot.session.lifecycle === "ready"
            ? { ticketId: bound.id, requests, questions: assignedQuestions.map(item => item.question) }
            : undefined
          const pendingChanged = !isDeepStrictEqual(prevPending, nextPending)
          if (nextPending) this.#rt.pendingRequests.set(key, nextPending)
          else this.#rt.pendingRequests.delete(key)
          const liveForms = new Set(assignedQuestions.map(item => JSON.stringify([uid, sessionId, item.question.elicitationId])))
          for (const settled of this.#settledWorkerAnswers) {
            const [settledUid, settledSession] = JSON.parse(settled) as [string, string, string]
            if (settledUid === uid && settledSession === sessionId && !liveForms.has(settled)) this.#settledWorkerAnswers.delete(settled)
          }
          for (const { question, parent } of assignedQuestions) {
            const formKey = JSON.stringify([uid, sessionId, question.elicitationId])
            if (this.#settledWorkerAnswers.has(formKey) || this.#inflightWorkerAnswers.has(formKey)) continue
            this.#inflightWorkerAnswers.add(formKey)
            this.#rt.track((async () => {
              try {
                const outcome = await this.#answerFromAssignment(uid, room, question, parent)
                if (outcome !== "unavailable") this.#settledWorkerAnswers.add(formKey)
              } finally {
                this.#inflightWorkerAnswers.delete(formKey)
              }
            })())
          }
          let from = bound.lastEventSeq || "0"
          const through = BigInt(snapshot.session.lastEventSeq)
          let notifiedInLoop = false
          let pageHadTerminal = false
          while (!this.#rt.stop.signal.aborted && BigInt(from) < through) {
            // Events can arrive between reading the snapshot and fetching its history.
            // Apply later events with their own snapshot so an older running turn cannot mask completion.
            const events = await this.#rt.deps.agents.journal.history(sessionId, from, 200)
            const page = events.filter(event => BigInt(event.seq) <= through)
            if (page.length < events.length) slot.dirty = true
            if (!page.length || BigInt(page.at(-1)!.seq) <= BigInt(from)) break
            if (bound.objectiveId && page.some(e => e.kind === "turn" && !activeTurn(e.payload as AgentTurn))) pageHadTerminal = true
            let projectedFeedback: SuperEventProjectionFeedback | undefined
            await this.#rt.transaction(uid, state => {
              const liveRoom = roomFor(state, room.workspaceId)
              const ticket = liveRoom.tickets.find(t => t.id === bound.id && t.sessionId === sessionId)
              if (ticket) {
                for (const [intentId, matchedInputId] of resolvedInputs) {
                  const liveIntent = state.intents.find(i => i.id === intentId && !i.inputId)
                  if (liveIntent) liveIntent.inputId = matchedInputId
                }
                ticket.provider = snapshot.session.provider
                observeWorkerInputs(state.intents, snapshot)
                projectSuperEvents(liveRoom, ticket, page, snapshot, state.intents, feedback => { projectedFeedback = feedback })
                syncTicketSnapshotStatus(ticket, snapshot, state.intents)
              }
            })
            publishProjectedWorkerFeedback({ uid, workspaceId: room.workspaceId, room: this.#rt.room(uid, room.workspaceId), projected: projectedFeedback, hub: this.#rt.feedback })
            notifiedInLoop = true
            from = page.at(-1)!.seq
          }
          // A fast turn can finish while the input receipt is still being committed.
          // Its terminal event is already consumed when that commit requests the next replay.
          const last = snapshot.turns.at(-1)
          const pending = snapshot.inputs.some(i => i.state === "pending" || i.state === "dispatching")
          const observed = this.#rt.room(uid, room.workspaceId).tickets.find(t => t.id === bound.id)
          let tailDirty = false
          if (last && !activeTurn(last) && !pending && observed?.status === "queued" && from === snapshot.session.lastEventSeq) {
            const settled = await this.#rt.transaction(uid, current => {
              const r = roomFor(current, room.workspaceId)
              const t = r.tickets.find(t => t.id === bound.id)
              if (!t || t.status !== "queued" || t.lastEventSeq !== from || current.intents.some(i => i.ticketId === t.id && (i.phase === "planned" || i.phase === "working"))) return false
              if (r.messages.some(m => m.workerEvent === "result" && m.sessionId === sessionId && m.turnId === last.id)) {
                t.status = last.state === "completed" ? undefined : last.state === "cancelled" ? "stopped" : "blocked"
                if (t.status === "stopped" && r.pendingQuestion?.ticketId === t.id) r.pendingQuestion = undefined
                return true
              }
              return false
            })
            if (settled) tailDirty = true
          }
          if (bound.objectiveId && (pageHadTerminal || room.messages.some(m => m.sessionId === sessionId && m.workerEvent === "result" && !m.objectiveAttempt))) {
            const original = await objectiveReportTail(this.#rt.deps.agents.journal, uid, this.#rt.room(uid, room.workspaceId), bound,
              snapshot, state?.intents ?? [], resolvedInputs, actor => this.#rt.deps.authorize(actor))
            const changed = await this.#rt.transaction(uid, state => {
              const liveRoom = roomFor(state, room.workspaceId)
              const ticket = liveRoom.tickets.find(t => t.id === bound.id)
              if (!ticket) return
              for (const [intentId, inputId] of resolvedInputs) {
                const intent = state.intents.find(i => i.id === intentId)
                if (intent && !intent.inputId) intent.inputId = inputId
              }
              return observeObjectiveResult(state, liveRoom, ticket, snapshot, original)
            })
            if (changed) this.advanceObjective(uid, room.workspaceId, bound.objectiveId)
          }
          const intents = this.#rt.deps.store.get(uid)?.intents ?? []
          // A fast steer can be delivered before the front desk checkpoints its input receipt.
          if (observeWorkerInputs(intents, snapshot)) {
            const inputsChanged = await this.#rt.transaction(uid, current => observeWorkerInputs(current.intents, snapshot))
            if (inputsChanged) tailDirty = true
          }
          if (tailDirty || (pendingChanged && !notifiedInLoop)) {
            this.#rt.feedback.notifySnapshotDirty(uid, room.workspaceId)
          }
          this.reconcileFeedback(sessionId, uid)
          for (const intent of intents) {
            if (intent.sessionId === sessionId && (intent.stop?.state === "stopping" || intent.stop?.state === "unconfirmed")) this.scheduleStop(uid, intent)
          }
        } while (slot.dirty && !this.#rt.stop.signal.aborted)
        this.#failedReplays.delete(key)
      } catch (error) {
        this.#rt.pendingRequests.delete(key)
        this.#failedReplays.add(key)
        throw error
      } finally { this.#replays.delete(key) }
    })())
  }
}
