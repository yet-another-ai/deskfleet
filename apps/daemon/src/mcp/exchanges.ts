import { readJournalFinalReport } from "../super-agent/report-journal.ts"
import { trustedDelegation, verifyResult } from "./results.ts"
import { checkoutRevision } from "./review-checkout.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import { z } from "zod"
import type { AgentActor, AgentCommand, AgentInput, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "../agent/sessions.ts"
import type { AgentJournal } from "../agent/store.ts"
import { assignmentStopped, delegationOperationId, isCurrentMcpAssignment, type DelegationSource } from "./delegation.ts"

const reportPage = z.strictObject({
  terms: z.array(z.string().min(1)).max(12), offset: z.number().int().nonnegative().nullish(),
})
const delivery = z.strictObject({
  sessionId: z.string().min(1), exchangeId: z.string().min(1), text: z.string().min(1).nullable(),
  proof: z.object({ requestId: z.uuid(), inputId: z.string(), turnId: z.string(), question: z.boolean().optional(), elicitationId: z.string().min(1).optional(), answerReceiptId: z.string().nullish(), reportPage: reportPage.optional(), checkCheckout: z.boolean().optional() }).nullish(),
  assignmentRequestId: z.uuid().nullish(),
  returning: z.boolean(),
  continueInputId: z.string().nullish(),
})
const marker = "deskfleet/sessionExchange"
const assignmentMeta = z.object({
  requestId: z.uuid(), submitOperationId: z.uuid(),
  source: z.object({ sessionId: z.string(), teamId: z.string().optional(), machineId: z.string().optional() }),
})
const continuationMeta = z.object({ continueInputId: z.string() })
const receiptMarker = z.object({ exchangeId: z.string(), assignmentRequestId: z.uuid().nullish() })

export function hasEndedExecution(snapshot: AgentSnapshot): boolean {
  const run = snapshot.runs.reduce<AgentSnapshot["runs"][number] | undefined>((latest, current) =>
    !latest || current.generation > latest.generation ? current : latest, undefined)
  return snapshot.session.archiveState !== "active" || snapshot.session.lifecycle !== "ready" ||
    (!!run && ["stopping", "stopped", "interrupted", "failed"].includes(run.state))
}

export async function shouldHoldSessionExchange(journal: AgentJournal, snapshot: AgentSnapshot, command: AgentCommand): Promise<boolean> {
  if (command.actor.via !== "mcp" && command.actor.via !== "super_agent_mcp") return false
  const first = (command.params.content as AgentInput["content"] | undefined)?.[0]
  const metadata = first?._meta
  const assigned = assignmentMeta.safeParse(metadata?.["deskfleet/delegation"])
  if (assigned.success && command.operationId === delegationOperationId(assigned.data.source, command.actor, assigned.data.requestId, "submit") &&
    await assignmentStopped(journal, assigned.data.source, command.actor, assigned.data.requestId)) return true
  const continued = continuationMeta.safeParse(metadata?.[marker])
  if (continued.success) {
    const inputId = continued.data.continueInputId
    const { inputs } = await journal.runtime(snapshot.session.id, { inputId })
    const original = inputs.find(i => i.id === inputId && i.author.userId === command.actor.userId)
    const delegation = original && await trustedDelegation(journal, original)
    if (delegation && await assignmentStopped(journal, delegation.source, original.author, delegation.requestId)) return true
  }
  const data = receiptMarker.safeParse(metadata?.[marker])
  if (!data.success) return false
  return hasEndedExecution(snapshot) || (!!data.data.assignmentRequestId &&
    !await isCurrentMcpAssignment(journal, snapshot.session.id, command.actor, data.data.assignmentRequestId))
}

export async function deliverSessionExchange(agents: AgentSessions, from: DelegationSource, local: boolean,
  allowCrossWorkspace: boolean, raw: unknown, actor: AgentActor, catalog?: Pick<DaemonCatalog, "sessionWorktree">): Promise<unknown> {
  const message = delivery.parse(raw)
  const snapshot = await agents.journal.read(message.sessionId)
  if (local) {
    const source = await agents.journal.session(from.sessionId)
    // Revalidate the original direction of delegation, even on the return leg.
    // A workspace worker can answer a machine-scoped coordinator that asked it.
    const owner = message.returning ? snapshot.session : source
    const recipient = message.returning ? source : snapshot.session
    const broad = !owner.workspaceId || owner.superAgent || allowCrossWorkspace
    const visible = broad ? owner.id === recipient.id || !!recipient.workspaceId : owner.workspaceId === recipient.workspaceId
    if (!visible) throw new Error("Session is outside this collaboration scope")
  }
  if (message.proof && !await verifyResult(agents.journal, snapshot, actor.userId!, from, local, message.proof)) {
    throw new Error("The supplied input and turn do not match this Session’s delegation")
  }
  if (message.proof?.elicitationId && message.text === null) {
    const request = snapshot.elicitations.find(item => item.id === message.proof?.elicitationId)?.request
    if (!request || !("requestedSchema" in request)) throw new Error("Worker question was not found")
    return { message: request.message, requestedSchema: request.requestedSchema }
  }
  if (message.proof?.reportPage && message.text === null) {
    const { terms, offset } = message.proof.reportPage
    const report = await readJournalFinalReport(agents.journal, snapshot, message.proof.turnId, actor.userId!)
    const lower = report.toLowerCase()
    const matches = terms.map(term => lower.indexOf(term)).filter(index => index >= 0)
    if (terms.length && !matches.length) return { found: false }
    const start = offset ?? (matches.length ? Math.max(0, Array.from(report.slice(0, Math.min(...matches))).length - 100) : 0)
    const chars = Array.from(report)
    const end = start + 6000
    return { found: true, text: chars.slice(start, end).join(""), offset: start, nextOffset: end < chars.length ? end : null }
  }
  if (message.text === null && message.proof?.checkCheckout && catalog) {
    // The server freezes the first successful observation. Let failed reads
    // reject delivery so SessionResultDelivery can retry this same turn.
    const revision = await checkoutRevision(catalog, snapshot, message.proof.turnId)
    // A next turn may have started while Git was reading the worktree.
    if (revision && (await agents.journal.read(message.sessionId)).turns.at(-1)?.id === message.proof.turnId) {
      return { authorized: true, checkoutRevision: revision }
    }
  }
  if (message.text === null) return { authorized: true }
  if (hasEndedExecution(snapshot)) return { retained: true }
  const sender: AgentActor = { ...actor, via: from.kind === "superAgent" ? "super_agent_mcp" : "mcp" }
  const operationId = delegationOperationId({ sessionId: message.sessionId }, sender, message.exchangeId, "exchange")
  const metadata = {
    exchangeId: message.exchangeId,
    ...(message.assignmentRequestId ? { assignmentRequestId: message.assignmentRequestId } : {}),
    ...(message.continueInputId ? { continueInputId: message.continueInputId } : {}),
  }
  const result = await agents.handle("_deskfleet/input/submit", {
    sessionId: message.sessionId, operationId, delivery: "backlog",
    content: [{ type: "text", text: message.text, _meta: { [marker]: metadata } }],
  }, sender) as { inputId?: string }
  return result.inputId ? result : { retained: true }
}
