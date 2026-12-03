import { turnSteering, type AgentActor, type AgentInput, type AgentSnapshot } from "@deskfleet/protocol/agent"
import { z } from "zod"
import { liveTurn } from "../agent/store.ts"
import type { AgentSessions } from "../agent/sessions.ts"
import { delegationOperationId, type DelegationSource } from "./delegation.ts"
import { delegatedInput, trustedDelegation } from "./results.ts"

const stopArgs = z.strictObject({ requestId: z.uuid() })
const receipt = z.object({ continueInputId: z.string() })
type StopStatus = "stopped" | "pending" | "unconfirmed" | "finished" | "not_dispatched"

async function cancelInput(agents: AgentSessions, snapshot: AgentSnapshot, input: AgentInput,
  actor: AgentActor, step: (name: string) => string): Promise<StopStatus> {
  const sessionId = snapshot.session.id
  if (input.state === "pending") {
    try { await agents.handle("_deskfleet/input/withdraw", { sessionId, inputId: input.id, operationId: step(`withdraw:${input.id}`) }, actor) }
    catch { /* The backlog may have dispatched this exact input concurrently. */ }
    snapshot = await agents.journal.read(sessionId)
    input = snapshot.inputs.find(i => i.id === input.id)!
  }
  if (input.state === "withdrawn") return "stopped"
  const turn = snapshot.turns.find(t => t.id === input.turnId || t.initialInputId === input.id)
  if (!turn) return input.state === "failed" ? "finished" : "pending"
  if (!liveTurn(turn)) return turn.state === "cancelled" ? "stopped" : "finished"
  if (turn.initialInputId !== input.id || turnSteering(snapshot.inputs, turn.id)) return "unconfirmed"
  try {
    await agents.handle("_deskfleet/turn/cancel", { sessionId, turnId: turn.id, operationId: step(`cancel:${turn.id}`), requireUnshared: true }, actor)
  } catch { /* The journal is authoritative even if a cancel reply was lost. */ }
  const after = (await agents.journal.read(sessionId)).turns.find(t => t.id === turn.id)
  if (after?.state === "cancelled") return "stopped"
  if (after?.state === "cancelling") return "pending"
  return after && !liveTurn(after) ? "finished" : "unconfirmed"
}

/** Called on the authenticated control socket. Neither a caller-selected input nor
 * a target Session ID is trusted. The stable delegation operation names the
 * original command, and correlated continuations must prove the same origin. */
export async function stopSessionAssignment(agents: AgentSessions, source: DelegationSource,
  local: boolean, actor: AgentActor, args: unknown): Promise<{ status: StopStatus }> {
  const { requestId } = stopArgs.parse(args)
  const from: DelegationSource = local ? { sessionId: source.sessionId, ...(source.kind && { kind: source.kind }) } : source
  const step = (name: string) => delegationOperationId(from, actor, requestId, name)
  const journal = agents.journal
  const marker = step("stop")
  // There may not be a target Session yet. The registration journal supports
  // sessionless commands; a racing submit checks this marker inside its commit.
  await journal.serial(marker, async () => {
    if (await journal.command(marker)) return
    const now = new Date().toISOString()
    await journal.saveCommand({ operationId: marker, id: await journal.id(), method: "_deskfleet/mcp/assignment-stop",
      actor, params: { requestId, source: from }, status: "completed", isCanonical: true, receivedAt: now, completedAt: now })
  })
  const submitted = await journal.command(step("submit"))
  if (!submitted) return { status: "not_dispatched" }
  if (!submitted.sessionId || submitted.actor.userId !== actor.userId || !submitted.isCanonical ||
    submitted.method !== "_deskfleet/input/submit") return { status: "unconfirmed" }
  // Wait for writes already holding this Session's journal queue. A submit
  // starting afterwards observes the durable marker.
  const sessionId = submitted.sessionId
  const snapshot = await journal.serial(sessionId, () => journal.read(sessionId))
  const original = snapshot.inputs.find(i => i.submissionCommandId === submitted.id)
  if (!original) return { status: submitted.status === "completed" || submitted.status === "failed" || submitted.status === "rejected" ? "not_dispatched" : "pending" }
  const meta = await trustedDelegation(journal, original)
  if (meta?.submitOperationId !== step("submit")) return { status: "unconfirmed" }
  const outcomes = [await cancelInput(agents, snapshot, original, actor, step)]
  for (const input of snapshot.inputs) {
    if (input.id === original.id || !receipt.safeParse(input.content[0]?._meta?.["deskfleet/sessionExchange"]).success) continue
    if ((await delegatedInput(journal, snapshot, input))?.input.id === original.id)
      outcomes.push(await cancelInput(agents, snapshot, input, actor, step))
  }
  return { status: outcomes.includes("unconfirmed") ? "unconfirmed" : outcomes.includes("pending") ? "pending" :
    outcomes.includes("stopped") ? "stopped" : "finished" }
}
