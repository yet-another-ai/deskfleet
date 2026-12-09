import { randomUUID } from "node:crypto"
import type { AgentActor, AgentSessionRecord } from "@deskfleet/protocol/agent"
import { composerSkillText } from "@deskfleet/protocol/composer-reference"
import { superMessageText as text, superWorkerCommandName, type SuperHistorySource, type SuperWorkspace, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import type { SuperFeedbackItem } from "@deskfleet/protocol/super-agent"
import { createObjective, continueObjectiveAssignment, reviseObjective } from "./objective.ts"
import { resolveReportReference, visibleReports, type ReportSelection } from "./report-reference.ts"
import { selectedReferences, selectedSkills } from "./mentions.ts"
import { allowsStoppedResume, attachedKeys, quotedAttachmentSource, stoppedTicketContinuationError, ticketOfQuote, type SuperRouteResult } from "./router.ts"
import { bumpVisibleSeq, effectiveWorkerSelection, note, roomFor, superTaskText, userFocus, type DispatchIntent, type SuperRoom } from "./state.ts"
import { HANDOFF_EVIDENCE_MAX_TOTAL_CHARS, READ_ONLY_INVESTIGATION_BOUNDARY } from "./evidence-handoff.ts"
import { requestWorkspaceStop } from "./stop.ts"
import { allocateTicketAccent } from "./accent.ts"
import { appendMessageTicketLinks, resolveCreateDiscussionLinks } from "./message-links.ts"
import type { ScheduleExecutionResult } from "./schedule.ts"
import { recordAppliedRouteFeedback } from "./feedback-service.ts"
import type { SuperDispatchLifecycle } from "./dispatch-lifecycle.ts"
import { knownWorkspace, type SuperAgentDependencies, type SuperAgentRuntime } from "./service-runtime.ts"

export interface RouteApplyContext {
  rt: SuperAgentRuntime
  lifecycle: Pick<SuperDispatchLifecycle, "advanceObjective" | "scheduleStop" | "scheduleDispatch">
  scheduleRoute: (uid: string, workspaceId: SuperWorkspaceId, messageId: string) => void
}

/**
 * Commit a coordinator decision for one routed user message: tickets, objectives,
 * handoffs, schedule notices, and Worker dispatch intents. Follow-up work is scheduled after the commit.
 */
export async function applyRouteDecision(ctx: RouteApplyContext, uid: string, workspaceId: SuperWorkspaceId, messageId: string, revision: number | undefined, decision: SuperRouteResult,
  actor: AgentActor, catalog: SuperWorkspace[], providers: ReturnType<SuperAgentDependencies["providers"]>,
  historical: Map<string, AgentSessionRecord>, turns: Map<string, string>, historySources: SuperHistorySource[], measurement?: SuperRoom["coordinatorMeasurement"], direct?: { sessionId: string; prompt: string }, scheduleResults?: Map<number, ScheduleExecutionResult>, preparedSelection?: ReportSelection) {
  const { rt, lifecycle } = ctx
  const next = await rt.transaction(uid, state => {
    const room = roomFor(state, workspaceId)
    const source = room.messages.find(message => message.id === messageId)
    const schedule: { objectives: string[]; stops: DispatchIntent[]; intents: DispatchIntent[]; handoff?: { workspaceId: string; messageId: string }; feedbackItems: SuperFeedbackItem[] } = { objectives: [], stops: [], intents: [], feedbackItems: [] }
    if (source?.state !== "routing" || source.revision !== revision) return schedule
    rt.checkTicketTarget(room, source.correctedTicketId ?? ticketOfQuote(room, room.messages.find(item => item.id === source.replyTo), source.replyTo))
    if (measurement) room.coordinatorMeasurement = measurement
    if (!decision.actions.length) throw new Error("The front desk could not determine a response")
    const cited = !source.correctedTicketId ? preparedSelection ?? resolveReportReference(room, source) : undefined
    if (cited?.report && !visibleReports(room, source.id).some(m => m.id === cited.report!.messageId)) throw new Error("Report unavailable")
    const readReports = decision.collectedEvidence?.flatMap(item => item.request.kind === "report" && !item.result.startsWith("Evidence unavailable") ? [item.request.messageId] : []) ?? []
    source.sourceReportId = cited?.report?.messageId ?? readReports.at(-1)
    source.historySources = historySources.length ? historySources : undefined
    const chosen = new Set<string>()
    const split = decision.actions.filter(action => ["create", "continue", "stop"].includes(action.kind)).length > 1
    let question: SuperRoom["pendingQuestion"]
    for (const [actionIndex, action] of decision.actions.entries()) {
      if (action.kind === "objective" || action.kind === "revise_objective") {
        if (decision.actions.length !== 1) throw new Error("Manage one objective at a time")
        const parent = action.kind === "objective" ? createObjective(room, source, action, rt.defaultProvider(uid, room)) : reviseObjective(room, action, source)
        allocateTicketAccent(room, parent, rt.workerSessions)
        chosen.add(parent.id)
        schedule.objectives.push(parent.id)
        continue
      }
      if (action.kind === "continue") {
        const target = room.tickets.find(t => t.id === action.ticketId)
        if (target?.objective) throw new Error("Select an assignment to continue, or revise the objective's criteria")
        if (target?.objectiveId) {
          const prompt = cited?.report && cited.excerpt ? `${action.prompt}\n\nQuoted report ${cited.report.messageId}:\n${cited.excerpt}` : action.prompt
          const parent = continueObjectiveAssignment(room, target, prompt, action.resumeStopped)
          schedule.objectives.push(parent.id)
          chosen.add(parent.id)
          continue
        }
      }
      if (action.kind === "stop") {
        const target = room.tickets.find(t => t.id === action.ticketId)
        const parent = target?.objectiveId ? room.tickets.find(t => t.id === target.objectiveId) : target
        if (parent?.objective) {
          const request = room.messages.find(m => m.id === parent.objective!.sourceMessageId)!
          const stopped = requestWorkspaceStop(state, { workspaceId, messageId: request.id, revision: request.revision ?? 0, ticketId: action.ticketId }, actor)
          schedule.stops.push(...stopped.intents)
          chosen.add(parent.id)
          continue
        }
      }
      if (action.kind === "schedule") {
        const outcome = scheduleResults?.get(actionIndex)
        if (!outcome) throw new Error("Missing schedule execution outcome")
        if (outcome.handoffWorkspaceId && workspaceId === null && !source.sourceMessageId) {
          const target = knownWorkspace(catalog, outcome.handoffWorkspaceId)
          const destination = roomFor(state, target.id, rt.defaultExecutorProvider(uid))
          const id = randomUUID()
          note(destination, superTaskText(source), { id, role: "user", ...((source.adhdEnabled || destination.adhdEnabled) && { adhdEnabled: true }), sourceMessageId: source.id, sourceWorkspaceId: workspaceId, actor, revision: 0, state: "routing", ...(source.clientTimeZone ? { clientTimeZone: source.clientTimeZone } : {}) })
          source.targetWorkspaceId = target.id; source.state = "transferred"; source.reason = decision.reason
          const handoffNotice = note(room, outcome.text, { sourceMessageId: source.id, targetWorkspaceId: target.id })
          bumpVisibleSeq(room, handoffNotice)
          schedule.handoff = { workspaceId: target.id, messageId: id }
          return schedule
        }
        const schedNote = note(room, outcome.text, {
          sourceMessageId: source.id,
          sessionId: outcome.provenance?.sessionId,
          provenance: outcome.provenance,
          ...(outcome.clarifyOptions?.length ? { options: outcome.clarifyOptions } : {}),
        })
        bumpVisibleSeq(room, schedNote)
        continue
      }
      if (action.kind === "handoff") {
        if (source.mentions?.length) throw new Error("These references belong to the current workspace. Open the destination project and select its references.")
        if (decision.actions.length !== 1 || action.workspaceId === workspaceId || source.sourceMessageId) throw new Error("Invalid or repeated workspace transfer")
        const target = knownWorkspace(catalog, action.workspaceId)
        const destination = roomFor(state, target.id, rt.defaultExecutorProvider(uid))
        const id = randomUUID()
        const keys = attachedKeys(room, source)
        const attachments = [...source.attachments ?? [], ...quotedAttachmentSource(room, source)?.attachments ?? []]
        const handoffContext = decision.evidenceSummary && !action.context.includes(decision.evidenceSummary)
          ? `${action.context}\n\nCollected foreground evidence:\n${decision.evidenceSummary}`.slice(0, HANDOFF_EVIDENCE_MAX_TOTAL_CHARS)
          : action.context
        note(destination, superTaskText(source), { id, role: "user", ...((source.adhdEnabled || destination.adhdEnabled) && { adhdEnabled: true }), ...(keys.length ? { attachmentKeys: keys, attachments } : {}), sourceMessageId: source.id, sourceWorkspaceId: workspaceId, actor, revision: 0, state: "routing", context: handoffContext })
        source.targetWorkspaceId = target.id; source.state = "transferred"; source.reason = decision.reason
        schedule.handoff = { workspaceId: target.id, messageId: id }
        return schedule
      }
      let ticket = "ticketId" in action && action.ticketId ? room.tickets.find(item => item.id === action.ticketId) : undefined
      if ("ticketId" in action && action.ticketId && !ticket) throw new Error("Coordinator selected an unknown Ticket")
      if (ticket) rt.checkTicketTarget(room, ticket.id)
      if (action.kind === "answer_worker_question") {
        chosen.add(action.ticketId)
        continue
      }
      if (action.kind === "answer" || action.kind === "clarify") {
        const reply = note(room, text(action.text), { ticketId: ticket?.id, sessionId: ticket?.sessionId, sourceMessageId: source.id, sourceReportId: source.sourceReportId, ...(action.kind === "clarify" && cited?.choices && { reportChoices: cited.choices }), historySources: source.historySources, options: action.options })
        bumpVisibleSeq(room, reply)
        if (ticket) chosen.add(ticket.id)
        if (ticket && action.options?.length) question = { ticketId: ticket.id, options: [...action.options], optionDisposition: action.optionDisposition }
        continue
      }
      if (action.kind !== "create" && action.kind !== "continue" && action.kind !== "stop") throw new Error("Unknown routing action")
      if (action.kind === "create") {
        const old = action.sessionId ? historical.get(action.sessionId) : undefined
        if (old && !rt.workerSessions.has(old.id)) rt.workerSessions.set(old.id, old)
        if (old && rt.workerSessions.get(old.id)?.archiveState !== "active") throw new Error("The historical Worker was archived before it could be assigned.")
        const ownedByAnother = action.sessionId && rt.deps.store.users().some(other => other !== uid &&
          rt.deps.store.get(other)?.rooms.some(r => r.tickets.some(t => t.sessionId === action.sessionId)))
        if (action.sessionId && (!old || ownedByAnother || state.rooms.some(r => r.tickets.some(t => t.sessionId === action.sessionId)))) throw new Error("Historical session is already assigned. Continue its existing ticket.")
        const provider = old?.provider || action.provider || rt.defaultProvider(uid, room)
        if (action.provider && !providers.some(p => p.id === action.provider)) throw new Error("Unknown worker provider")
        ticket = {
          id: randomUUID(), title: text(action.title), scope: text(action.scope), summary: "",
          ...(action.readOnly ? { readOnly: true } : {}),
          provider, status: "queued", historySources: source.historySources, updatedAt: new Date().toISOString(), referenceTicketId: ticket?.id,
          sessionId: old?.id, executionWorkspaceId: old?.workspaceId, lastEventSeq: old?.lastEventSeq,
        }
        allocateTicketAccent(room, ticket, rt.workerSessions)
        room.tickets.push(ticket)
        const discussionIds = resolveCreateDiscussionLinks(room, source, action)
        if (discussionIds.length) appendMessageTicketLinks(room, discussionIds, ticket.id)
      }
      if (!ticket) throw new Error("A worker action requires a ticket")
      if (source.command) {
        if (source.command.sessionId && ticket.sessionId !== source.command.sessionId) throw new Error("The command's worker has changed.")
        ticket.provider = source.command.provider
      }
      if (direct && ticket.sessionId !== direct.sessionId) throw new Error("The selected ticket no longer points to that worker.")
      if (!ticket.sessionId && !source.command && !providers.some(p => p.id === ticket.provider)) ticket.provider = rt.defaultProvider(uid, room)
      if (source.correctedTicketId && ticket.id !== source.correctedTicketId) throw new Error("Routing disagreed with the user's correction. No work was sent.")
      if (chosen.has(ticket.id) && schedule.intents.some(intent => intent.ticketId === ticket!.id)) throw new Error("Duplicate worker action for a ticket")
      const originalText = direct?.prompt ?? cited?.instruction ?? superTaskText(source)
      const quoted = source.replyTo ? room.messages.find(m => m.id === source.replyTo) : undefined
      if (action.kind === "continue" && ticket.status === "stopped") {
        const quote = source.correctedTicketId ? { ticketId: source.correctedTicketId } : quoted ? { ticketId: ticketOfQuote(room, quoted) } : undefined
        if (!allowsStoppedResume(originalText, room.pendingQuestion, room.focusTicketId, quote, ticket.id)) {
          throw new Error(stoppedTicketContinuationError)
        }
      }
      chosen.add(ticket.id)
      const priorAcceptance = ticket.latestAcceptance
      const priorAcceptanceMessageId = ticket.acceptanceMessageId
      if (action.kind === "continue" && action.acceptanceUpdate) {
        ticket.latestAcceptance = text(action.acceptanceUpdate)
        ticket.acceptanceMessageId = source.id
      }
      const workerPrompt = text(action.prompt)
      const evidenceSummary = action.kind !== "stop" ? decision.evidenceSummary : undefined
      const readOnly = ticket.readOnly === true || (action.kind === "create" && action.readOnly === true)
      // Keep the user's authority verbatim. When forwarding a rewritten assignment or foreground evidence, make its recipient explicit.
      let prompt = workerPrompt
      if (split) prompt = [workerPrompt, source.context].filter(Boolean).join("\n\n")
      else if (action.kind !== "stop" && (workerPrompt !== originalText || source.context || evidenceSummary)) {
        prompt = [
          `Original user request to the coordinator:\n${originalText}`,
          source.context && `Handoff context:\n${source.context}`,
          `You are the Worker assigned to this request. Carry out the assignment and return the result within the user's constraints.\n${workerPrompt === originalText ? "" : workerPrompt}`.trimEnd(),
        ].filter(Boolean).join("\n\n")
      }
      // New workers cannot see the front desk. Carry the selected scope and the specific
      // quoted result (or cited ticket summary) alongside their assigned instruction.
      const reference = action.kind === "create" && ticket.referenceTicketId ? room.tickets.find(t => t.id === ticket!.referenceTicketId) : undefined
      const relevantQuote = !split || quoted?.ticketId === ticket.id || (reference && quoted?.ticketId === reference.id)
      const citedText = cited?.report && (!split || cited.report.ticketId === ticket.id || cited.report.ticketId === reference?.id) ? cited.excerpt : undefined
      const background = citedText || ((relevantQuote && quoted?.text) || reference?.summary || "").slice(0, 5000)
      const parts = [prompt]
      if (action.kind === "create" && readOnly && !prompt.includes(READ_ONLY_INVESTIGATION_BOUNDARY)) parts.push(READ_ONLY_INVESTIGATION_BOUNDARY)
      if (action.kind === "create" && !prompt.includes(ticket.scope)) parts.push(`Ticket scope:\n${ticket.scope}`)
      if (evidenceSummary && !prompt.includes(evidenceSummary)) parts.push(`Collected foreground evidence:\n${evidenceSummary}`)
      if (action.kind !== "stop" && background && !prompt.includes(background)) parts.push(`Quoted background:\n${background}`)
      const keys = action.kind === "stop" ? [] : attachedKeys(room, source, relevantQuote && !source.command)
      const skills = selectedSkills(source.mentions), references = selectedReferences(source.mentions)
      const intent: DispatchIntent = {
        ...(source.adhdEnabled && !source.command && action.kind !== "stop" && { adhdEnabled: true }),
        ...(readOnly && { readOnly: true }),
        ...(skills.length && { skills }), ...(references.length && { references }),
        ...(keys.length ? { attachmentKeys: keys } : {}),
        id: randomUUID(), roomId: workspaceId, messageId, ticketId: ticket.id, actor, provider: ticket.provider,
        workerSelection: !ticket.sessionId ? effectiveWorkerSelection(room, ticket.provider, readOnly) : undefined,
        ...(!ticket.sessionId
          && !readOnly
          && ticket.provider === room.provider
          && room.explicitWorkerMode === true
          && room.workerSelection?.mode === undefined
          ? { explicitWorkerModeReset: true }
          : {}),
        sessionId: ticket.sessionId, workspaceId: ticket.executionWorkspaceId,
        prompt: source.command ? composerSkillText(source.text, source.mentions ?? [], source.command.provider) : parts.join("\n\n"), commandName: source.command ? superWorkerCommandName(source.text) : undefined,
        createId: randomUUID(), submitId: randomUUID(),
        operation: action.kind === "stop" ? "stop" : action.kind === "continue" && action.delivery === "steer" ? "steer" : "submit",
        adoptHistory: action.kind === "create" && action.sessionId ? true : undefined,
        priorTicketStatus: action.kind === "create" ? undefined : ticket.status ?? null, priorAcceptance, priorAcceptanceMessageId,
        turnId: turns.get(ticket.id), context: action.kind === "create" ? action.context : undefined,
        ...(action.kind === "create" && action.baseBranch ? { baseBranch: action.baseBranch } : {}), phase: "planned",
      }
      state.intents.push(intent); schedule.intents.push(intent)
      ticket.updatedAt = new Date().toISOString()
      if (action.kind !== "stop" && ticket.status !== "working" && ticket.status !== "attention") ticket.status = "queued"
      note(room, ticket.title, { kind: "dispatch", ticketId: ticket.id, sessionId: ticket.sessionId, sourceMessageId: source.id, reason: decision.reason })
    }
    const focus = chosen.size === 1 ? [...chosen][0] : undefined
    userFocus(room, focus); room.pendingQuestion = question
    source.ticketId = focus; source.sessionId = room.tickets.find(item => item.id === focus)?.sessionId
    source.state = schedule.intents.length || schedule.objectives.length ? "assigned" : "answered"; source.reason = decision.reason
    schedule.feedbackItems.push(...recordAppliedRouteFeedback({ room, source, focus, intents: schedule.intents, publicFeedback: decision.publicFeedback }))
    return schedule
  })
  for (const id of next.objectives) lifecycle.advanceObjective(uid, workspaceId, id)
  for (const intent of next.stops) lifecycle.scheduleStop(uid, intent)
  for (const item of next.feedbackItems) rt.feedback.upsertItem(uid, workspaceId, item)
  rt.feedback.notifySnapshotDirty(uid, workspaceId, messageId)
  if (next.handoff) {
    rt.feedback.notifySnapshotDirty(uid, next.handoff.workspaceId, next.handoff.messageId)
    ctx.scheduleRoute(uid, next.handoff.workspaceId, next.handoff.messageId)
  }
  for (const intent of next.intents) {
    if (intent.sessionId) rt.watch(uid, intent.sessionId)
    lifecycle.scheduleDispatch(uid, intent)
  }
}
