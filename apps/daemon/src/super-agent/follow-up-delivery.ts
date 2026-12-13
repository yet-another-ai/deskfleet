import { randomUUID } from "node:crypto"
import type { FollowUpActionRecord, FollowUpProvenance, FollowUpRuleMode, FollowUpRunRecord } from "@deskfleet/protocol/super-agent-follow-up"
import { allocateTicketAccent } from "./accent.ts"
import type { FollowUpProcessorContext } from "./follow-up-context.ts"
import { bumpVisibleSeq, note, roomFor } from "./state.ts"
import type { TriageDecision } from "./triage.ts"

type Decision = {
  run: Omit<FollowUpRunRecord, "id" | "summary" | "delivered" | "deliveredMessageId" | "detail">
  action: Pick<FollowUpActionRecord, "actionKey" | "evidenceVersion" | "authVersion" | "mode">
  triage: TriageDecision
  targetKind?: FollowUpProvenance["targetKind"]
}

/** The sources own their authorization fences and cursors. This transition only
 * decides the effects of an accepted terminal run or a stall. A notice about
 * missing output can appear in chat without claiming a report was delivered. */
export function planFollowUp({ run, action, triage, targetKind }: Decision) {
  const { userId, workspaceId, sourceKind, sourceId, sessionId, inputId, turnId } = run
  const shadow = action.mode === "shadow" && triage.kind !== "record_quietly"
  const notify = !shadow && triage.kind !== "record_quietly"
  const delivered = notify && (sourceKind === "session" || triage.reportDelivered !== false)
  const detail = run.status === "restricted" ? undefined : triage.detail
  const issueKey = triage.issueKey ?? run.issueKey
  const status: FollowUpActionRecord["status"] = shadow ? "shadow" : "completed"
  return {
    notice: notify ? {
      sourceKind, sourceId, sessionId, inputId, turnId, issueKey, targetKind,
      scheduleId: run.scheduleId, scheduleTitle: run.scheduleTitle, deliveryPolicy: run.deliveryPolicy,
      runId: run.runId, runKey: run.runKey, runStatus: run.status, provider: run.provider,
      startedAt: run.startedAt, finishedAt: run.finishedAt, evidenceAvailability: run.evidenceAvailability,
      detail, text: triage.summary,
      options: sourceKind === "schedule" || run.status === "attention" ? triage.options : undefined,
      createTicketTitle: sourceKind === "schedule" && triage.kind === "create_ticket" ? triage.ticketTitle : undefined,
      createTicketScope: sourceKind === "schedule" && triage.kind === "create_ticket" ? triage.ticketScope : undefined,
    } : undefined,
    run: { ...run, issueKey, delivered, summary: triage.summary, ...(detail ? { detail } : {}) },
    action: {
      ...action, userId, workspaceId, sourceKind, sourceId, sessionId, inputId, turnId,
      actionKind: triage.kind, reason: triage.reason, status,
      createdAt: run.updatedAt, updatedAt: run.updatedAt,
    },
  }
}

type DeliveryContext = {
  nowIso: () => string
  deps: {
    superStore: Pick<FollowUpProcessorContext["deps"]["superStore"], "update">
    followUpStore: Pick<FollowUpProcessorContext["deps"]["followUpStore"], "upsertRun" | "upsertAction" | "getAuth">
    onRoomChanged?: FollowUpProcessorContext["deps"]["onRoomChanged"]
  }
  metrics: Pick<FollowUpProcessorContext["metrics"], "shadowDecisions" | "deliveredRuns" | "quietRuns">
}

/** Rule changes do not change the device grant version. Either shadow setting suppresses delivery. */
export function sessionRuleMode(
  store: Pick<DeliveryContext["deps"]["followUpStore"], "getAuth">, userId: string, initial: FollowUpRuleMode = "active",
): FollowUpRuleMode {
  return initial === "shadow" ? initial : store.getAuth(userId)?.ordinarySessionRuleMode ?? "active"
}

/** Link the receipt to its durable run and notify once, even on a partial write. */
export async function commitFollowUp(ctx: DeliveryContext, decision: Decision): Promise<void> {
  const mode = decision.run.sourceKind === "session"
    ? sessionRuleMode(ctx.deps.followUpStore, decision.run.userId, decision.action.mode)
    : decision.action.mode
  const { notice, run, action } = planFollowUp({ ...decision, action: { ...decision.action, mode } })
  const { userId, workspaceId } = run
  const delivery = notice && await deliverToMainChat(ctx, userId, workspaceId, notice)
  const ticketId = delivery?.ticketId ?? run.ticketId
  const messageId = delivery?.messageId
  if (action.status === "shadow") ctx.metrics.shadowDecisions++
  else if (run.delivered) ctx.metrics.deliveredRuns++
  else ctx.metrics.quietRuns++
  let changed = !!delivery
  try {
    await ctx.deps.followUpStore.upsertRun({ ...run, ticketId, deliveredMessageId: messageId })
    changed = true
    await ctx.deps.followUpStore.upsertAction({ ...action, ticketId, messageId })
  } finally {
    if (changed) ctx.deps.onRoomChanged?.(userId, workspaceId)
  }
}

/**
 * Deliver a proactive message to the user's workspace room without stealing chat focus.
 * Deduplicates against existing Ticket-bound Worker result for the same `(sessionId, turnId/inputId)`
 * and updates an existing open issue card when `issueKey` matches.
 */
async function deliverToMainChat(
  ctx: DeliveryContext,
  userId: string,
  workspaceId: string,
  payload: NonNullable<ReturnType<typeof planFollowUp>["notice"]>,
): Promise<{ messageId: string; ticketId?: string }> {
  const provenance: FollowUpProvenance = {
    origin: "sa_follow_up",
    sourceKind: payload.sourceKind,
    sourceId: payload.sourceId,
    ...(payload.scheduleId ? { scheduleId: payload.scheduleId } : {}),
    ...(payload.scheduleTitle ? { scheduleTitle: payload.scheduleTitle } : {}),
    ...(payload.runId ? { runId: payload.runId } : {}),
    ...(payload.runKey ? { runKey: payload.runKey } : {}),
    ...(payload.runStatus ? { runStatus: payload.runStatus } : {}),
    ...(payload.provider ? { provider: payload.provider } : {}),
    ...(payload.detail ? { detail: payload.detail } : {}),
    ...(payload.startedAt ? { startedAt: payload.startedAt } : {}),
    ...(payload.finishedAt ? { finishedAt: payload.finishedAt } : {}),
    ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(payload.inputId ? { inputId: payload.inputId } : {}),
    ...(payload.turnId ? { turnId: payload.turnId } : {}),
    ...(payload.targetKind ? { targetKind: payload.targetKind } : {}),
    ...(payload.deliveryPolicy ? { deliveryPolicy: payload.deliveryPolicy } : {}),
    ...(payload.issueKey ? { issueKey: payload.issueKey } : {}),
    evidenceAvailability: payload.evidenceAvailability,
  }
  return ctx.deps.superStore.update(userId, () => ({ rooms: [], intents: [] }), state => {
    const room = roomFor(state, workspaceId)
    // Retried inputs can span distinct turns. Fall back to the input only
    // when one side lacks a turn ID. A prior merge may have recorded it in provenance.
    if (payload.sessionId && (payload.turnId || payload.inputId)) {
      const existingFinalMsg = room.messages.findLast(m => {
        const turnId = m.turnId ?? m.provenance?.turnId
        const sameDelivery = payload.turnId && turnId
          ? payload.turnId === turnId
          : !!payload.inputId && payload.inputId === m.inputId
        return m.sessionId === payload.sessionId && sameDelivery
          && m.workerEvent !== "permission"
          && m.workerEvent !== "question"
          && !m.workerRequestId
          && !m.provenance?.issueKey?.startsWith("stall:")
          && (m.workerEvent === "result" || (m.provenance?.origin === "sa_follow_up" && m.role === "assistant"))
      })
      if (existingFinalMsg) {
        existingFinalMsg.provenance = { ...existingFinalMsg.provenance, ...provenance }
        return { messageId: existingFinalMsg.id, ticketId: existingFinalMsg.ticketId }
      }
    }
    // Merge repeated identical operational issue (consecutive skip / stall / repeated error) or same run
    //    into its existing card rather than spamming chat — NEVER overwrite a different completed schedule run's message!
    if (payload.issueKey) {
      const isOperationalRepeat = payload.issueKey.startsWith("skip:")
        || payload.issueKey.startsWith("stall:")
        || payload.issueKey.startsWith("err:")
      const existingIssue = room.messages.findLast(m =>
        m.provenance?.issueKey === payload.issueKey
        && m.provenance?.sourceId === payload.sourceId
        && (isOperationalRepeat || !payload.runId || !m.provenance?.runId || m.provenance.runId === payload.runId))
      if (existingIssue) {
        existingIssue.text = payload.text
        existingIssue.provenance = { ...existingIssue.provenance, ...provenance }
        bumpVisibleSeq(room, existingIssue)
        return { messageId: existingIssue.id, ticketId: existingIssue.ticketId }
      }
    }
    let ticketId: string | undefined = payload.sessionId
      ? room.tickets.find(t => t.sessionId === payload.sessionId)?.id
      : undefined
    if (!ticketId && payload.createTicketTitle && payload.createTicketScope) {
      const ticket = {
        id: randomUUID(),
        title: payload.createTicketTitle,
        scope: payload.createTicketScope,
        summary: payload.text.slice(0, 700),
        status: "attention" as const,
        provider: payload.provider || room.provider,
        updatedAt: ctx.nowIso(),
      }
      allocateTicketAccent(room, ticket)
      room.tickets.push(ticket)
      ticketId = ticket.id
    }
    // Background deliveries NEVER overwrite `room.focusTicketId`.
    const msg = note(room, payload.text, {
      role: "assistant",
      ticketId,
      sessionId: payload.sessionId,
      inputId: payload.inputId,
      turnId: payload.turnId,
      provenance,
      ...(payload.options?.length ? { options: payload.options } : {}),
    })
    bumpVisibleSeq(room, msg)
    return { messageId: msg.id, ticketId }
  })
}
