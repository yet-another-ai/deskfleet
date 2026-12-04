import { z } from "zod"
import type { AgentActor, AgentTurn } from "@deskfleet/protocol/agent"
import type { MachineOperations } from "../machine/operations.ts"
import { delegationOperationId, type DelegationSource } from "./delegation.ts"
import { releaseResourceLocks } from "./resource-locks.ts"

const nonEmpty = z.string().refine(v => v.trim().length > 0)
const requestIdSchema = z.uuid().transform(id => id.toLowerCase())

const sessionTargetSchema = z.strictObject({
  requestId: requestIdSchema,
  sessionId: nonEmpty,
})

const sessionCancelSchema = z.strictObject({
  requestId: requestIdSchema,
  sessionId: nonEmpty,
  turnId: nonEmpty.optional(),
})

const sessionForkSchema = z.strictObject({
  requestId: requestIdSchema,
  sessionId: nonEmpty,
  context: z.enum(["worktree", "directory"]).default("worktree"),
  title: nonEmpty.optional(),
})

export function validateSessionCancel(params: Record<string, unknown>) {
  return sessionCancelSchema.parse(params)
}

export function validateSessionLifecycleTarget(params: Record<string, unknown>) {
  return sessionTargetSchema.parse(params)
}

export function validateSessionFork(params: Record<string, unknown>) {
  return sessionForkSchema.parse(params)
}

function mcpSender(actor: AgentActor, sourceSuperAgent: boolean | undefined): AgentActor {
  return { ...actor, via: sourceSuperAgent ? "super_agent_mcp" : "mcp" }
}

const isActiveTurn = (turn: AgentTurn) =>
  turn.state === "starting" || turn.state === "running" || turn.state === "cancelling"

export async function cancelMcpSessionTurn(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId, turnId } = validateSessionCancel(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  let resolvedTurnId = turnId
  if (!resolvedTurnId) {
    const snapshot = await agents.journal.read(sessionId)
    const active = Array.isArray(snapshot.turns) ? snapshot.turns.findLast(isActiveTurn) : undefined
    if (!active) throw new Error(`Session ${sessionId} has no active turn to cancel`)
    resolvedTurnId = active.id
  }
  const operationId = delegationOperationId(source, actor, requestId, "cancel")
  return agents.handle("_deskfleet/turn/cancel", { sessionId, turnId: resolvedTurnId, operationId }, sender)
}

export async function stopMcpSession(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId } = validateSessionLifecycleTarget(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const operationId = delegationOperationId(source, actor, requestId, "stop")
  const result = await agents.handle("_deskfleet/session/stop", { sessionId, operationId }, sender)
  releaseResourceLocks(agents, sessionId)
  return result
}

export async function archiveMcpSession(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId } = validateSessionLifecycleTarget(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const operationId = delegationOperationId(source, actor, requestId, "archive")
  const result = await agents.handle("_deskfleet/session/archive", { sessionId, operationId }, sender)
  releaseResourceLocks(agents, sessionId)
  return result
}

export async function restoreMcpSession(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId } = validateSessionLifecycleTarget(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const operationId = delegationOperationId(source, actor, requestId, "restore")
  return agents.handle("_deskfleet/session/restore", { sessionId, operationId }, sender)
}

export async function forkMcpSession(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId, context, title } = validateSessionFork(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const operationId = delegationOperationId(source, actor, requestId, "fork")
  return agents.handle("_deskfleet/session/fork", {
    sessionId,
    operationId,
    context,
    ...(title ? { title } : {}),
  }, sender)
}

export async function deleteMcpSession(
  agents: MachineOperations["agents"],
  params: Record<string, unknown>,
  actor: AgentActor,
  source: DelegationSource,
): Promise<unknown> {
  const { requestId, sessionId } = validateSessionLifecycleTarget(params)
  const sender = mcpSender(actor, source.kind === "superAgent")
  const operationId = delegationOperationId(source, actor, requestId, "delete")
  const result = await agents.handle("_deskfleet/session/delete", { sessionId, operationId }, sender)
  releaseResourceLocks(agents, sessionId)
  return result
}
