import { getActivePinia } from "pinia"
import { computed, toValue, type MaybeRefOrGetter } from "vue"
import type { FileTarget } from "@deskfleet/client/files"
import type { AgentActor, AgentInput, AgentSessionRecord } from "@deskfleet/protocol/agent"
import { useAccountSession } from "./useAccountSession.ts"
import { usePlatformClient } from "./usePlatformClient.ts"
import { hasIncompleteAttachmentUploads, hasSubmittableText, invalidateDraftAttachmentUploads, previewPromptContent, sessionTitleFromDraft, type ComposerAttachment } from "../services/composer-attachments.ts"
import { commandDraft, type ComposerMention } from "../services/composer-mentions.ts"
import { buildComposerPrompt } from "../services/composer-prompt.ts"
import { commentThreadsToBlocks, isPendingCommentThread } from "../services/inline-comments.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useInlineCommentsStore } from "../stores/inline-comments.ts"

export interface CreatedDraftSession { id: string; provider: string; lifecycle?: AgentSessionRecord["lifecycle"] }
export interface CreateWithDraftOptions {
  machineId: string
  create: (title: string) => Promise<CreatedDraftSession>
  afterCreate?: (sessionId: string, title: string) => Promise<void>
  onTransition?: (sessionId: string) => Promise<void> | void
}

export function useSessionDraft(key: MaybeRefOrGetter<string>, resourceTarget: MaybeRefOrGetter<FileTarget | undefined>) {
  const client = usePlatformClient()
  const account = useAccountSession()
  const agents = useAgentSessionsStore()
  const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
  const draft = computed({ get: () => agents.drafts[toValue(key)] ?? "", set: value => { agents.drafts[toValue(key)] = value } })
  const attachments = computed({ get: () => agents.draftAttachments[toValue(key)] ?? [], set: value => { agents.draftAttachments[toValue(key)] = value } })
  const mentions = computed({ get: () => agents.draftMentions[toValue(key)] ?? [], set: value => { agents.draftMentions[toValue(key)] = value } })
  const pendingSubmission = computed(() => Object.values(agents.operations).find(operation =>
    operation.sessionId === toValue(key) && operation.method === "_deskfleet/input/submit" && operation.text === draft.value))

  // A backlog command only needs a Session ID. The daemon validates the
  // current lifecycle and execution context before accepting it.
  function canSubmitToSession(id: string, { allowProvisioning = false } = {}): boolean {
    const view = agents.views[id]
    if (agents.state !== "connected" || !view || view.error || pendingSubmission.value) return false
    const listed = agents.sessions[id]
    // A list refresh can omit provider session details. Once subscribed,
    // use the snapshot for resume capability, even while history catches up.
    const session = view.snapshot?.session ?? listed
    if (session?.id !== id || session.archiveState !== "active" || (listed && listed.archiveState !== "active")) return false
    if (session.lifecycle !== "ready") return allowProvisioning && session.lifecycle === "provisioning"
    return !session.providerSessionId || !!session.capabilities?.resume || view.snapshot?.runs.at(-1)?.state === "running"
  }

  const canSubmitDraft = () => (
    hasSubmittableText(draft.value, attachments.value)
    || Boolean(inlineComments?.pendingThreads(toValue(key)).length)
  ) && !hasIncompleteAttachmentUploads(attachments.value, toValue(resourceTarget))
  const resolvePrompt = (sessionId: string, providerId: string, text: string, items: ComposerAttachment[], refs: ComposerMention[], target: FileTarget | undefined) =>
    items.length || refs.length
      ? buildComposerPrompt({ draft: text, attachments: items, mentions: refs, providerId, sessionId, target, filesApi: client.files, resolveReferences: agents.resolveComposerReferences })
      : Promise.resolve(text)

  async function submitToSession(sessionId: string, delivery: "backlog" | "steer", turnId?: string, providerId?: string): Promise<boolean> {
    const fileTarget = toValue(resourceTarget)
    if (agents.preparingDrafts[sessionId] || pendingSubmission.value || hasIncompleteAttachmentUploads(attachments.value, fileTarget)) return false
    delete agents.draftErrors[sessionId]
    const currentDraft = draft.value, currentAttachments = attachments.value, currentMentions = mentions.value
    const pendingComments = inlineComments ? inlineComments.pendingThreads(sessionId) : []
    const provider = providerId ?? agents.views[sessionId]?.snapshot?.session.provider ?? agents.sessions[sessionId]?.provider ?? ""
    // The view can remount while references resolve. Hold the Session until
    // submit synchronously registers its operation, then let that receipt guard retries.
    agents.preparingDrafts[sessionId] = true
    let submission: ReturnType<typeof agents.submit>
    try {
      const resolved = await resolvePrompt(sessionId, provider, currentDraft, currentAttachments, currentMentions, fileTarget)
      const commentBlocks = commentThreadsToBlocks(pendingComments)
      const content: string | AgentInput["content"] = commentBlocks.length
        ? [...commentBlocks, ...(typeof resolved === "string" ? (resolved.trim() ? [{ type: "text" as const, text: resolved }] : []) : resolved)]
        : resolved
      const intent = commandDraft(typeof content === "string" ? content : content.find(block => block.type === "text")?.text ?? "") ? "backlog" : delivery
      submission = agents.submit(sessionId, content, intent, intent === "steer" ? turnId : undefined, currentDraft, { mentions: currentMentions, attachmentIds: currentAttachments.map(item => item.id) })
    } finally {
      delete agents.preparingDrafts[sessionId]
    }
    try {
      await submission
    } catch (reason) {
      if (invalidateDraftAttachmentUploads(currentAttachments) && agents.draftAttachments[sessionId]) {
        agents.draftAttachments[sessionId] = [...agents.draftAttachments[sessionId]!]
      }
      throw reason
    }
    if (pendingComments.length) inlineComments?.markSubmitted(sessionId, pendingComments.map(item => item.id))
    return true
  }

  async function createAndSubmit(options: CreateWithDraftOptions): Promise<void> {
    const sourceKey = toValue(key), text = draft.value, currentAttachments = attachments.value, currentMentions = mentions.value, fileTarget = resourceTarget && toValue(resourceTarget)
    const pendingComments = inlineComments ? inlineComments.pendingThreads(sourceKey) : []
    if ((!hasSubmittableText(text, currentAttachments) && !pendingComments.length) || hasIncompleteAttachmentUploads(currentAttachments, fileTarget)) return
    const submittedDraft = { mentions: currentMentions, attachmentIds: currentAttachments.map(item => item.id) }
    const title = pendingComments.length && !hasSubmittableText(text, currentAttachments)
      ? sessionTitleFromDraft(pendingComments[0]!.label, currentAttachments)
      : sessionTitleFromDraft(text, currentAttachments)
    // A new-session surface can remount while creation or route resolution
    // is still in flight. Only the original owner can dispatch this draft.
    if (agents.preparingDrafts[sourceKey]) return
    agents.preparingDrafts[sourceKey] = true
    let preparingSessionId: string | undefined
    function releasePreparation() {
      if (preparingSessionId) delete agents.preparingDrafts[preparingSessionId]
      preparingSessionId = undefined
    }
    try {
      const created = await options.create(title)
      const id = created.id
      preparingSessionId = id
      agents.preparingDrafts[id] = true
      await options.afterCreate?.(id, title)
      const relocatedComments = inlineComments ? inlineComments.moveSession(sourceKey, id) : []
      const pendingForSession = relocatedComments.filter(isPendingCommentThread)
      const canStartPrompt = created.lifecycle === "ready" || created.lifecycle === "provisioning"
      if (canStartPrompt) {
        const userId = account?.account.value.user?.id
        const author: AgentActor = userId ? { kind: "user", userId, sourceMachine: { originId: "", id: options.machineId } } : { kind: "local_token", sourceMachine: { originId: "", id: options.machineId } }
        const commentBlocks = commentThreadsToBlocks(pendingForSession)
        const preview = previewPromptContent(text, currentAttachments)
        agents.optimisticInputs[id] = {
          id: "optimistic",
          sessionId: id,
          submissionCommandId: "",
          author,
          content: commentBlocks.length ? [...commentBlocks, ...preview] : preview,
          acceptedSeq: "0",
          state: "pending",
          requestedDelivery: "backlog",
          createdAt: new Date().toISOString(),
        }
      } else {
        agents.drafts[id] = text; agents.draftAttachments[id] = currentAttachments; agents.draftMentions[id] = currentMentions
      }
      if (agents.drafts[sourceKey] === text && JSON.stringify(agents.draftMentions[sourceKey] ?? []) === JSON.stringify(currentMentions)) agents.drafts[sourceKey] = ""
      if (agents.draftAttachments[sourceKey] === currentAttachments) agents.draftAttachments[sourceKey] = []
      if (agents.draftMentions[sourceKey] === currentMentions) agents.draftMentions[sourceKey] = []
      // The daemon already assigned this Session. A slow or rejected route
      // must neither strand the optimistic input nor cause a second create.
      const transition = Promise.resolve().then(() => options.onTransition?.(id))
      // A rejected or disconnected submission remains in the Session draft for reconciliation.
      const deliver = async () => {
        try {
          if (!canStartPrompt) return
          const resolved = await resolvePrompt(id, created.provider, text, currentAttachments, currentMentions, fileTarget)
          const commentBlocks = commentThreadsToBlocks(pendingForSession)
          const content: string | AgentInput["content"] = commentBlocks.length
            ? [...commentBlocks, ...(typeof resolved === "string" ? (resolved.trim() ? [{ type: "text" as const, text: resolved }] : []) : resolved)]
            : resolved
          const submission = agents.submit(id, content, "backlog", undefined, text, submittedDraft)
          releasePreparation()
          await submission
          if (pendingForSession.length) inlineComments?.markSubmitted(id, pendingForSession.map(item => item.id))
        } catch (reason) {
          delete agents.optimisticInputs[id]
          invalidateDraftAttachmentUploads(currentAttachments)
          if (!agents.drafts[id]) agents.drafts[id] = text
          if (!agents.draftAttachments[id]?.length && currentAttachments.length) agents.draftAttachments[id] = [...currentAttachments]
          if (!agents.draftMentions[id]?.length && currentMentions.length) agents.draftMentions[id] = currentMentions
          agents.draftErrors[id] = reason instanceof Error ? reason.message : String(reason)
        } finally { releasePreparation() }
      }
      const [route, sent] = await Promise.allSettled([transition, deliver()])
      if (sent.status === "rejected") throw sent.reason
      if (route.status === "rejected") throw route.reason
    } finally {
      delete agents.preparingDrafts[sourceKey]
      releasePreparation()
    }
  }

  return { draft, attachments, mentions, canSubmitDraft, pendingSubmission, canSubmitToSession, submitToSession, createAndSubmit }
}
