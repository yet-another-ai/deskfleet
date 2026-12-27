import { randomUUID } from "node:crypto"
import { adhdCommand } from "@deskfleet/protocol/adhd-command"
import type { ComposerReference, ComposerSkillReference } from "@deskfleet/protocol/composer-reference"
import type { AgentActor } from "@deskfleet/protocol/agent"
import { createEmptyAccentSlotCounts, isValidAccentSlot, resolveRoomTicketAccentSlots, type SaVisibleMarkerRef, type SuperCoordinator, type SuperCoordinatorUsage, type SuperFeedbackItem, type SuperFeedbackProcessIndex, type SuperMessage, type SuperMessageTicketLinks, type SuperModelSelection, type SuperSnapshot, type SuperStopState, type SuperTicket, type SuperTicketStatus, type SuperWorkerSelection, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { recordRoomRecentTicketAccent } from "./accent.ts"
import { resolveRoomMessageLinks } from "./message-links.ts"
import type { WorkerTurnOutputState } from "./worker-projection.ts"

export interface StoredSuperMessage extends SuperMessage {
  /** Style at acceptance, including queued or retried requests. */
  adhdEnabled?: boolean
  workerRequestId?: string
  attachmentKeys?: string[]
  actor?: AgentActor
  clientTimeZone?: string
  correctedTicketId?: string
  corrections?: { fromTicketId?: string; toTicketId: string; actor: AgentActor; createdAt: string }[]
  options?: string[]
}
export interface StoredSuperTicket extends SuperTicket {
  /** Owning Workspace for the Worker; the default front desk gets a private directory on demand. */
  executionWorkspaceId?: string
  acceptanceMessageId?: string
  lastEventSeq?: string
  /** Highest Worker completion event seq already projected into this SA room (including stopped SA turns). */
  lastDeliveredSeq?: string
  output?: { turnId: string; text: string }
  turnOutput?: WorkerTurnOutputState
  /** Internal bookkeeping: whether this ticket currently holds +1 in `room.accentSlotCounts[accentSlot]`. */
  accentCounted?: boolean
}
export interface SuperRoom {
  adhdEnabled?: boolean
  coordinatorMeasurement?: { coordinator: SuperCoordinator; selection: SuperModelSelection; usage?: SuperCoordinatorUsage }
  workerSelection?: SuperWorkerSelection
  workerAutoApprove?: boolean
  /** True when this room's execution provider was explicitly chosen rather than inherited from defaults. */
  explicitProvider?: boolean
  /** True when this room's execution model/effort was explicitly chosen rather than inherited from defaults. */
  explicitWorkerSelection?: boolean
  /** True when this room's execution mode was explicitly chosen (including explicit reset to provider default). */
  explicitWorkerMode?: boolean
  workspaceId: SuperWorkspaceId
  provider: string
  messages: StoredSuperMessage[]
  tickets: StoredSuperTicket[]
  /** Persisted public feedback items (`ack` and `milestone`); never disguised as legacy assistant messages. */
  feedbackItems?: SuperFeedbackItem[]
  /** Durable per-request process indices referencing Worker journal slices. */
  feedbackProcesses?: SuperFeedbackProcessIndex[]
  /** Monotonic sequence counter for SA unread-eligible visible messages/errors. */
  visibleSeq?: number
  /** Highest SA visible message marker seen in the viewport by this user. */
  lastRead?: SaVisibleMarkerRef
  /** Actionable error keys already seen in the viewport by this user. */
  readErrorKeys?: string[]
  focusTicketId?: string
  recentTicketIds: string[]
  /** Workspace-isolated active (unarchived) occupancy count for each of the 48 accent slots. */
  accentSlotCounts?: number[]
  /** Workspace-isolated MRU list (max 7) of distinct ticket accent slots seen in new messages. */
  recentAccentSlots?: number[]
  /** Canonical persisted message-to-ticket association map shared by coloring and ticket focus filtering. */
  messageLinks?: SuperMessageTicketLinks
  pendingQuestion?: { ticketId: string; options: string[]; optionDisposition?: "continue" }
}
export interface DispatchIntent {
  objectiveVersion?: number
  adhdEnabled?: boolean
  workerSelection?: SuperWorkerSelection
  /** True when this room explicitly cleared permission mode back to the provider's native default. */
  explicitWorkerModeReset?: boolean
  /** Explicit read-only investigation authority preserved across creation and retries. */
  readOnly?: boolean
  id: string
  roomId: SuperWorkspaceId
  messageId: string
  ticketId: string
  actor: AgentActor
  operation: "submit" | "steer" | "stop"
  prompt: string
  /** Only an advertised command may be submitted for this explicit invocation. */
  commandName?: string
  skills?: ComposerSkillReference[]
  references?: ComposerReference[]
  attachmentIndices?: number[]
  attachmentKeys?: string[]
  provider: string
  sessionId?: string
  workspaceId?: string
  context?: "directory" | "worktree"
  baseBranch?: string
  turnId?: string
  inputId?: string
  deliveredTurnId?: string
  sharedTurn?: boolean
  stop?: { state: SuperStopState; requestedAt: number; actor: AgentActor; withdrawId: string; cancelId: string; sharedTurnId?: string }
  adoptHistory?: boolean
  /** null restores an existing ticket with no status; a new ticket has no prior state. */
  priorTicketStatus?: SuperTicketStatus | null
  priorAcceptance?: string
  priorAcceptanceMessageId?: string
  createId: string
  submitId: string
  phase: "planned" | "working" | "sent" | "failed" | "uncertain" | "withdrawn"
  error?: string
}
export interface SuperUserState {
  historyProjects?: Record<string, string>
  coordinatorProviderId?: string
  /** True when the user explicitly chose a coordinator in Workspace Agent settings. */
  coordinatorExplicit?: boolean
  coordinatorOverrides?: Partial<Record<SuperCoordinator, SuperModelSelection>>
  rooms: SuperRoom[]
  intents: DispatchIntent[]
}
export interface SuperStateStore {
  get(userId: string): SuperUserState | undefined
  /**
   * Read-only view for observation hot paths. Must not be mutated.
   * Falls back to {@link get} when a store only provides isolated snapshots.
   */
  peek?(userId: string): SuperUserState | undefined
  update<R>(userId: string, initial: () => SuperUserState, edit: (state: SuperUserState) => R): Promise<R>
  users(): string[]
}

/** Prefer a non-cloning peek for read-only streaming observation; clone only when peek is unavailable. */
export function observeUserState(store: SuperStateStore, userId: string): SuperUserState | undefined {
  return store.peek?.(userId) ?? store.get(userId)
}
export const emptyState = (): SuperUserState => ({ rooms: [], intents: [] })
export function roomFor(state: SuperUserState, workspaceId: SuperWorkspaceId, defaultProvider = ""): SuperRoom {
  let room = state.rooms.find(item => item.workspaceId === workspaceId)
  if (!room) {
    room = {
      workspaceId,
      messages: [],
      tickets: [],
      provider: defaultProvider,
      recentTicketIds: [],
      accentSlotCounts: createEmptyAccentSlotCounts(),
      recentAccentSlots: [],
    }
    state.rooms.push(room)
  }
  return room
}
export const missingCoordinatorProvider = "Choose an available scheduling provider in the project model menu, then retry."
export const missingWorkerProvider = "No configured worker provider is available for this ticket."

/** Build the Worker selection for a new Session; read-only investigations strip any inherited default mode. */
export function effectiveWorkerSelection(room: Pick<SuperRoom, "provider" | "workerSelection">, provider: string, readOnly?: boolean): SuperWorkerSelection | undefined {
  if (room.provider !== provider || !room.workerSelection) return undefined
  if (!readOnly) return { ...room.workerSelection }
  const selection: SuperWorkerSelection = {}
  if (room.workerSelection.model !== undefined) selection.model = room.workerSelection.model
  if (room.workerSelection.reasoningEffort !== undefined) selection.reasoningEffort = room.workerSelection.reasoningEffort
  return Object.keys(selection).length ? selection : undefined
}

/** The workspace checkpoint is persisted before either worker command can run. */
export function missingWorkerDispatch(intent: DispatchIntent): boolean {
  return intent.phase === "failed" && intent.operation === "submit" && intent.error === missingWorkerProvider &&
    !intent.workspaceId && !intent.sessionId && !intent.inputId && !intent.adoptHistory
}

/** Any confirmed non-delivery submit failure can be safely retried on the original ticket, permissions, and prompt. */
export function recoverableFailedDispatch(intent: DispatchIntent): boolean {
  return intent.phase === "failed" && intent.operation === "submit" && !intent.inputId && !intent.stop && !intent.adoptHistory
}

export function dispatchRecovery(room: SuperRoom, intents: DispatchIntent[]) {
  const last = new Map<string, DispatchIntent>()
  const byMessage = new Map<string, DispatchIntent[]>()
  const tickets = new Map(room.tickets.filter(ticket => !ticket.archiveState).map(ticket => [ticket.id, ticket]))
  for (const intent of intents) {
    if (intent.roomId !== room.workspaceId || intent.phase === "withdrawn") continue
    last.set(intent.ticketId, intent)
    const group = byMessage.get(intent.messageId) || []
    group.push(intent)
    byMessage.set(intent.messageId, group)
  }
  const recoverable = new Map<string, DispatchIntent[]>()
  for (const [messageId, group] of byMessage) {
    const outstanding = group.filter(intent => intent.phase !== "sent")
    if (outstanding.length && outstanding.every(intent => {
      const ticket = tickets.get(intent.ticketId)
      if (!ticket || last.get(intent.ticketId) !== intent) return false
      if (missingWorkerDispatch(intent)) return !ticket.sessionId
      return recoverableFailedDispatch(intent) && (!ticket.sessionId || ticket.sessionId === intent.sessionId)
    })) {
      recoverable.set(messageId, outstanding)
    }
  }
  return recoverable
}

export const STOP_UNCONFIRMED_MS = 15_000

// A missing acknowledgement is never a terminal result. Keep the durable command available for reconciliation.
export function visibleStopState(stop: NonNullable<DispatchIntent["stop"]>, unconfirmedMs = STOP_UNCONFIRMED_MS): SuperStopState {
  return stop.state === "stopping" && Date.now() - stop.requestedAt > unconfirmedMs ? "unconfirmed" : stop.state
}

export function bumpVisibleSeq(room: SuperRoom, target: StoredSuperMessage): number {
  let current = typeof room.visibleSeq === "number" && Number.isFinite(room.visibleSeq) ? room.visibleSeq : 0
  for (const msg of room.messages) {
    if (typeof msg.visibleSeq === "number" && Number.isFinite(msg.visibleSeq) && msg.visibleSeq > current) {
      current = msg.visibleSeq
    }
  }
  const next = Math.max(current, room.messages.length) + 1
  room.visibleSeq = next
  target.visibleSeq = next
  return next
}

export function superTaskText(message: StoredSuperMessage): string {
  if (message.adhdEnabled === undefined || message.command || message.sourceMessageId) return message.text
  return adhdCommand(message.text)?.task ?? message.text
}

export function publicRoom(room: SuperRoom, coordinator: SuperCoordinator | undefined, provider: string, intents: DispatchIntent[],
  phaseFor?: (message: SuperMessage) => SuperMessage["coordinatorPhase"], stopUnconfirmedMs = STOP_UNCONFIRMED_MS): SuperSnapshot {
  const recoverable = dispatchRecovery(room, intents)
  const sourceTickets = new Map(room.messages.filter(m => m.role === "user").map(m => [m.id, m.ticketId]))
  const ticketTitles = new Map(room.tickets.map(ticket => [ticket.id, ticket.title]))
  const resolvedLegacySlots = room.tickets.some(ticket => !isValidAccentSlot(ticket.accentSlot))
    ? resolveRoomTicketAccentSlots(room.tickets, room.recentAccentSlots ?? [])
    : undefined
  const messageTicketLinks = resolveRoomMessageLinks(room)
  const objectiveByBranch = new Map(room.tickets.filter(t => t.objectiveId).map(t => [t.id, t.objectiveId!]))
  if (objectiveByBranch.size) {
    for (const message of room.messages) {
      const parent = message.ticketId && objectiveByBranch.get(message.ticketId)
      if (parent) messageTicketLinks[message.id] = [...new Set([parent, ...messageTicketLinks[message.id] ?? []])]
    }
  }
  const explicitLinks = room.messageLinks
  const hasExplicitLink = (id: string) => !!explicitLinks && Object.prototype.hasOwnProperty.call(explicitLinks, id)
  const markerKey = (messageId: string, ticketId: string) => JSON.stringify([messageId, ticketId])
  const markers = new Map<string, SuperMessage>()
  const snapshot: SuperSnapshot = {
    workerAutoApprove: room.workerAutoApprove === true,
    workerSelection: room.provider === provider ? room.workerSelection ?? {} : {},
    coordinator, workspaceId: room.workspaceId, provider, focusTicketId: room.focusTicketId,
    ...(room.lastRead ? { lastRead: { ...room.lastRead } } : {}),
    ...(room.readErrorKeys?.length ? { readErrorKeys: [...room.readErrorKeys] } : {}),
    ...(Object.keys(messageTicketLinks).length ? { messageTicketLinks } : {}),
    messages: room.messages.map(({ actor, clientTimeZone, correctedTicketId, corrections, options, attachmentKeys, workerRequestId, adhdEnabled, ...message }) => {
      if (message.state === "routing") message.coordinatorPhase = phaseFor?.(message) ?? "waitingForCoordinator"
      if (message.workerEvent === "permission" || message.workerEvent === "question") message.text = withoutWorkerLink(message.text)
      if (message.role === "user" && actor?.userId) {
        message.author = { kind: "user", userId: actor.userId, ...(actor.sourceMachine && { sourceMachine: actor.sourceMachine }) }
      }
      if (message.role === "assistant" && !message.ticketId && message.sourceMessageId && !hasExplicitLink(message.id)) {
        message.ticketId = sourceTickets.get(message.sourceMessageId)
      }
      if (Object.prototype.hasOwnProperty.call(messageTicketLinks, message.id)) {
        message.ticketIds = [...messageTicketLinks[message.id]!]
      }
      if (message.role === "assistant" && message.sourceMessageId && message.ticketId && sourceTickets.has(message.sourceMessageId)) {
        const legacyDispatch = !message.kind && message.reason !== undefined && message.text === ticketTitles.get(message.ticketId)
        if (message.kind === "dispatch" || legacyDispatch) markers.set(markerKey(message.sourceMessageId, message.ticketId), message)
      }
      if (message.role === "user" && message.state === "failed" && message.reason === missingWorkerProvider) {
        message.failureCode = "worker_unconfigured"
        message.retryable = recoverable.has(message.id)
      } else if (message.role === "user" && message.state === "failed" && message.reason === missingCoordinatorProvider) {
        message.failureCode = "coordinator_unconfigured"
      } else if (message.role === "user" && message.state === "failed" && recoverable.has(message.id)) {
        message.retryable = true
      }
      return message
    }),
    tickets: room.tickets.filter(ticket => !ticket.objectiveId).map(({ executionWorkspaceId, acceptanceMessageId, lastEventSeq, lastDeliveredSeq, output, turnOutput, accentCounted, ...ticket }) => {
      const slot = isValidAccentSlot(ticket.accentSlot) ? ticket.accentSlot : resolvedLegacySlots?.get(ticket.id)
      return { ...ticket, ...(slot !== undefined ? { accentSlot: slot } : {}), summary: withoutWorkerLink(ticket.summary) }
    }),
  }
  for (const intent of intents) {
    if (intent.roomId !== room.workspaceId || intent.phase === "withdrawn" && !intent.stop) continue
    const marker = markers.get(markerKey(intent.messageId, intent.ticketId))
    if (!marker) continue
    marker.canStop = intent.operation !== "stop" && intent.phase !== "failed" && intent.phase !== "withdrawn"
    if (intent.operation !== "stop" && (intent.phase === "planned" || intent.phase === "working")) marker.dispatching = true
    if (intent.stop) marker.stopState = visibleStopState(intent.stop, stopUnconfirmedMs)
    if (intent.sharedTurn) marker.sharedTurn = true
    if (intent.inputId) marker.inputId = intent.inputId
    // A queued submit can share a session with a running turn belonging to another input.
    if (intent.deliveredTurnId) marker.turnId = intent.deliveredTurnId
    else if (intent.operation !== "submit" && intent.turnId) marker.turnId = intent.turnId
  }
  return snapshot
}
function withoutWorkerLink(text: string): string {
  return /^(Permission requested|The worker has a question)(\n|$)/u.test(text) ? text.replace(/\nOpen the worker session to respond\.$/u, "") : text
}
export function userFocus(room: SuperRoom, ticketId?: string) {
  room.focusTicketId = ticketId
  room.pendingQuestion = undefined
  if (ticketId) room.recentTicketIds = [ticketId, ...room.recentTicketIds.filter(id => id !== ticketId)].slice(0, 5)
}
export function note(room: SuperRoom, text: string, fields: Partial<StoredSuperMessage> = {}): StoredSuperMessage {
  const message: StoredSuperMessage = { id: randomUUID(), createdAt: new Date().toISOString(), role: "assistant", text, ...fields }
  room.messages.push(message)
  if (message.ticketId) recordRoomRecentTicketAccent(room, message.ticketId)
  return message
}
export function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }
