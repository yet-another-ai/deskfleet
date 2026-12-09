import { superRequestObject as object, superResourceId as identifier, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import type { FollowUpSourceKind } from "@deskfleet/protocol/super-agent-follow-up"

// Pure argument parsing for workspace agent RPC requests. Callers keep the
// original order of parsing, authorization, and workspace checks.

/** Filters of `followUpRuns`, parsed after its workspace has been verified. */
export function parseFollowUpRunsFilter(arg: Record<string, unknown>) {
  const sourceKind = arg.sourceKind === undefined ? undefined : (arg.sourceKind === "schedule" || arg.sourceKind === "session" ? arg.sourceKind as FollowUpSourceKind : (() => { throw new Error("Invalid source kind") })())
  const sourceId = arg.sourceId === undefined ? undefined : identifier(arg.sourceId)
  const rawCursor = arg.cursor === undefined ? undefined : object(arg.cursor)
  const cursor = rawCursor ? { createdAt: identifier(rawCursor.createdAt), id: identifier(rawCursor.id) } : undefined
  const limit = arg.limit === undefined ? undefined : Number(arg.limit)
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) throw new Error("Invalid run page limit")
  return { sourceKind, sourceId, cursor, limit }
}

/** Worker and coordinator provider choices of `settings`, parsed before any authorization. */
export function parseSettingsWorkerArgs(arg: Record<string, unknown>) {
  const provider = arg.provider === undefined ? undefined : identifier(arg.provider)
  const coordinator = arg.coordinator === undefined ? undefined : identifier(arg.coordinator)
  const selection = arg.workerSelection === undefined ? undefined : object(arg.workerSelection)
  const selected = selection && {
    provider: identifier(selection.provider),
    model: selection.model === undefined ? undefined : identifier(selection.model),
    reasoningEffort: selection.reasoningEffort === undefined ? undefined : identifier(selection.reasoningEffort),
  }
  const autoApprove = arg.workerAutoApprove
  if (autoApprove !== undefined && typeof autoApprove !== "boolean") throw new Error("Invalid Worker auto-approval setting")
  const rawMode = arg.workerMode === undefined ? undefined : object(arg.workerMode)
  const workerMode = rawMode && { provider: identifier(rawMode.provider), mode: rawMode.mode === null ? null : identifier(rawMode.mode) }
  return { provider, coordinator, selected, autoApprove, workerMode }
}

/** Coordinator profile of `settings`, parsed after the Worker mode has been authorized. */
export function parseSettingsCoordinatorSelection(arg: Record<string, unknown>) {
  const front = arg.coordinatorSelection === undefined ? undefined : object(arg.coordinatorSelection)
  const frontSelection = front && {
    model: front.model === undefined ? undefined : identifier(front.model),
    reasoningEffort: front.reasoningEffort === undefined ? undefined : identifier(front.reasoningEffort),
  }
  return { front, frontSelection }
}

export function parseArchiveTicketRequest(arg: Record<string, unknown>) {
  const ticketId = identifier(arg.ticketId)
  const sessionId = arg.sessionId === null ? undefined : identifier(arg.sessionId)
  const operationId = identifier(arg.operationId)
  const archived = arg.archived
  if (typeof archived !== "boolean") throw new Error("Choose whether to archive or restore the ticket")
  return { ticketId, sessionId, operationId, archived }
}

export function parseStopRequest(arg: Record<string, unknown>, workspaceId: SuperWorkspaceId) {
  if (typeof arg.revision !== "number" || !Number.isSafeInteger(arg.revision) || arg.revision < 0) throw new Error("Invalid request revision")
  if (arg.sharedTurns !== undefined && (!Array.isArray(arg.sharedTurns) || arg.sharedTurns.length > 6)) throw new Error("Invalid shared turn selection")
  return { workspaceId, messageId: identifier(arg.messageId), revision: arg.revision,
    ticketId: arg.ticketId === undefined ? undefined : identifier(arg.ticketId),
    sharedTurns: arg.sharedTurns?.map(value => { const turn = object(value); return { ticketId: identifier(turn.ticketId), turnId: identifier(turn.turnId) } }) }
}
