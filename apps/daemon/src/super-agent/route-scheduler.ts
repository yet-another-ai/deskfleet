import { aborted } from "node:util"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { archivedTicketError, type SuperHistorySource, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { parseWorkerReference } from "@deskfleet/client/worker-reference"
import { selectJournalReport, readReportPage } from "./report-journal.ts"
import { projectWorkers } from "./history.ts"
import { effectiveCoordinatorProfile } from "./profiles.ts"
import { previewSuperAttachments } from "./attachments.ts"
import { selectedReferences, workspaceReferenceEvidence } from "./mentions.ts"
import { HistoricalSessionUnavailable, inspectHistoricalWorker, resolveWorkerTarget } from "./target.ts"
import { createSuperEvidence, superHistoryExcerpt } from "./evidence.ts"
import { attachedKeys, frontendContext, ticketOfQuote, routeSuperMessage } from "./router.ts"
import { bumpVisibleSeq, errorText, missingCoordinatorProvider, roomFor, superTaskText, type SuperRoom } from "./state.ts"
import { activeTurn, readWorkerRuntime, readWorkerSession } from "./worker.ts"
import { routeWorkerCommand } from "./command.ts"
import { questionAssignment, submitWorkerAnswer } from "./worker-question.ts"
import { executeSuperScheduleAction, type ScheduleCommandHost, type ScheduleExecutionResult } from "./schedule.ts"
import { inspectScheduleRunsWithEvidence } from "./schedule-evidence.ts"
import { persistRoomFeedbackItem } from "./feedback.ts"
import { createCoordinatorPublicPublisher } from "./feedback-service.ts"
import { applyRouteDecision, type RouteApplyContext } from "./route-apply.ts"
import { knownWorkspace, type ActiveRoute, type SuperAgentRuntime } from "./service-runtime.ts"

/**
 * Coordinator routing for user messages in the `routing` state: one queue per
 * workspace gathers context and evidence, asks the coordinator, and applies its decision.
 */
export class SuperRouteScheduler {
  readonly #rt: SuperAgentRuntime
  readonly #applyContext: RouteApplyContext
  constructor(runtime: SuperAgentRuntime, lifecycle: RouteApplyContext["lifecycle"]) {
    this.#rt = runtime
    this.#applyContext = { rt: runtime, lifecycle, scheduleRoute: (uid, workspaceId, messageId) => this.scheduleRoute(uid, workspaceId, messageId) }
  }

  scheduleRoute(uid: string, workspaceId: SuperWorkspaceId, messageId: string) {
    this.#rt.queue(JSON.stringify(["route", uid, workspaceId]), async () => {
      const room = this.#rt.room(uid, workspaceId)
      const message = room.messages.find(item => item.id === messageId)
      if (message?.state !== "routing" || !message.actor) return
      const revision = message.revision
      const key = JSON.stringify([uid, messageId])
      const controller = new AbortController()
      const route: ActiveRoute = { controller, revision, phase: "processing" }
      this.#rt.routes.set(key, route)
      const signal = AbortSignal.any([this.#rt.stop.signal, controller.signal])
      const historySources: SuperHistorySource[] = []
      let measurement: SuperRoom["coordinatorMeasurement"]
      let routeFailed = false
      try {
        this.#rt.checkTicketTarget(room, message.correctedTicketId ?? ticketOfQuote(room, room.messages.find(item => item.id === message.replyTo), message.replyTo))
        const actor = await this.#rt.deps.authorize(message.actor)
        const workers = await projectWorkers(this.#rt.deps, uid)
        const workspaces = await this.#rt.deps.workspaces(uid)
        if (workspaceId !== null) knownWorkspace(workspaces, workspaceId)
        if (message.command) {
          const providers = this.#rt.deps.providers()
          route.phase = "matchingTicket"
          const decision = await routeWorkerCommand(workers, actor, room, message, message.command, providers)
          if (!signal.aborted) await applyRouteDecision(this.#applyContext, uid, workspaceId, messageId, revision, decision, actor, workspaces, providers, new Map(), new Map(), [])
          return
        }
        const reference = parseWorkerReference(superTaskText(message))
        if (reference) {
          const prompt = reference.text || (attachedKeys(room, message).length ? "Review the attached material." : "")
          if (!prompt) throw new Error("Add a task after the worker ID or attach a file.")
          const quoted = room.messages.find(item => item.id === message.replyTo)
          const providers = this.#rt.deps.providers()
          route.phase = "matchingTicket"
          const { decision, historicalWorkspace } = await resolveWorkerTarget({
            target: reference.target, prompt, actor, providers, registration: this.#rt.deps.registration?.(), workers: workers, room,
            projects: workspaces, workspaces: workspaceId === null ? await this.#rt.deps.workspaces(uid, true) : workspaces,
            quotedTicketId: ticketOfQuote(room, quoted), correctedTicketId: message.correctedTicketId, quoteText: quoted?.text,
          })
          const historical = new Map<string, AgentSessionRecord>()
          const sessionId = reference.target.sessionId
          if (historicalWorkspace) historical.set(sessionId, await inspectHistoricalWorker(workers, sessionId, historicalWorkspace, actor))
          if (!signal.aborted) await applyRouteDecision(this.#applyContext, uid, workspaceId, messageId, revision, decision, actor, workspaces,
            providers, historical, new Map(), [], undefined, { sessionId, prompt })
          return
        }
        const history = workspaceId === null ? [] : (await workers.journal.list()).filter(item => item.workspaceId === workspaceId)
        const providers = this.#rt.deps.providers()
        const scheduleHost = this.#rt.deps.schedules
        const routeSchedules = scheduleHost
          ? scheduleHost.listSchedules()
              .filter(task => workspaceId === null || task.workspaceId === workspaceId)
              .map(task => {
                const sub = scheduleHost.getScheduleSubscription?.(uid, task.workspaceId, task.id)
                const active = task.runs.find(r => r.state === "running" || r.state === "claimed")
                const followUpStatus = sub?.awaitingAuthorization
                  ? "awaiting_authorization" as const
                  : sub?.enabled
                    ? "active" as const
                    : sub
                      ? "paused" as const
                      : "not_subscribed" as const
                return {
                  id: task.id, title: task.title, workspaceId: task.workspaceId, enabled: task.enabled,
                  trigger: task.trigger, targetKind: (task.target.kind === "existing" ? "existing" : task.target.context) as "worktree" | "directory" | "existing",
                  ...(task.target.kind === "existing" ? { sessionId: task.target.sessionId } : {}),
                  ...(task.nextRunAt ? { nextRunAt: task.nextRunAt } : {}),
                  followUpStatus,
                  ...(sub ? { followUpEnabled: sub.enabled, deliveryPolicy: sub.deliveryPolicy } : {}),
                  ...(active ? { activeRun: { runId: active.id, state: active.state as "claimed" | "running", startedAt: active.startedAt, ...(active.sessionId ? { sessionId: active.sessionId } : {}) } } : {}),
                  ...(task.lastRun ? {
                    lastRunState: task.lastRun.state,
                    lastRun: {
                      runId: task.lastRun.id, state: task.lastRun.state, startedAt: task.lastRun.startedAt,
                      ...(task.lastRun.finishedAt ? { finishedAt: task.lastRun.finishedAt } : {}),
                      ...(task.lastRun.sessionId ? { sessionId: task.lastRun.sessionId } : {}),
                      ...(task.lastRun.error ? { error: task.lastRun.error } : {}),
                    },
                  } : {}),
                }
              })
          : undefined
        const followUpCtx = this.#rt.deps.followUp
          ? (() => {
              const summary = this.#rt.deps.followUp!.authSummary(uid, workspaceId)
              return {
                authorized: summary.authorized,
                adoptAllSchedules: summary.takeoverAllSessions === true,
                pendingAuthScheduleCount: summary.pendingAuthScheduleCount ?? 0,
              }
            })()
          : undefined
        const reportSelection = message.correctedTicketId ? undefined : await selectJournalReport(workers.journal, uid, room, message)
        const context = frontendContext(room, message, workspaces, providers, history, routeSchedules, followUpCtx, reportSelection)
        context.workerQuestions = room.tickets.flatMap(ticket => {
          if (!ticket.sessionId || ticket.archiveState || ticket.status === "stopped" || context.quote?.ticketId && context.quote.ticketId !== ticket.id) return []
          const pending = this.#rt.pendingRequests.get(JSON.stringify([uid, ticket.sessionId]))
          return pending?.ticketId === ticket.id ? pending.questions : []
        })
        const keys = attachedKeys(room, message)
        const references = selectedReferences(message.mentions)
        if (keys.length || references.length) {
          route.phase = "readingContext"
          if (keys.length && !this.#rt.deps.attachments) throw new Error("Stored workspace attachments are unavailable")
          const files = keys.length ? await this.#rt.deps.attachments!.load(uid, keys) : []
          const { evidence, files: selectedFiles } = await workspaceReferenceEvidence(workers, actor, room, references, historySources)
          context.attachments = await previewSuperAttachments([...files, ...evidence], selectedFiles)
          route.phase = "processing"
        }
        const state = this.#rt.deps.store.get(uid)
        const front = this.#rt.coordinator(uid, state, providers)
        if (!front) throw new Error(missingCoordinatorProvider)
        context.coordinator = front.id
        const overrides = this.#rt.coordinatorOverrides(uid, state, front.id, providers)
        context.coordinatorSelection = effectiveCoordinatorProfile(front.template ?? front.id, overrides,
          await this.#rt.deps.coordinatorOptions(front.id, overrides.model))
        const evidence = createSuperEvidence({
          listRoots: async id => knownWorkspace(await this.#rt.deps.workspaces(uid), id).roots,
          listSessionRoots: async sessionId => {
            const catalog = await this.#rt.deps.historyCatalog?.()
            if (!catalog) throw new Error("Catalog unavailable")
            const tree = catalog.workspaces.flatMap(w => w.worktrees).find(wt => wt.sessionId === sessionId)
              ?? catalog.sessions.find(wt => wt.sessionId === sessionId)
            if (!tree?.directories.length) throw new Error("Session worktree unavailable")
            return tree.directories.map(d => d.path)
          },
          readGitBranches: async id => {
            knownWorkspace(await this.#rt.deps.workspaces(uid), id)
            return JSON.stringify(await workers.handle("_deskfleet/git/branches", { workspaceId: id }, actor))
          },
          readGitStatus: async (id, mode) => {
            const session = await readWorkerSession(workers.journal, id)
            const expected = workspaceId ?? room.tickets.find(t => t.sessionId === id)?.executionWorkspaceId
            if (!expected || session.workspaceId !== expected) throw new Error("Session is outside this workspace")
            return JSON.stringify(await workers.handle("_deskfleet/git/status", { sessionId: id, ...(mode ? { mode } : {}) }, actor))
          },
          readReport: async (id, offset) => {
            await this.#rt.deps.authorize(actor)
            return readReportPage(workers.journal, uid, this.#rt.room(uid, workspaceId), messageId, id, offset)
          },
          readTicket: async id => {
            const t = this.#rt.room(uid, workspaceId).tickets.find(t => t.id === id)
            if (!t) throw new Error("Unknown ticket")
            if (t.archiveState) throw new Error(archivedTicketError)
            const { title, scope, readOnly, latestAcceptance, summary, status, sessionId, lastEventSeq, historySources, referenceTicketId } = t
            return JSON.stringify({ title, scope, ...(readOnly ? { readOnly: true } : {}), latestAcceptance, summary, status, sessionId, lastEventSeq, historySources, referenceTicketId })
          },
          readHistory: async (id, after) => {
            const session = await readWorkerSession(workers.journal, id)
            const expected = workspaceId
              ?? room.tickets.find(t => t.sessionId === id)?.executionWorkspaceId
              ?? scheduleHost?.listSchedules().find(t =>
                (t.target.kind === "existing" && t.target.sessionId === id) || t.runs.some(r => r.sessionId === id))?.workspaceId
            if (!expected || session.workspaceId !== expected) throw new Error("Session is outside this workspace")
            const end = BigInt(session.lastEventSeq)
            const from = after ?? (end > 100n ? end - 100n : 0n).toString()
            if (!/^\d+$/u.test(from)) throw new Error("Invalid history cursor")
            const page = await workers.journal.history(id, from, 100)
            const excerpt = superHistoryExcerpt(page)
            const shown = JSON.parse(excerpt) as { nextAfterSeq?: string; messages: unknown[] }
            if (shown.messages.length && shown.nextAfterSeq) historySources.push({ sessionId: id, afterSeq: from, throughSeq: shown.nextAfterSeq })
            return excerpt
          },
          readSchedule: scheduleHost ? async id => {
            const task = scheduleHost.listSchedules().find(item => item.id === id && (workspaceId === null || item.workspaceId === workspaceId))
            if (!task) throw new Error("Schedule is outside this workspace")
            const sub = scheduleHost.getScheduleSubscription?.(uid, task.workspaceId, task.id)
            const persisted = await scheduleHost.listScheduleRuns?.(uid, task.workspaceId, task.id, 10) ?? []
            const recentRuns = await inspectScheduleRunsWithEvidence({
              userId: uid, task, persistedRuns: persisted, journal: workers.journal, limit: 3,
            })
            const activeRun = recentRuns.find(r => r.evidenceStatus === "in_progress")
            return JSON.stringify({ ...task, followUp: sub, ...(activeRun ? { activeRun } : {}), recentRuns })
          } : undefined,
          readScheduleRuns: scheduleHost ? async (id, limit, runId) => {
            const task = scheduleHost.listSchedules().find(item => item.id === id && (workspaceId === null || item.workspaceId === workspaceId))
            if (!task) throw new Error("Schedule is outside this workspace")
            const sub = scheduleHost.getScheduleSubscription?.(uid, task.workspaceId, task.id)
            let persisted: Awaited<ReturnType<NonNullable<ScheduleCommandHost["listScheduleRuns"]>>>
            if (runId && scheduleHost.getScheduleRun) {
              const exact = await scheduleHost.getScheduleRun(uid, task.workspaceId, task.id, runId)
              persisted = exact ? [exact] : []
            } else {
              persisted = await scheduleHost.listScheduleRuns?.(uid, task.workspaceId, task.id, runId ? 200 : Math.max(limit ?? 10, 10)) ?? []
            }
            const runs = await inspectScheduleRunsWithEvidence({
              userId: uid, task, persistedRuns: persisted, journal: workers.journal, runId, limit: runId ? 1 : (limit ?? 5),
            })
            return JSON.stringify({
              scheduleId: task.id,
              title: task.title,
              followUp: sub,
              runs,
              ...(runId && !runs.length ? { notFoundRunId: runId } : {}),
            })
          } : undefined,
        })
        const coordinator = context.coordinator
        const selection = context.coordinatorSelection ?? {}
        signal.throwIfAborted()
        const onPublicMessage = createCoordinatorPublicPublisher({
          uid, workspaceId, sourceMessageId: messageId, revision: revision ?? 0, signal, hub: this.#rt.feedback, track: job => this.#rt.track(job),
          persistItem: async item => {
            if (signal.aborted) return
            await this.#rt.transaction(uid, saved => {
              const liveRoom = roomFor(saved, workspaceId), liveSource = liveRoom.messages.find(entry => entry.id === messageId && entry.role === "user")
              if (liveSource?.state === "routing" && (liveSource.revision ?? 0) === (revision ?? 0)) persistRoomFeedbackItem(liveRoom, item)
            })
          },
        })
        const routing = (this.#rt.deps.route || routeSuperMessage)(context, {
          evidence, model: this.#rt.deps.coordinatorModel(coordinator), signal, onUsage: usage => { measurement = { coordinator, selection, usage } },
          onPhase: phase => { route.phase = phase; this.#rt.feedback.notifySnapshotDirty(uid, workspaceId, messageId) },
          onPublicMessage,
        })
        // A provider or an in-flight evidence read can finish after abort. Free this project's routing queue now.
        const decision = await Promise.race([routing, aborted(signal, controller).then(() => undefined)])
        if (!decision || signal.aborted) return
        if (decision.actions.every(action => action.kind === "answer" || action.kind === "clarify")) route.phase = "replying"
        const turnIds = new Map<string, string>(), legacy = new Map<string, AgentSessionRecord>()
        const scheduleResults = new Map<number, ScheduleExecutionResult>()
        for (const [index, action] of decision.actions.entries()) {
          if (action.kind === "answer_worker_question") {
            const authorized = await this.#rt.deps.authorize(actor)
            await submitWorkerAnswer(workers, () => questionAssignment(this.#rt.deps.store.get(uid), workspaceId, action.ticketId), action, authorized, messageId, signal)
          }
          if (action.kind === "schedule") {
            if (!scheduleHost) throw new Error("Scheduled tasks are unavailable on this machine")
            const outcome = await executeSuperScheduleAction({
              action, actionIndex: index, sourceMessageId: messageId, sourceRevision: revision ?? 0,
              sourceText: superTaskText(message), clientTimeZone: message.clientTimeZone, workspaceId, room,
              actor, workspaces, providers, workers, host: scheduleHost,
            })
            scheduleResults.set(index, outcome)
          }
          if (action.kind === "create" && action.sessionId) {
            if (!workspaceId) throw new Error("Historical worker is outside this workspace")
            const workspace = knownWorkspace(workspaces, workspaceId)
            legacy.set(action.sessionId, await inspectHistoricalWorker(workers, action.sessionId, workspace, actor))
          }
          if (action.kind === "stop" || action.kind === "continue" && action.delivery === "steer") {
            const ticket = room.tickets.find(item => item.id === action.ticketId)
            if (ticket?.objective || ticket?.objectiveId) continue
            if (!ticket?.sessionId) throw new Error("Ticket has no active worker to interrupt")
            const snapshot = await readWorkerRuntime(workers.journal, ticket.sessionId)
            if (snapshot.session.workspaceId !== ticket.executionWorkspaceId) throw new Error("Worker workspace changed")
            const active = snapshot.turns.findLast(activeTurn)
            if (!active) throw new HistoricalSessionUnavailable(ticket.sessionId, "The worker has no active turn to interrupt")
            turnIds.set(ticket.id, active.id)
          }
        }
        await applyRouteDecision(this.#applyContext, uid, room.workspaceId, messageId, revision, decision, actor, workspaces, providers, legacy, turnIds, historySources, measurement, undefined, scheduleResults, reportSelection)
      } catch (error) {
        if (signal.aborted) return
        routeFailed = await this.#rt.transaction(uid, state => {
          const failedRoom = roomFor(state, workspaceId)
          const current = failedRoom.messages.find(item => item.id === messageId)
          if (current?.state !== "routing" || current.revision !== revision) return false
          if (measurement) failedRoom.coordinatorMeasurement = measurement
          current.state = "failed"
          current.reason = errorText(error)
          current.retryable = true
          if (historySources.length) current.historySources = historySources
          if (error instanceof HistoricalSessionUnavailable) current.sessionId = error.sessionId
          bumpVisibleSeq(failedRoom, current)
          return true
        })
      } finally {
        this.#rt.routes.delete(key)
        if (routeFailed) this.#rt.feedback.notifySnapshotDirty(uid, workspaceId, messageId)
      }
    })
  }
}
