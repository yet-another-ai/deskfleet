import type { AgentActor, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { classifyAuthorizeError, inspectTurnOwnership } from "./follow-up-evidence.ts"
import { referencedOrdinal, resolveReportReference, visibleReports } from "./report-reference.ts"
import { superTaskText, type DispatchIntent, type StoredSuperMessage, type StoredSuperTicket, type SuperRoom } from "./state.ts"
import { ensureTurnOutput, finalizeWorkerTurnOutput, stepWorkerTurnOutput } from "./worker-projection.ts"
import type { SuperWorkers } from "./worker.ts"

type Journal = SuperWorkers["journal"]
const pageSize = 6000
class ReportUnavailable extends Error {
  constructor() { super("Report unavailable") }
}

/** Reconstruct the same public final segments used for the room projection.
 * The full text is ephemeral. Only a page, a selected option or the evidence
 * footer crosses the coordinator boundary. */
async function journalReport(journal: Journal, uid: string, room: SuperRoom, report: StoredSuperMessage, snapshot?: AgentSnapshot) {
  const ticket = room.tickets.find(t => t.id === report.ticketId)
  if (!ticket || ticket.archiveState || room.tickets.some(t => t.id === ticket.objectiveId && t.archiveState) ||
    !report.sessionId || !report.turnId || report.sessionId !== ticket.sessionId) throw new ReportUnavailable()
  snapshot ??= await journal.read(report.sessionId)
  if (snapshot.session.id !== ticket.sessionId || snapshot.session.workspaceId !== ticket.executionWorkspaceId) throw new ReportUnavailable()
  return readJournalFinalReport(journal, snapshot, report.turnId, uid)
}

export async function readJournalFinalReport(journal: Pick<Journal, "history">, snapshot: AgentSnapshot, turnId: string, userId: string) {
  const turn = snapshot.turns.find(t => t.id === turnId)
  if (!turn || !["completed", "failed", "cancelled", "interrupted"].includes(turn.state) ||
    !inspectTurnOwnership(snapshot, turnId, userId).readable) throw new ReportUnavailable()
  const sessionId = snapshot.session.id
  const initial = snapshot.inputs.find(i => i.id === turn.initialInputId)
  // A provider switch can replace the Session's current ACP conversation. In
  // that case, reconstruct the historical root identity from its journal.
  const historical = snapshot.runs.some(run => run.generation > turn.runGeneration)
  let after = historical ? 0n : BigInt(initial?.acceptedSeq ?? "0")
  if (after > 0n) after--
  let atTurn = snapshot
  const state = ensureTurnOutput(undefined, undefined, turn.id)
  const context = { state, ticketId: "", sessionId, revision: 0, textLimit: Infinity }
  // The snapshot horizon is fixed; mutable session history after this turn cannot
  // become part of an earlier report, even when the worker Session is reused.
  const through = BigInt(snapshot.session.lastEventSeq)
  let active: string | undefined
  while (after < through) {
    const page = await journal.history(sessionId, String(after), 200)
    if (!page.length || BigInt(page.at(-1)!.seq) <= after) break
    for (const event of page) {
      if (BigInt(event.seq) > through || event.sessionId !== sessionId) continue
      if (event.kind === "session") {
        const record = event.payload as AgentSessionRecord
        if (record.id === sessionId) atTurn = { ...snapshot, session: record }
      }
      if (event.kind === "turn" && "id" in event.payload && "state" in event.payload) {
        if (event.payload.id === turn.id && event.payload.state === turn.state) {
          return finalizeWorkerTurnOutput({ ...context, legacyText: "", turn }).text
        }
        active = ["running", "starting", "cancelling"].includes(String(event.payload.state)) ? String(event.payload.id) : undefined
      }
      const origin = event.turnId ?? ("turnId" in event.payload ? event.payload.turnId : active)
      if (origin === turn.id) stepWorkerTurnOutput({ ...context, event, snapshot: atTurn, hasRequestAck: false })
    }
    after = BigInt(page.at(-1)!.seq)
  }
  throw new ReportUnavailable()
}

export async function readReportPage(journal: Journal, uid: string, room: SuperRoom, sourceId: string, id: string, offset: number) {
  const report = visibleReports(room, sourceId).find(m => m.id === id)
  if (!report) throw new ReportUnavailable()
  const full = report.truncated ? await journalReport(journal, uid, room, report) : report.text
  let text = full.slice(offset, offset + pageSize)
  // Keep even escaped control characters inside the router's 12k evidence result.
  if (JSON.stringify(text).length > 11_000) text = text.slice(0, 1800)
  return JSON.stringify({ messageId: id, ticketId: report.ticketId, sessionId: report.sessionId, turnId: report.turnId,
    totalLength: full.length, ...(offset + text.length < full.length && { nextOffset: offset + text.length }), text })
}

export async function selectJournalReport(journal: Journal, uid: string, room: SuperRoom, message: StoredSuperMessage) {
  const selection = resolveReportReference(room, message)
  const ordinal = referencedOrdinal(selection.instruction ?? superTaskText(message))
  if (!ordinal && !selection.report) return selection
  const candidates = visibleReports(room, message.id).filter(m => m.truncated &&
    ((ordinal && !message.replyTo) || m.id === selection.report?.messageId))
  if (!candidates.length) return selection
  const hydrated = new Map<string, string>()
  const inaccessible = new Set<string>()
  for (const report of candidates) {
    try { hydrated.set(report.id, await journalReport(journal, uid, room, report)) }
    catch (error) {
      if (!(error instanceof ReportUnavailable) || message.replyTo) throw error
      inaccessible.add(report.id)
    }
  }
  if (!ordinal && selection.report) {
    const full = hydrated.get(selection.report.messageId)!
    return { ...selection, excerpt: full.length <= pageSize ? full : full.slice(0, 2900) + "\n…\n" + full.slice(-2900) }
  }
  return resolveReportReference({ ...room, messages: room.messages.filter(m => !inaccessible.has(m.id)).map(m => {
    const text = hydrated.get(m.id)
    return text === undefined ? m : { ...m, text }
  }) }, message)
}

export async function objectiveReportTail(journal: Journal, uid: string, room: SuperRoom, ticket: StoredSuperTicket,
  snapshot: AgentSnapshot, intents: readonly DispatchIntent[], recoveredInputs: Map<string, string>, authorize: (actor: AgentActor) => Promise<AgentActor>) {
  const obj = room.tickets.find(t => t.id === ticket.objectiveId && !t.archiveState)?.objective
  const assignment = obj?.assignments.find(a => a.ticketId === ticket.id && a.state === "running")
  const intent = assignment && intents.find(i => i.id === assignment.intentId && i.objectiveVersion === obj?.criteriaVersion && !i.stop)
  if (!intent) return
  const inputId = intent.inputId ?? recoveredInputs.get(intent.id)
  if (!inputId) return
  const input = snapshot.inputs.find(i => i.id === inputId)
  const turn = snapshot.turns.find(t => t.initialInputId === inputId || t.id === input?.turnId)
  const report = turn && room.messages.find(m => m.truncated && m.turnId === turn.id && m.sessionId === snapshot.session.id && m.workerEvent === "result")
  if (!report) return
  let verified: AgentActor
  try { verified = await authorize(intent.actor) }
  catch (error) {
    if (classifyAuthorizeError(error) !== "revoked") throw error
    return { messageId: report.id, text: "", error: "Worker evidence access was revoked" }
  }
  try {
    if (verified.kind !== "user" || verified.userId !== uid) throw new ReportUnavailable()
    const full = await journalReport(journal, uid, room, report, snapshot)
    // Only a complete fenced receipt can supply acceptance evidence.
    const start = full.lastIndexOf("\n```deskfleet-result")
    return { messageId: report.id, text: start >= 0 ? full.slice(start + 1) : full.startsWith("```deskfleet-result") ? full : "" }
  } catch (error) {
    if (!(error instanceof ReportUnavailable)) throw error
    return { messageId: report.id, text: "", error: "The original worker report could not be verified" }
  }
}
