import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { composerSkillText } from "@deskfleet/protocol/composer-reference"
import { adhdCommand } from "@deskfleet/protocol/adhd-command"
import { parseSuperReusedAttachments, superResourceId as identifier, parseSuperCommandTarget as commandTarget, superMessageText as text, superWorkerCommandName, superWorkerCommandTarget, type SuperSend, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { recoverObjectiveDispatch } from "./objective.ts"
import { projectWorkers } from "./history.ts"
import { assertAttachmentBudget, attachmentInfo, superAttachments, type SuperAttachment } from "./attachments.ts"
import { selectedSkills, workspaceMentions } from "./mentions.ts"
import { ticketOfQuote } from "./router.ts"
import { bumpVisibleSeq, dispatchRecovery, effectiveWorkerSelection, missingWorkerDispatch, missingWorkerProvider, note, roomFor, type DispatchIntent } from "./state.ts"
import { inspectDispatchRetryOutcome, type DispatchRetryInspection } from "./worker.ts"
import { sameCommandTarget } from "./command.ts"
import { roomWithArchives } from "./archive.ts"
import { resolveRoomMessageLinks } from "./message-links.ts"
import { validTimeZone } from "./schedule.ts"
import { bindWorker, knownWorkspace } from "./service-runtime.ts"
import type { SuperHandlerContext, SuperWorkspaceRequest } from "./service-handlers.ts"

const unconfirmedDeliveryError = "Delivery status is still unconfirmed. Inspect the worker session before retrying."

/**
 * Before a retry, settle earlier uncertain deliveries from durable evidence and
 * inspect what each failed dispatch actually reached, so the retry never sends work twice.
 */
async function inspectRetry(ctx: SuperHandlerContext, uid: string, workspaceId: SuperWorkspaceId, messageId: string) {
  let reconciledAlreadySent = false
  const retryInspections = new Map<string, DispatchRetryInspection>()
  const beforeState = ctx.rt.deps.store.get(uid)
  const beforeRoom = beforeState?.rooms.find(r => r.workspaceId === workspaceId)
  const beforePrior = beforeRoom?.messages.find(m => m.id === messageId && m.role === "user")
  if (beforePrior && beforeState) {
    const uncertainIntents = beforeState.intents.filter(intent =>
      intent.roomId === workspaceId && intent.messageId === beforePrior.id && intent.phase === "uncertain")
    for (const uncertainIntent of uncertainIntents) {
      await ctx.lifecycle.reconcile(uid, uncertainIntent)
    }
    const afterState = ctx.rt.deps.store.get(uid)
    const afterRoom = afterState?.rooms.find(r => r.workspaceId === workspaceId)
    const afterPrior = afterRoom?.messages.find(m => m.id === messageId && m.role === "user")
    const stillUncertain = afterState?.intents.find(intent =>
      intent.roomId === workspaceId && intent.messageId === beforePrior.id && intent.phase === "uncertain")
    if (stillUncertain) {
      throw new Error(unconfirmedDeliveryError)
    }
    if (uncertainIntents.length && afterPrior?.state === "assigned") {
      reconciledAlreadySent = true
    }
    if (afterRoom && afterPrior?.state === "failed" && afterState) {
      const candidates = dispatchRecovery(afterRoom, afterState.intents).get(afterPrior.id)
      if (candidates?.length) {
        const workers = await projectWorkers(ctx.rt.deps, uid)
        for (const candidate of candidates) {
          if (missingWorkerDispatch(candidate)) continue
          try {
            retryInspections.set(candidate.id, await inspectDispatchRetryOutcome(workers, candidate, uid))
          } catch {
            retryInspections.set(candidate.id, { outcome: "unconfirmed", error: unconfirmedDeliveryError })
          }
        }
      }
    }
  }
  return { reconciledAlreadySent, retryInspections }
}

/** `send`: accept a new user message or retry a failed one, then route or redispatch it. */
export async function handleSend(ctx: SuperHandlerContext, { uid, workspaceId, arg, actor }: SuperWorkspaceRequest) {
  if (arg.retry !== undefined && typeof arg.retry !== "boolean") throw new Error("Invalid retry option")
  const rawBlocks = superAttachments(arg.attachments)
  const reusedAttachments = parseSuperReusedAttachments(arg.reusedAttachments)
  const reEditOf = arg.reEditOf === undefined ? undefined : identifier(arg.reEditOf)
  const messageId = identifier(arg.messageId)
  if (reEditOf === messageId) throw new Error("Cannot re-edit the same message")
  const store = ctx.rt.deps.attachments
  const trustedPaths = new Set<string>()
  const reusedBlocks: SuperAttachment[] = []
  if (reusedAttachments?.length) {
    if (!store) throw new Error("This machine does not support workspace attachments")
    const existingRoom = ctx.rt.deps.store.get(uid)?.rooms.find(r => r.workspaceId === workspaceId)
    for (const ref of reusedAttachments) {
      const sourceMsg = existingRoom?.messages.find(item => item.role === "user" && item.id === ref.messageId)
      if (!sourceMsg?.attachments?.[ref.index] || !sourceMsg.attachmentKeys?.length) {
        throw new Error("Attachment unavailable in this conversation")
      }
      const resolved = await store.resolveReused(uid, sourceMsg.attachmentKeys, ref.index)
      reusedBlocks.push(resolved.block)
      if (resolved.trustedPath) trustedPaths.add(resolved.trustedPath)
    }
  }
  const blocks: SuperAttachment[] = [...reusedBlocks, ...rawBlocks]
  if (blocks.length) assertAttachmentBudget(blocks)
  const request: SuperSend = {
    workspaceId, messageId,
    text: arg.text === "" && (blocks.length || arg.retry) ? "" : text(arg.text),
    replyTo: arg.replyTo === undefined ? undefined : identifier(arg.replyTo),
    ...(reEditOf && { reEditOf }),
    command: commandTarget(arg.command),
    timeZone: validTimeZone(arg.timeZone),
  }
  request.mentions = workspaceMentions(request.text, arg.mentions)
  const hasSkills = selectedSkills(request.mentions).length > 0
  if (hasSkills && !request.command) throw new Error("Select a Worker provider for this skill.")
  if (request.command && !superWorkerCommandName(request.text) && !hasSkills) throw new Error("Enter a worker slash command or select a skill.")
  if (hasSkills) composerSkillText(request.text, request.mentions!, request.command!.provider)
  const key = blocks.length && store ? store.key(request.messageId, blocks) : undefined
  if (blocks.length) {
    if (!store || !key) throw new Error("This machine does not support workspace attachments")
    const existing = ctx.rt.deps.store.get(uid)
    const room = existing?.rooms.find(r => r.workspaceId === workspaceId)
    if (existing?.rooms.some(r => r !== room && r.messages.some(m => m.id === request.messageId))) throw new Error("Message ID already used in a different workspace")
    if (request.replyTo && !room?.messages.some(m => m.id === request.replyTo) && !room?.feedbackItems?.some(f => f.itemId === request.replyTo)) throw new Error("Quoted message is outside this workspace conversation")
    const accepted = room?.messages.find(m => m.id === request.messageId)
    if (arg.retry && !accepted) throw new Error("Unknown message to retry")
    if (accepted && (accepted.attachmentKeys?.[0] !== key || accepted.text !== request.text || accepted.replyTo !== request.replyTo || accepted.reEditOf !== request.reEditOf)) throw new Error("Message ID already used for a different request")
    if (!accepted && request.reEditOf) {
      if (!room || !ctx.rt.isConfirmedStoppedTurn(room, existing?.intents ?? [], request.reEditOf)) {
        throw new Error("Only a confirmed stopped request can be re-edited")
      }
    }
    await ctx.rt.deps.authorize(actor)
    const roots = workspaceId === null ? [] : knownWorkspace(await ctx.rt.deps.workspaces(uid), workspaceId).roots
    await store.save(uid, key, blocks, roots, trustedPaths)
  }
  const { reconciledAlreadySent, retryInspections } = arg.retry === true
    ? await inspectRetry(ctx, uid, workspaceId, request.messageId)
    : { reconciledAlreadySent: false, retryInspections: new Map<string, DispatchRetryInspection>() }
  let unconfirmedRetryError: string | undefined
  const accepted = await ctx.rt.transaction(uid, state => {
    const room = roomFor(state, workspaceId, ctx.rt.defaultExecutorProvider(uid))
    const prior = room.messages.find(message => message.id === request.messageId)
    if (prior) {
      if (prior.role !== "user" || prior.text !== request.text || prior.replyTo !== request.replyTo ||
        prior.reEditOf !== request.reEditOf ||
        ((!arg.retry || request.command) && !sameCommandTarget(prior.command, request.command)) ||
        ((!arg.retry || arg.mentions !== undefined) && !isDeepStrictEqual(prior.mentions, request.mentions)) ||
        ((!arg.retry || key !== undefined) && prior.attachmentKeys?.[0] !== key)) throw new Error("Message ID already used for a different request")
      if (arg.retry === true) {
        if (reconciledAlreadySent && prior.state === "assigned") return false
        ctx.rt.checkTicketTarget(room, prior.correctedTicketId ?? ticketOfQuote(room, room.messages.find(item => item.id === prior.replyTo), prior.replyTo))
        const recovery = prior.state === "failed" ? dispatchRecovery(room, state.intents).get(prior.id) : undefined
        if (recovery) {
          const configured = ctx.rt.deps.providers()
          const toSchedule: DispatchIntent[] = []
          for (const intent of recovery) {
            const ticket = room.tickets.find(item => item.id === intent.ticketId)!
            const inspection = retryInspections.get(intent.id)
            if (inspection?.session && !intent.sessionId) {
              if (!ctx.rt.workerSessions.has(inspection.session.id)) ctx.rt.workerSessions.set(inspection.session.id, inspection.session)
              bindWorker(room, ticket, inspection.session)
              intent.sessionId = inspection.session.id
              intent.workspaceId = inspection.session.workspaceId
              ticket.executionWorkspaceId = inspection.session.workspaceId
            }
            if (inspection?.outcome === "delivered") {
              intent.phase = "sent"
              intent.inputId = inspection.inputId
              intent.error = undefined
              if (ticket.status === "blocked") delete ticket.status
              recoverObjectiveDispatch(room, ticket, intent)
              continue
            }
            if (inspection?.outcome === "unconfirmed") {
              intent.phase = "uncertain"
              intent.error = inspection.error || unconfirmedDeliveryError
              unconfirmedRetryError = intent.error
              continue
            }
            const readOnly = intent.readOnly === true || ticket.readOnly === true
            let provider = intent.provider
            if (intent.sessionId) {
              provider = ticket.provider || intent.provider
            } else if (missingWorkerDispatch(intent) || !configured.some(p => p.id === provider)) {
              provider = prior.command?.provider ?? ctx.rt.defaultProvider(uid, room)
              if (!configured.some(p => p.id === provider)) throw new Error(missingWorkerProvider)
            }
            ticket.provider = provider
            ticket.status = "queued"
            if (ticket.summary === intent.error) ticket.summary = ""
            intent.workerSelection = !intent.sessionId ? effectiveWorkerSelection(room, provider, readOnly) : undefined
            if (readOnly) {
              ticket.readOnly = true
              intent.readOnly = true
            }
            if (inspection?.rotateCreateId && !intent.sessionId) intent.createId = randomUUID()
            if (inspection?.rotateSubmitId) intent.submitId = randomUUID()
            intent.provider = provider
            intent.actor = actor
            recoverObjectiveDispatch(room, ticket, intent)
            intent.phase = "planned"
            intent.error = undefined
            toSchedule.push(intent)
          }
          if (unconfirmedRetryError) {
            prior.state = "uncertain"
            prior.reason = unconfirmedRetryError
            prior.failureCode = undefined
            prior.retryable = undefined
            return false
          }
          prior.state = "assigned"
          prior.reason = undefined
          prior.failureCode = undefined
          prior.retryable = undefined
          return toSchedule
        }
        if (prior.state !== "failed" || !prior.retryable || state.intents.some(intent => intent.messageId === prior.id && intent.roomId === workspaceId)) {
          throw new Error("This message cannot be safely retried.")
        }
        prior.state = "routing"; prior.reason = undefined; prior.retryable = undefined
        prior.actor = actor; prior.revision = (prior.revision || 0) + 1
        return true
      }
      return false
    }
    if (arg.retry === true) throw new Error("Unknown message to retry")
    if (state.rooms.some(other => other !== room && other.messages.some(message => message.id === request.messageId))) {
      throw new Error("Message ID already used in a different workspace")
    }
    if (request.reEditOf && !ctx.rt.isConfirmedStoppedTurn(room, state.intents, request.reEditOf)) {
      throw new Error("Only a confirmed stopped request can be re-edited")
    }
    if (request.replyTo && !room.messages.some(message => message.id === request.replyTo) && !room.feedbackItems?.some(item => item.itemId === request.replyTo)) throw new Error("Quoted message is outside this workspace conversation")
    ctx.rt.checkTicketTarget(room, ticketOfQuote(room, room.messages.find(item => item.id === request.replyTo), request.replyTo))
    if (request.command) {
      const baseRoom = roomWithArchives(room, ctx.rt.workerSessions)
      const expected = superWorkerCommandTarget({ ...baseRoom, messageTicketLinks: resolveRoomMessageLinks(baseRoom), provider: ctx.rt.defaultProvider(uid, room), ...(room.feedbackItems?.length ? { feedback: { cursor: 0, previewGeneration: "", items: room.feedbackItems, processes: [] } } : {}) }, request.replyTo)
      // Session configuration can already reflect a provider change made in the
      // Worker itself. The live registration and catalog are checked before dispatch.
      if (expected.sessionId) expected.provider = request.command.provider
      if (!sameCommandTarget(request.command, expected)) throw new Error("The command target has changed. Select the worker command again.")
    }
    const style = !request.command ? adhdCommand(request.text) : undefined
    if (style) room.adhdEnabled = style.enabled
    const styleOnly = !!style && !style.task && !key && !request.mentions?.length
    note(room, request.text, { id: request.messageId, role: "user", state: styleOnly ? "answered" : "routing", replyTo: request.replyTo, ...(request.reEditOf && { reEditOf: request.reEditOf }), actor, revision: 0,
      ...((style || room.adhdEnabled) && { adhdEnabled: !!room.adhdEnabled }),
      ...(request.timeZone && { clientTimeZone: request.timeZone }),
      ...(request.command && { command: request.command }), ...(request.mentions && { mentions: request.mentions }),
      ...(key ? { attachmentKeys: [key], attachments: blocks.map(attachmentInfo) } : {}) })
    if (styleOnly) {
      const reply = note(room, style.enabled ? "ADHD mode is on for this conversation." : "ADHD mode is off.", {
        sourceMessageId: request.messageId, adhdModeNotice: style.enabled ? "enabled" : "disabled",
      })
      bumpVisibleSeq(room, reply)
      return false
    }
    return true
  })
  ctx.rt.feedback.notifySnapshotDirty(uid, workspaceId, request.messageId)
  if (unconfirmedRetryError) throw new Error(unconfirmedRetryError)
  if (Array.isArray(accepted)) {
    for (const intent of accepted) {
      if (intent.sessionId) ctx.rt.watch(uid, intent.sessionId)
      ctx.lifecycle.scheduleDispatch(uid, intent)
    }
  } else if (accepted) ctx.routes.scheduleRoute(uid, workspaceId, request.messageId)
}
