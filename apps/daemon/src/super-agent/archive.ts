import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { stopObjective } from "./objective.ts"
import { withdrawDispatch } from "./stop.ts"
import type { StoredSuperTicket, SuperRoom, SuperUserState } from "./state.ts"

type WorkerLifecycle = Pick<AgentSessionRecord, "archiveState" | "context" | "lifecycle"> & { updatedAt?: string }

/** The Worker journal owns bound tickets' archive state, including changes made in the original Session UI. */
export function ticketLifecycle(ticket: StoredSuperTicket, workers: ReadonlyMap<string, WorkerLifecycle>) {
  if (!ticket.sessionId) {
    return {
      archiveState: ticket.archiveState,
      ...(ticket.archiveState && ticket.archivedAt ? { archivedAt: ticket.archivedAt } : {}),
    }
  }
  const worker = workers.get(ticket.sessionId)
  if (!worker || worker.lifecycle === "deleting") {
    return {
      archiveState: "archived" as const,
      ...(ticket.archivedAt ? { archivedAt: ticket.archivedAt } : {}),
    }
  }
  if (worker.archiveState === "active") {
    return { archiveState: undefined, workerContext: worker.context }
  }
  const archivedAt = ticket.archivedAt ?? worker.updatedAt
  return {
    archiveState: worker.archiveState,
    ...(archivedAt ? { archivedAt } : {}),
    workerContext: worker.context,
  }
}

export function roomWithArchives(room: SuperRoom, workers: ReadonlyMap<string, WorkerLifecycle>): SuperRoom {
  const tickets = room.tickets.map(ticket => {
    const next = { ...ticket, ...ticketLifecycle(ticket, workers) }
    if (!next.archiveState) delete next.archivedAt
    return next
  })
  const inactive = new Set(tickets.filter(ticket => ticket.archiveState).map(ticket => ticket.id))
  return { ...room, tickets,
    focusTicketId: room.focusTicketId && !inactive.has(room.focusTicketId) ? room.focusTicketId : undefined,
    pendingQuestion: room.pendingQuestion && !inactive.has(room.pendingQuestion.ticketId) ? room.pendingQuestion : undefined,
    recentTicketIds: room.recentTicketIds.filter(id => !inactive.has(id)),
  }
}

/** Archive closes delivery. Any submit already accepted by the Worker can still report its receipt. */
export function leaveArchivedTicket(state: SuperUserState, room: SuperRoom, id: string) {
  const child = room.tickets.find(t => t.id === id)
  const owner = child?.objectiveId && room.tickets.find(t => t.id === child.objectiveId)
  if (owner && owner.objective) stopObjective(room, owner.objective.sourceMessageId, id)
  if (room.focusTicketId === id) delete room.focusTicketId
  if (room.pendingQuestion?.ticketId === id) delete room.pendingQuestion
  room.recentTicketIds = room.recentTicketIds.filter(recent => recent !== id)
  for (const intent of state.intents) {
    if (intent.roomId !== room.workspaceId || intent.ticketId !== id || intent.stop) continue
    if (intent.phase === "planned" || intent.phase === "working" && intent.sessionId) withdrawDispatch(state, room, intent)
  }
}
