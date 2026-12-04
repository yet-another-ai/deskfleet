import { isDeepStrictEqual } from "node:util"
import { CreateElicitationResponse, type ElicitationContentValue } from "@agentclientprotocol/sdk/unstable"
import { turnSteering, type AgentActor, type AgentElicitation, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { isSuperAgentAnswerableForm, validateElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import type { SuperModelSelection, SuperWorkerRequest, SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { canonicalJson } from "../agent/params.ts"
import type { DispatchIntent, StoredSuperTicket, SuperUserState } from "./state.ts"
import { correlateTicketTurn, type SuperWorkers } from "./worker.ts"
import { deterministicScheduleUuid } from "./schedule.ts"
import { inspectTurnOwnership } from "./follow-up-evidence.ts"
import type { SuperDecisionModel } from "./router.ts"

export interface WorkerQuestion {
  ticketId: string
  elicitationId: string
  message: string
  requestedSchema: Extract<AgentElicitation["request"], { mode: "form" }>["requestedSchema"]
}

export interface WorkerQuestionAnswer {
  kind: "answer_worker_question"
  ticketId: string
  elicitationId: string
  content: Record<string, ElicitationContentValue>
}

export function workerQuestion(ticketId: string, request: SuperWorkerRequest): WorkerQuestion | undefined {
  if (request.kind !== "elicitation" || request.item.state !== "pending" || !isSuperAgentAnswerableForm(request.item.request)) return
  const { message, requestedSchema } = request.item.request
  return { ticketId, elicitationId: request.item.id, message, requestedSchema }
}

/** The model translates a user's stated answer into ACP fields. Only the requesting turn receives it. */
export function parseWorkerAnswer(raw: Record<string, unknown>, questions: WorkerQuestion[], instruction: string): WorkerQuestionAnswer {
  const form = questions.find(q => q.ticketId === raw.ticketId && q.elicitationId === raw.elicitationId)
  if (!form) throw new Error("Select a pending worker question from this ticket")
  if (typeof raw.quote !== "string" || !raw.quote.trim() || !instruction.includes(raw.quote)) throw new Error("Quote the user's instruction that answers this question")
  if (!Array.isArray(raw.answers) || !raw.answers.length) throw new Error("Supply the requested answer fields")
  const fields = new Map<string, unknown>()
  for (const item of raw.answers) {
    if (!item || typeof item.field !== "string" || fields.has(item.field)) throw new Error("Invalid question answer field")
    fields.set(item.field, item.value)
  }
  const response = validateElicitationResponse({ mode: "form", sessionId: "", message: form.message, requestedSchema: form.requestedSchema },
    { action: "accept", content: Object.fromEntries(fields) })
  if (!CreateElicitationResponse.isAccept(response) || !response.content) throw new Error("Invalid worker question answer")
  return { kind: "answer_worker_question", ticketId: form.ticketId, elicitationId: form.elicitationId, content: response.content }
}

export function questionAssignment(state: SuperUserState | undefined, workspaceId: SuperWorkspaceId, ticketId: string, originalMessageId?: string) {
  const room = state?.rooms.find(room => room.workspaceId === workspaceId)
  const ticket = room?.tickets.find(t => t.id === ticketId)
  if (!state || !room || !ticket) return { intents: [] }
  if (originalMessageId) {
    const source = room.messages.findIndex(m => m.id === originalMessageId)
    if (source < 0 || room.messages.slice(source + 1).some(m => m.role === "user" && (m.state === "routing" || m.ticketId === ticketId))) return { intents: [] }
  }
  if (!ticket.objectiveId) return { ticket, intents: state.intents }
  const parent = room.tickets.find(t => t.id === ticket.objectiveId)
  const assignment = parent?.objective?.assignments.find(a => a.ticketId === ticket.id)
  if (parent?.archiveState || assignment?.state !== "running") return { intents: [] }
  return { ticket, intents: state.intents.filter(i => i.id === assignment.intentId && i.objectiveVersion === parent?.objective?.criteriaVersion) }
}

export function workerQuestionOwner(ticket: StoredSuperTicket | undefined, snapshot: AgentSnapshot, intents: DispatchIntent[], questionId: string) {
  if (!ticket || ticket.sessionId !== snapshot.session.id || snapshot.session.workspaceId !== ticket.executionWorkspaceId
    || ticket.archiveState || ticket.status === "stopped" || snapshot.session.lifecycle !== "ready" || snapshot.session.archiveState !== "active") return
  const item = snapshot.elicitations.find(q => q.id === questionId)
  if (!item || item.state !== "pending" || !item.turnId || !isSuperAgentAnswerableForm(item.request)) return
  const { parent, turn } = correlateTicketTurn(ticket, snapshot, intents, { turnId: item.turnId })
  if (!parent?.actor.userId || parent.stop || !turn || !["starting", "running"].includes(turn.state)
    || turn.runGeneration !== item.runGeneration || parent.inputId !== turn.initialInputId || turnSteering(snapshot.inputs, turn.id)) return
  if (inspectTurnOwnership(snapshot, turn.id, parent.actor.userId).readable) return parent
}

/** Match a submitted value as its own token in the quote, not as a fragment of another token. */
function quoteGroundsValue(quote: string, part: string | number | boolean): boolean {
  if (typeof part === "number") {
    if (!Number.isFinite(part)) return false
    // Standalone numeric tokens only: not glued to letters (`T17`, `10ms`), not a fragment of
    // a signed/decimal literal, and a trailing "." is decimal solely when digits follow.
    const literals = quote.match(/(?<![\w.])(?<![+-])[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?!\w)/gu) ?? []
    return literals.some(literal => Number(literal.replaceAll(",", "")) === part)
  }
  const token = String(part)
  if (!token) return false
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<!\\w)${escaped}(?!\\w)`, "u").test(quote)
}

/** Assignment answers must cite values that appear in the quoted excerpt. Chat replies may use option indices, so this check stays here. */
function assignmentValuesInQuote(quote: string, content: Record<string, ElicitationContentValue>): boolean {
  return Object.values(content).every(value => {
    const parts = Array.isArray(value) ? value : [value]
    return parts.every(part => quoteGroundsValue(quote, part))
  })
}

export async function answerFromAssignment(
  model: SuperDecisionModel, selection: SuperModelSelection, question: WorkerQuestion, assignedPrompt: string, signal: AbortSignal,
): Promise<WorkerQuestionAnswer | undefined> {
  const decision = await model({ purpose: "worker_question", message: assignedPrompt, workerQuestions: [question] }, signal, [], { selection })
  if (!decision || typeof decision !== "object" || !("actions" in decision) || !Array.isArray(decision.actions) || decision.actions.length !== 1) return
  const action = decision.actions[0]
  // The model only sees this assignment's prompt. Quote checks use that same text so
  // scoped assignment wording that is not a literal substring of the original user
  // message still counts, while quotes outside the assignment stay rejected.
  if (action?.kind !== "answer_worker_question" || typeof action.quote !== "string" || !assignedPrompt.includes(action.quote)) return
  try {
    const answer = parseWorkerAnswer(action, [question], assignedPrompt)
    if (!assignmentValuesInQuote(action.quote, answer.content)) return
    return answer
  } catch {
    // Leave the form pending when the model returns a malformed or unquoted answer.
    return
  }
}

export async function submitWorkerAnswer(
  workers: SuperWorkers, current: () => { ticket?: StoredSuperTicket; intents: DispatchIntent[] },
  answer: WorkerQuestionAnswer, actor: AgentActor, operationKey: string, signal: AbortSignal,
): Promise<void> {
  const sessionId = current().ticket?.sessionId
  if (!sessionId) throw new Error("Worker question is no longer available")
  const snapshot = await workers.journal.read(sessionId)
  const { ticket, intents } = current()
  if (!workerQuestionOwner(ticket, snapshot, intents, answer.elicitationId)) throw new Error("Worker question is no longer pending on this assignment")
  signal.throwIfAborted()
  // Include the answer body so a corrected retry after a failed submit gets a new
  // operation id, matching deskfleet_session_answer. Identical retries still replay.
  const operationId = deterministicScheduleUuid("workspace-worker-answer", actor.userId, operationKey, sessionId,
    answer.elicitationId, canonicalJson(answer.content))
  const result = await workers.handle("_deskfleet/elicitation/respond", {
    sessionId, elicitationId: answer.elicitationId, operationId,
    requireUnshared: true, response: { action: "accept", content: answer.content },
  }, { ...actor, deviceId: "workspace-agent" }) as AgentElicitation
  if (result.state !== "resolved" || !isDeepStrictEqual(result.response, { action: "accept", content: answer.content }) || result.actor?.deviceId !== "workspace-agent") {
    throw new Error("The worker question was already closed")
  }
}
