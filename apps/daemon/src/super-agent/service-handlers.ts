import { randomUUID } from "node:crypto"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"
import type { SuperHistory } from "@deskfleet/protocol/super-agent"
import { mergeSaMarkerRef, parseSuperCreateTicket, parseSuperLinkMessage, parseSuperMarkRead, superRequestObject as object, superResourceId as identifier, type SuperMachineSummary, type SuperSnapshot, type SuperWorkspaceId, type SuperWorkspaceSummary } from "@deskfleet/protocol/super-agent"
import type { FollowUpAuthReceipt, FollowUpRunsPage, FollowUpSourceRecord, FollowUpSourcesResponse, SuperFeedbackProcessResult } from "@deskfleet/protocol/super-agent"
import { parseFollowUpAuthMutation, parseFollowUpSourceUpdate } from "@deskfleet/protocol/super-agent-follow-up"
import { organizeHistory, projectWorkers } from "./history.ts"
import { validateCoordinatorProfile } from "./profiles.ts"
import { roomFor, superTaskText, type StoredSuperTicket, type SuperRoom } from "./state.ts"
import { requestWorkspaceStop, withdrawDispatch } from "./stop.ts"
import { leaveArchivedTicket } from "./archive.ts"
import { allocateTicketAccent, recordRoomRecentTicketAccent, releaseTicketAccentOccupancy, restoreTicketAccentOccupancy } from "./accent.ts"
import { appendMessageTicketLinks, expandEditableMessageGroup, isFoldedOperationMessage, resolveRoomMessageLinks, setMessageTicketLinks } from "./message-links.ts"
import { parseSuperFeedbackProcess } from "./feedback-helpers.ts"
import { reconstructRequestProcess } from "./feedback.ts"
import type { SuperDispatchLifecycle } from "./dispatch-lifecycle.ts"
import type { SuperRouteScheduler } from "./route-scheduler.ts"
import { knownWorkspace, type SuperAgentRuntime } from "./service-runtime.ts"
import { machineSummary, workspaceSnapshot, workspaceSummary } from "./service-projection.ts"
import { parseArchiveTicketRequest, parseFollowUpRunsFilter, parseSettingsCoordinatorSelection, parseSettingsWorkerArgs, parseStopRequest } from "./request-parse.ts"
import { handleSend } from "./send-handler.ts"

export interface SuperHandlerContext {
  rt: SuperAgentRuntime
  lifecycle: Pick<SuperDispatchLifecycle, "reconcile" | "replay" | "replayFailed" | "scheduleDispatch" | "scheduleStop">
  routes: Pick<SuperRouteScheduler, "scheduleRoute">
}

/** An actor already verified as a user on a device. */
export type SuperUserActor = AgentActor & { userId: string }

export type SuperHandleResult = SuperSnapshot | SuperMachineSummary | SuperWorkspaceSummary | SuperHistory | FollowUpAuthReceipt | FollowUpSourcesResponse | FollowUpSourceRecord | FollowUpRunsPage | SuperFeedbackProcessResult

/** A request scoped to one verified workspace conversation. */
export interface SuperWorkspaceRequest {
  uid: string
  workspaceId: SuperWorkspaceId
  arg: Record<string, unknown>
  value: unknown
  actor: SuperUserActor
}

type DirectHandler = (ctx: SuperHandlerContext, value: unknown, actor: SuperUserActor) => Promise<SuperHandleResult>
/** Workspace handlers mutate the conversation; unless they return their own snapshot, the caller returns a fresh one. */
type WorkspaceHandler = (ctx: SuperHandlerContext, request: SuperWorkspaceRequest) => Promise<SuperSnapshot | void>

const followUpUnavailable = "Proactive follow-up is unavailable on this host"

const directHandlers = new Map<string, DirectHandler>([
  ["_deskfleet/super-agent/summary", (ctx, _value, actor) => machineSummary(ctx.rt, actor.userId)],
  ["_deskfleet/super-agent/markRead", async (ctx, value, actor) => {
    const parsed = parseSuperMarkRead(value)
    if (parsed.workspaceId !== null) knownWorkspace(await ctx.rt.deps.workspaces(actor.userId), parsed.workspaceId)
    const uid = actor.userId
    await ctx.rt.transaction(uid, state => {
      const room = roomFor(state, parsed.workspaceId, ctx.rt.defaultExecutorProvider(uid))
      room.lastRead = mergeSaMarkerRef(room.lastRead, {
        key: parsed.key,
        order: parsed.order,
        messageId: parsed.messageId,
      })
      if (parsed.errorKeys?.length) {
        const merged = new Set([...(room.readErrorKeys ?? []), ...parsed.errorKeys])
        room.readErrorKeys = [...merged].slice(-200)
      }
    })
    return workspaceSummary(ctx.rt, uid, parsed.workspaceId, ctx.rt.deps.store.get(uid))
  }],
  ["_deskfleet/super-agent/history", async (ctx, value, actor) => {
    const reqObj = object(value)
    const result = await organizeHistory(ctx.rt.deps, reqObj.assign === undefined ? actor : await ctx.rt.deps.authorize(actor), value)
    if (reqObj.assign !== undefined && ctx.rt.deps.followUp?.isTakeoverActive(actor.userId)) {
      const assignObj = object(reqObj.assign)
      if (typeof assignObj.workspaceId === "string" && assignObj.workspaceId) {
        await ctx.rt.deps.followUp.syncWorkspaceTakeover(actor.userId, assignObj.workspaceId)
      }
    }
    return result
  }],
  ["_deskfleet/super-agent/followUpAuth", async (ctx, value, actor) => {
    if (!ctx.rt.deps.followUp) throw new Error(followUpUnavailable)
    return ctx.rt.deps.followUp.handleAuth(parseFollowUpAuthMutation(value), actor)
  }],
  ["_deskfleet/super-agent/followUpSources", async (ctx, value, actor) => {
    if (!ctx.rt.deps.followUp) throw new Error(followUpUnavailable)
    const arg = object(value)
    const wid = arg.workspaceId === null || arg.workspaceId === undefined ? null : identifier(arg.workspaceId)
    if (wid !== null) knownWorkspace(await ctx.rt.deps.workspaces(actor.userId), wid)
    return ctx.rt.deps.followUp.listSources(actor.userId, wid, actor)
  }],
  ["_deskfleet/super-agent/followUpUpdateSource", async (ctx, value, actor) => {
    if (!ctx.rt.deps.followUp) throw new Error(followUpUnavailable)
    return ctx.rt.deps.followUp.updateSource(parseFollowUpSourceUpdate(value), actor)
  }],
  ["_deskfleet/super-agent/followUpRuns", async (ctx, value, actor) => {
    if (!ctx.rt.deps.followUp) throw new Error(followUpUnavailable)
    const arg = object(value)
    const wid = arg.workspaceId === undefined || arg.workspaceId === null ? undefined : identifier(arg.workspaceId)
    if (wid !== undefined) knownWorkspace(await ctx.rt.deps.workspaces(actor.userId), wid)
    const { sourceKind, sourceId, cursor, limit } = parseFollowUpRunsFilter(arg)
    return ctx.rt.deps.followUp.listRuns({ userId: actor.userId, workspaceId: wid, sourceKind, sourceId, cursor, limit })
  }],
  ["_deskfleet/super-agent/feedbackProcess", async (ctx, value, actor) => {
    if (!ctx.rt.feedbackEnabled) throw new Error("Reply feedback is unavailable on this host")
    const parsed = parseSuperFeedbackProcess(value)
    if (parsed.workspaceId !== null) knownWorkspace(await ctx.rt.deps.workspaces(actor.userId), parsed.workspaceId)
    const room = ctx.rt.room(actor.userId, parsed.workspaceId)
    const source = room.messages.find(item => item.id === parsed.sourceMessageId && item.role === "user")
    if (!source) throw new Error("Unknown workspace request")
    const workers = await projectWorkers(ctx.rt.deps, actor.userId)
    const liveActivities = ctx.rt.feedback.liveActivityForRequest(actor.userId, parsed.workspaceId, parsed.sourceMessageId, source.revision ?? 0)
    const intents = ctx.rt.deps.store.get(actor.userId)?.intents.filter(i => i.roomId === parsed.workspaceId && i.messageId === parsed.sourceMessageId && i.phase !== "withdrawn" && i.operation !== "stop") ?? []
    return reconstructRequestProcess({ room, sourceMessageId: parsed.sourceMessageId, workers, liveActivities, intents, afterSeq: parsed.afterSeq, limit: parsed.limit })
  }],
])

async function handleSnapshot(ctx: SuperHandlerContext, { uid, workspaceId, arg }: SuperWorkspaceRequest) {
  if (workspaceId !== null && ctx.rt.deps.followUp?.isTakeoverActive(uid)) {
    await ctx.rt.deps.followUp.syncWorkspaceTakeover(uid, workspaceId)
  }
  const snapshot = await workspaceSnapshot(ctx.rt, uid, workspaceId)
  if (arg.attachment !== undefined) {
    const { messageId, index } = object(arg.attachment)
    const id = identifier(messageId)
    const message = ctx.rt.room(uid, workspaceId).messages.find(item => item.role === "user" && item.id === id)
    if (!ctx.rt.deps.attachments || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
      !message?.attachments?.[index] || !message.attachmentKeys?.length) throw new Error("Attachment unavailable in this conversation")
    snapshot.attachmentPreview = { messageId: id, index, content: await ctx.rt.deps.attachments.preview(uid, message.attachmentKeys, index) }
  }
  for (const ticket of snapshot.tickets) {
    if (ticket.sessionId && ticket.workerContext && ctx.lifecycle.replayFailed(uid, ticket.sessionId)) ctx.lifecycle.replay(uid, ticket.sessionId)
  }
  return snapshot
}

async function handleSettings(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  const { provider, coordinator, selected, autoApprove, workerMode } = parseSettingsWorkerArgs(arg)
  if (workerMode || autoApprove !== undefined) {
    const authority = await ctx.rt.deps.authorize(actor)
    if (workerMode?.mode) {
      const room = ctx.rt.room(uid, workspaceId)
      if (workerMode.provider !== (provider ?? ctx.rt.defaultProvider(uid, room))) throw new Error("The default worker has changed")
      const choices = selected ?? (room.provider === workerMode.provider ? room.workerSelection : undefined)
      const config = await ctx.rt.deps.agents.handle("_deskfleet/agent/configuration", {
        provider: workerMode.provider, workspaceId: workspaceId ?? undefined, model: choices?.model,
        reasoningEffort: choices?.reasoningEffort, cache: true, includeMatrix: false,
      }, authority) as AgentConfiguration | null
      if (config?.provider.id !== workerMode.provider || !config.modes?.options.some(choice => choice.id === workerMode.mode)) throw new Error("The execution Agent does not offer this mode")
    }
  }
  const { front, frontSelection } = parseSettingsCoordinatorSelection(arg)
  if (front && frontSelection) {
    const id = identifier(front.provider)
    if (!ctx.rt.deps.providers().some(entry => entry.id === id)) throw new Error("Unknown coordinator provider for this machine")
    validateCoordinatorProfile(frontSelection, await ctx.rt.deps.coordinatorOptions(id, frontSelection.model))
  }
  if (provider === undefined && coordinator === undefined && !selected && !front && !workerMode && autoApprove === undefined) throw new Error("Select a coordinator or worker provider")
  await ctx.rt.transaction(uid, state => {
    if (coordinator) {
      if (!ctx.rt.deps.providers().some(entry => entry.id === coordinator)) throw new Error("Unknown coordinator provider for this machine")
      state.coordinatorProviderId = coordinator
      state.coordinatorExplicit = true
    }
    if (provider && !ctx.rt.deps.providers().some(entry => entry.id === provider)) throw new Error("Unknown worker provider")
    if (front && frontSelection) {
      const current = ctx.rt.coordinator(uid, state)?.id
      if (!current || front.provider !== current) throw new Error("The coordinator has changed")
      state.coordinatorProviderId = current
      state.coordinatorExplicit = true
      state.coordinatorOverrides ??= {}
      state.coordinatorOverrides[current] = frontSelection
    }
    if (!provider && !selected && !workerMode && autoApprove === undefined) return
    const room = roomFor(state, workspaceId, ctx.rt.defaultExecutorProvider(uid))
    const previousEffectiveProvider = ctx.rt.defaultProvider(uid, room)
    if (provider) {
      room.provider = provider
      room.explicitProvider = true
      if (previousEffectiveProvider !== provider) {
        delete room.workerSelection
        delete room.explicitWorkerSelection
        delete room.explicitWorkerMode
      }
    }
    if (selected) {
      if (selected.provider !== ctx.rt.defaultProvider(uid, room)) throw new Error("The default worker has changed")
      room.provider = selected.provider
      room.explicitProvider = true
      room.explicitWorkerSelection = true
      room.workerSelection = { ...room.workerSelection, model: selected.model, reasoningEffort: selected.reasoningEffort }
    }
    if (workerMode) {
      if (workerMode.provider !== ctx.rt.defaultProvider(uid, room)) throw new Error("The default worker has changed")
      room.provider = workerMode.provider
      room.explicitProvider = true
      room.explicitWorkerMode = true
      room.workerSelection ??= {}
      if (workerMode.mode === null) delete room.workerSelection.mode
      else room.workerSelection.mode = workerMode.mode
    }
    if (autoApprove !== undefined) room.workerAutoApprove = autoApprove
  })
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId)
}

async function handleArchiveTicket(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  const { ticketId, sessionId, operationId, archived } = parseArchiveTicketRequest(arg)
  const authority = await ctx.rt.deps.authorize(actor)
  const verifyTarget = (room: SuperRoom) => {
    const ticket = room.tickets.find(item => item.id === ticketId)
    if (!ticket) throw new Error("Unknown ticket in this workspace")
    if (ticket.sessionId !== sessionId) throw new Error("The ticket's Worker has changed. Reopen the ticket and try again.")
    return ticket
  }
  if (sessionId) {
    const ticket = verifyTarget(ctx.rt.room(uid, workspaceId))
    const workers = await projectWorkers(ctx.rt.deps, uid)
    const { session } = await workers.journal.read(sessionId)
    if (session.workspaceId !== ticket.executionWorkspaceId) throw new Error("Worker is outside the ticket workspace")
    const wasArchived = session.archiveState === "archived"
    await workers.handle(archived ? "_deskfleet/session/archive" : "_deskfleet/session/restore", { sessionId, operationId }, authority)
    const refreshed = await workers.journal.read(sessionId).catch(() => undefined)
    if (refreshed) ctx.rt.workerSessions.set(sessionId, refreshed.session)
    const transitionAt = refreshed?.session.updatedAt ?? new Date().toISOString()
    await ctx.rt.transaction(uid, state => {
      const room = roomFor(state, workspaceId)
      const liveTicket = room.tickets.find(item => item.id === ticketId)
      if (!liveTicket) return
      if (archived) {
        liveTicket.archivedAt = wasArchived ? (liveTicket.archivedAt ?? session.updatedAt ?? transitionAt) : transitionAt
        liveTicket.updatedAt = liveTicket.archivedAt
        leaveArchivedTicket(state, room, ticketId)
        releaseTicketAccentOccupancy(room, liveTicket)
      } else {
        delete liveTicket.archivedAt
        liveTicket.updatedAt = transitionAt
        restoreTicketAccentOccupancy(room, liveTicket)
      }
    })
  } else {
    const stopped = await ctx.rt.transaction(uid, state => {
      const room = roomFor(state, workspaceId)
      const ticket = verifyTarget(room)
      const stops = archived && ticket.objective && !ticket.archiveState
        ? requestWorkspaceStop(state, { workspaceId, messageId: ticket.objective.sourceMessageId,
          revision: room.messages.find(m => m.id === ticket.objective!.sourceMessageId)?.revision ?? 0, ticketId }, authority).intents : []
      const now = new Date().toISOString()
      if (archived) {
        if (state.intents.some(intent => intent.ticketId === ticketId && ["planned", "working", "uncertain"].includes(intent.phase))) {
          throw new Error("Worker assignment is still pending. Stop the request or wait for its outcome before archiving.")
        }
        const wasArchived = ticket.archiveState === "archived"
        ticket.archiveState = "archived"
        ticket.archivedAt = wasArchived ? (ticket.archivedAt ?? now) : now
        ticket.updatedAt = ticket.archivedAt
        leaveArchivedTicket(state, room, ticketId)
        releaseTicketAccentOccupancy(room, ticket)
      } else {
        delete ticket.archiveState
        delete ticket.archivedAt
        ticket.updatedAt = now
        restoreTicketAccentOccupancy(room, ticket)
      }
      return stops
    })
    for (const intent of stopped) ctx.lifecycle.scheduleStop(uid, intent)
  }
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId)
}

async function handleArchiveFollowUpRun(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  if (!ctx.rt.deps.followUp?.archiveRun) throw new Error(followUpUnavailable)
  if (workspaceId === null) throw new Error("Workspace is required for follow-up runs")
  const runRecordId = identifier(arg.runRecordId)
  const archived = arg.archived
  if (typeof archived !== "boolean") throw new Error("Choose whether to archive or restore the run record")
  await ctx.rt.deps.followUp.archiveRun({ workspaceId, runRecordId, archived }, actor)
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId)
}

async function handleStop(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  const request = parseStopRequest(arg, workspaceId)
  const authorized = await ctx.rt.deps.authorize(actor)
  const { routeId, intents } = await ctx.rt.transaction(uid, state => requestWorkspaceStop(state, request, authorized))
  if (routeId) ctx.rt.routes.get(JSON.stringify([uid, routeId]))?.controller.abort()
  ctx.rt.feedback.abortRequestPreviews(uid, workspaceId, request.messageId, request.revision, request.ticketId)
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId, request.messageId)
  for (const intent of intents) {
    if (intent.stop?.state === "stopping") ctx.rt.scheduleStopTimeout(uid, intent)
    ctx.lifecycle.scheduleStop(uid, intent)
  }
}

async function handleCorrect(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  const messageId = identifier(arg.messageId), ticketId = identifier(arg.ticketId)
  await ctx.rt.transaction(uid, state => {
    const room = roomFor(state, workspaceId)
    const target = room.tickets.find(ticket => ticket.id === ticketId)
    const original = room.messages.find(message => message.id === messageId && message.role === "user")
    if (!target || !original) throw new Error("Unknown ticket or original message")
    ctx.rt.checkTicketTarget(room, ticketId)
    if (original.command) throw new Error("This command is bound to its selected worker. Send a new command to choose another.")
    const intents = state.intents.filter(intent => intent.roomId === workspaceId && intent.messageId === messageId)
    if (original.state === "transferred" || original.state === "stopped" || intents.some(intent => intent.stop || !["planned", "withdrawn"].includes(intent.phase))) {
      throw new Error("This message may already have reached its worker. Inspect the linked session and send a new instruction to correct the work; it has not been sent again.")
    }
    for (const intent of intents.filter(item => item.phase === "planned")) {
      withdrawDispatch(state, room, intent)
    }
    original.corrections ??= []
    original.corrections.push({ fromTicketId: original.correctedTicketId || original.ticketId, toTicketId: ticketId, actor, createdAt: new Date().toISOString() })
    original.ticketId = undefined; original.sessionId = undefined
    if (room.messageLinks) delete room.messageLinks[original.id]
    original.correctedTicketId = ticketId; original.state = "routing"; original.reason = undefined
    original.revision = (original.revision || 0) + 1; original.actor = actor; original.retryable = undefined
  })
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId, messageId)
  ctx.routes.scheduleRoute(uid, workspaceId, messageId)
}

async function handleLinkMessage(ctx: SuperHandlerContext, { uid, workspaceId, value }: SuperWorkspaceRequest) {
  const parsed = parseSuperLinkMessage(value)
  if (parsed.workspaceId !== workspaceId) throw new Error("Workspace mismatch")
  await ctx.rt.transaction(uid, state => {
    const room = roomFor(state, workspaceId, ctx.rt.defaultExecutorProvider(uid))
    const targetMessage = room.messages.find(item => item.id === parsed.messageId)
    if (!targetMessage || isFoldedOperationMessage(room, targetMessage)) {
      throw new Error("Unknown message in this workspace")
    }
    const currentLinks = resolveRoomMessageLinks(room)[parsed.messageId] ?? []
    for (const tid of parsed.ticketIds) {
      const ticket = room.tickets.find(item => item.id === tid)
      if (!ticket) throw new Error("Unknown ticket in this workspace")
      if (!currentLinks.includes(tid)) ctx.rt.checkTicketTarget(room, tid)
    }
    const groupIds = expandEditableMessageGroup(room, parsed.messageId)
    setMessageTicketLinks(room, groupIds, parsed.ticketIds)
  })
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId, parsed.messageId)
}

async function handleCreateTicket(ctx: SuperHandlerContext, { uid, workspaceId, value }: SuperWorkspaceRequest) {
  const parsed = parseSuperCreateTicket(value)
  if (parsed.workspaceId !== workspaceId) throw new Error("Workspace mismatch")
  await ctx.rt.transaction(uid, state => {
    const room = roomFor(state, workspaceId, ctx.rt.defaultExecutorProvider(uid))
    const targetMessage = room.messages.find(item => item.id === parsed.messageId)
    if (!targetMessage || isFoldedOperationMessage(room, targetMessage)) {
      throw new Error("Unknown message in this workspace")
    }
    const defaultScope = superTaskText(targetMessage).trim().slice(0, 600) || parsed.title
    const ticket: StoredSuperTicket = {
      id: randomUUID(),
      title: parsed.title,
      scope: parsed.scope ?? defaultScope,
      summary: "",
      provider: ctx.rt.defaultProvider(uid, room),
      updatedAt: new Date().toISOString(),
    }
    allocateTicketAccent(room, ticket, ctx.rt.workerSessions)
    room.tickets.push(ticket)
    recordRoomRecentTicketAccent(room, ticket.id)
    const groupIds = expandEditableMessageGroup(room, parsed.messageId)
    appendMessageTicketLinks(room, groupIds, ticket.id)
  })
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId, parsed.messageId)
}

const workspaceHandlers = new Map<string, WorkspaceHandler>([
  ["_deskfleet/super-agent/snapshot", handleSnapshot],
  ["_deskfleet/super-agent/settings", handleSettings],
  ["_deskfleet/super-agent/archiveTicket", handleArchiveTicket],
  ["_deskfleet/super-agent/archiveFollowUpRun", handleArchiveFollowUpRun],
  ["_deskfleet/super-agent/send", handleSend],
  ["_deskfleet/super-agent/stop", handleStop],
  ["_deskfleet/super-agent/correct", handleCorrect],
  ["_deskfleet/super-agent/linkMessage", handleLinkMessage],
  ["_deskfleet/super-agent/createTicket", handleCreateTicket],
])

/** Dispatch one workspace agent RPC for an already verified user and device. */
export async function handleSuperRequest(ctx: SuperHandlerContext, method: string, value: unknown, actor: SuperUserActor): Promise<SuperHandleResult> {
  const direct = directHandlers.get(method)
  if (direct) return direct(ctx, value, actor)
  const uid = actor.userId
  const arg = object(value)
  const workspaceId = arg.workspaceId === null ? null : identifier(arg.workspaceId)
  if (workspaceId !== null) knownWorkspace(await ctx.rt.deps.workspaces(uid), workspaceId)
  const handler = workspaceHandlers.get(method)
  if (!handler) throw new Error("Unknown workspace agent operation")
  return (await handler(ctx, { uid, workspaceId, arg, value, actor })) ?? workspaceSnapshot(ctx.rt, uid, workspaceId)
}
