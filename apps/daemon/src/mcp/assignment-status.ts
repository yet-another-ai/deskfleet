import type { AgentActor, AgentInput, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { z } from "zod"
import { liveTurn, type AgentJournal } from "../agent/store.ts"
import { classifyJournalReadError } from "../super-agent/follow-up-evidence.ts"
import { delegationOperationId, type DelegationSource } from "./delegation.ts"
import { delegatedInput, trustedDelegation } from "./results.ts"

const statusArgs = z.strictObject({ requestIds: z.array(z.uuid()).max(64) })

function belongsToTurn(input: AgentInput, turn: AgentTurn) {
  return turn.id === input.turnId || turn.initialInputId === input.id
}

function pendingDecision(snapshot: AgentSnapshot, turn: AgentTurn) {
  const pending = (row: { state: string; runGeneration: number; turnId?: string }) =>
    row.state === "pending" && row.runGeneration === turn.runGeneration && row.turnId === turn.id
  if (snapshot.permissions.some(pending)) return { status: "needs_you", inputKind: "permission" }
  if (snapshot.elicitations.some(pending)) return { status: "needs_you", inputKind: "question" }
}

function assignmentStatus(snapshot: AgentSnapshot, input: AgentInput) {
  const turn = snapshot.turns.find(t => belongsToTurn(input, t))
  if (input.state === "withdrawn" || turn?.state === "cancelled") return { status: "stopped" }
  if (input.state === "failed" || input.state === "uncertain" || turn?.state === "failed" || turn?.state === "interrupted") return { status: "blocked" }
  // A provider turn may end while delivery or review is outstanding.
  if (!turn || !liveTurn(turn)) return { status: "waiting" }
  if (snapshot.session.archiveState !== "active") return { status: "blocked" }
  return pendingDecision(snapshot, turn) ?? { status: "working" }
}

/** This control-socket operation accepts only assignment IDs. Never return an
 * unrelated Session's pending questions, content or even its existence. */
export async function sessionAssignmentStatus(journal: Pick<AgentJournal, "command" | "read">,
  source: DelegationSource, local: boolean, actor: AgentActor, args: unknown) {
  if (source.kind !== "superAgent") throw new Error("Super Agent source required")
  const { requestIds } = statusArgs.parse(args)
  const from = local ? { sessionId: source.sessionId, kind: source.kind } : source
  const result = []
  const snapshots = new Map<string, AgentSnapshot>()
  for (const requestId of new Set(requestIds)) {
    const operation = delegationOperationId(from, actor, requestId, "submit")
    const command = await journal.command(operation)
    if (!command?.sessionId || command.method !== "_deskfleet/input/submit" || !command.isCanonical ||
        command.actor.userId !== actor.userId || command.actor.via !== "super_agent_mcp") continue
    const sessionId = command.sessionId
    let snapshot = snapshots.get(sessionId)
    if (!snapshot) {
      try { snapshot = await journal.read(sessionId) }
      catch (error) {
        if (classifyJournalReadError(error) === "not_found") continue
        throw error
      }
      snapshots.set(sessionId, snapshot)
    }
    const original = snapshot.inputs.find(i => i.submissionCommandId === command.id)
    if (!original) continue
    const meta = await trustedDelegation(journal, original)
    if (meta?.source.kind !== "superAgent" || meta.submitOperationId !== operation) continue
    // Backlog replies can be accepted while the worker still needs a decision.
    // Prefer this assignment's verified live input, then the newest receipt.
    const active = snapshot.turns.find(liveTurn)
    let selected = original
    for (const other of snapshot.inputs) {
      if (active && belongsToTurn(selected, active)) break
      const receipt = other.content[0]?._meta?.["deskfleet/sessionExchange"] as { continueInputId?: unknown } | undefined
      if (receipt?.continueInputId !== original.id || other.state === "withdrawn") continue
      if ((!active || !belongsToTurn(other, active)) && BigInt(other.acceptedSeq) <= BigInt(selected.acceptedSeq)) continue
      if ((await delegatedInput(journal, snapshot, other))?.input.id === original.id) selected = other
    }
    let status = assignmentStatus(snapshot, selected)
    // A direct follow-up has its own request ID. An older ID must not bypass
    // a decision on that Session or reveal another coordinator's pending input.
    if (status.status === "waiting" && active) {
      const decision = pendingDecision(snapshot, active)
      const initial = decision && snapshot.inputs.find(i => i.id === active.initialInputId)
      const origin = initial && await delegatedInput(journal, snapshot, initial)
      if (decision && origin?.meta.source.kind === "superAgent" && origin.input.author.via === "super_agent_mcp" &&
          origin.meta.submitOperationId === delegationOperationId(from, actor, origin.meta.requestId, "submit")) {
        status = decision
      }
    }
    result.push({ requestId, sessionId, ...status })
  }
  return result
}
