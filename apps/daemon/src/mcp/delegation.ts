import { createHash } from "node:crypto"
import type { AgentActor, AgentCommand, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentJournal } from "../agent/store.ts"
import { canonicalJson } from "../agent/params.ts"

/** Local addresses are resolved inside the registration that owns the journal. */
export interface DelegationSource {
  sessionId: string
  teamId?: string
  machineId?: string
  kind?: "superAgent"
}

export function delegationOperationId(source: DelegationSource, actor: AgentActor, requestId: string, step: string): string {
  const bytes = createHash("sha256").update(canonicalJson([
    "deskfleet/mcp/delegation", source.teamId, source.machineId, source.sessionId, actor.kind, actor.userId, requestId, step,
  ])).digest()
  // Name-derived UUIDv8. Each journal operation has a distinct, repeatable name.
  bytes[6] = (bytes[6]! & 0x0f) | 0x80
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString("hex", 0, 16)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}

export async function assignmentStopped(journal: Pick<AgentJournal, "command">, source: DelegationSource, actor: AgentActor, requestId: string) {
  return (await journal.command(delegationOperationId(source, actor, requestId, "stop")))?.method === "_deskfleet/mcp/assignment-stop"
}

/** Read inside the origin's journal queue when deciding whether to advance work.
 * A replacement claims the assignment as soon as its intent is committed. */
export async function isCurrentMcpAssignment(journal: AgentJournal, sessionId: string, actor: AgentActor, requestId: string): Promise<boolean> {
  if (await assignmentStopped(journal, { sessionId }, actor, requestId)) return false
  const dispatchId = delegationOperationId({ sessionId }, actor, requestId, "dispatch")
  const prior = await journal.command(dispatchId)
  if (prior?.method !== "_deskfleet/mcp/dispatch" || prior.sessionId !== sessionId) return false
  const commands = await journal.commands(sessionId)
  return !commands.some(command => {
    if (command.method !== prior.method || !command.isCanonical || command.actor.userId !== actor.userId || command.actor.kind !== actor.kind) return false
    const args = command.params.arguments as Record<string, unknown> | undefined
    return args?.supersedesRequestId === requestId
  })
}

/** Bind the complete outgoing request before any target side effect. Keep the
 * source Session lock only for a journal write (source and target can coincide). */
export async function dispatchAssignment(
  journal: AgentJournal, sourceSessionId: string, actor: AgentActor, requestId: string,
  method: string, args: Record<string, unknown>,
  deliver: (bound: Record<string, unknown>) => Promise<unknown>,
  resolveDefaults?: () => Record<string, unknown>,
) {
  const operationId = delegationOperationId({ sessionId: sourceSessionId }, actor, requestId, "dispatch")
  const write = async (command: AgentCommand) => {
    const session = await journal.session(sourceSessionId)
    await journal.commit(session, { command, events: [journal.event(sourceSessionId, "command", command, { commandId: command.id })] })
  }
  const claim = await journal.serial(sourceSessionId, async () => {
    const prior = await journal.command(operationId)
    if (prior) {
      if (prior.method !== "_deskfleet/mcp/dispatch" || prior.params.method !== method ||
        canonicalJson(prior.params.arguments) !== canonicalJson(args))
        throw new Error("Delegation requestId already belongs to a different request or target")
      if (!await isCurrentMcpAssignment(journal, sourceSessionId, actor, requestId)) throw new Error("This assignment has been superseded")
      return prior
    }
    const previous = args.supersedesRequestId
    if (typeof previous === "string" && !await isCurrentMcpAssignment(journal, sourceSessionId, actor, previous)) {
      throw new Error("The assignment to replace is unknown or already superseded")
    }
    const command: AgentCommand = {
      operationId, id: await journal.id(), sessionId: sourceSessionId, actor,
      params: { method, arguments: args, ...(resolveDefaults && { boundDefaults: resolveDefaults() }) },
      method: "_deskfleet/mcp/dispatch", status: "accepted", isCanonical: true, receivedAt: new Date().toISOString(),
    }
    await write(command)
    return command
  })
  // Recheck access on replay. The authorized target returns its canonical receipt.
  try {
    // Bind changing parent defaults when this logical request is first accepted.
    // Exact retries retain that selection while the target rechecks live access.
    const defaults = claim.params.boundDefaults as Record<string, unknown> | undefined
    const result = await deliver({ ...args, ...defaults })
    const receipt = result as { session?: AgentSnapshot["session"]; inputId?: string; sessionId?: string; delegationReceipt?: { inputId?: string } } | null
    await journal.serial(sourceSessionId, async () => {
      if ((await journal.command(operationId))?.status === "completed") return
      await write({ ...claim, error: undefined, status: "completed", completedAt: new Date().toISOString(),
        result: { sessionId: receipt?.session?.id ?? receipt?.sessionId, inputId: receipt?.inputId ?? receipt?.delegationReceipt?.inputId } })
    })
    return result
  } catch (error) {
    await journal.serial(sourceSessionId, async () => {
      if ((await journal.command(operationId))?.status === "completed") return
      await write({ ...claim, status: "uncertain", error: error instanceof Error ? error.message : String(error) })
    })
    throw error
  }
}
