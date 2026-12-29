import type { AgentCommand, AgentMethods, AgentReceipt, AgentSessionUpdate, AgentSnapshot } from "@deskfleet/protocol/agent"
import { isSnapshotReference, returnsSessionUpdate } from "@deskfleet/protocol/agent-command-results"
import { cloneFnJSON } from "@vueuse/core"
import { markRaw, ref } from "vue"
import { isActiveSessionLimitError } from "../composables/useActiveSessionLimit.ts"
import type { ComposerAttachment } from "../services/composer-attachments.ts"
import type { ComposerMention } from "../services/composer-mentions.ts"
import { messageOf, type AgentCall, type AgentMutationMethod, type PendingAgentOperation, type SubmittedAgentDraft } from "./agent-sessions-shared.ts"

export interface AgentSessionOperationsOptions {
  call: AgentCall
  sessionUpdated(update: AgentSessionUpdate): void
  snapshotReceived(snapshot: AgentSnapshot, method?: PendingAgentOperation["method"]): void
  deleted(id: string): void
  refreshActive(id: string): Promise<void>
}

// The title comes from editable prompt text. All other create parameters,
// including provider-specific options, bind the draft to an execution target.
// Preserve directory order while ignoring object property insertion order.
function creationTarget(params: Record<string, unknown>): string {
  return JSON.stringify({ ...params, operationId: undefined, title: undefined }, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

/**
 * Idempotent command ledger: each mutation keeps its operation identity until the
 * daemon confirms it, so a lost response can be checked or replayed without duplication.
 */
export function useAgentSessionOperations({ call, sessionUpdated, snapshotReceived, deleted, refreshActive }: AgentSessionOperationsOptions) {
  const drafts = ref<Record<string, string>>({})
  const draftAttachments = ref<Record<string, ComposerAttachment[]>>({})
  const draftMentions = ref<Record<string, ComposerMention[]>>({})
  const draftErrors = ref<Record<string, string>>({})
  const operations = ref<Record<string, PendingAgentOperation>>({})
  function completeOperation(operationId: string): void {
    const pending = operations.value[operationId]
    if (!pending) return
    if (pending.text !== undefined && pending.sessionId) {
      delete draftErrors.value[pending.sessionId]
      if ((drafts.value[pending.sessionId] ?? "") === pending.text
        && JSON.stringify(draftMentions.value[pending.sessionId] ?? []) === pending.mentionSnapshot) {
        drafts.value[pending.sessionId] = ""
        draftMentions.value[pending.sessionId] = []
      }
      draftAttachments.value[pending.sessionId] = (draftAttachments.value[pending.sessionId] ?? []).filter(item => !pending.attachmentIds?.includes(item.id))
    }
    delete operations.value[operationId]
    if (pending.method === "_deskfleet/session/delete" && pending.sessionId) deleted(pending.sessionId)
  }
  // A completed command can arrive without an input ID. Its own identifiers
  // still form a receipt, including when it wins the race with the submit RPC.
  function completedResult(pending: PendingAgentOperation, command: AgentCommand): unknown {
    if (pending.method !== "_deskfleet/input/submit" || !pending.sessionId) return command.result
    return command.result ?? { operationId: pending.operationId, commandId: command.id, sessionId: pending.sessionId } satisfies AgentReceipt
  }
  function commandReceived(command: AgentCommand): void {
    const pending = operations.value[command.operationId]
    if (!pending) return
    if (command.status === "accepted") return
    if (command.status === "rejected" || command.status === "failed" || command.status === "uncertain") {
      pending.error = command.error ?? command.status
      return
    }
    // Keep create/fork results until their caller consumes them: a completion
    // event can precede a lost response, and the next attempt must find the same Session.
    if (pending.method === "_deskfleet/session/create" || pending.method === "_deskfleet/session/fork") {
      pending.result = command.result
      return
    }
    if (pending.method === "_deskfleet/input/submit") pending.result = completedResult(pending, command)
    completeOperation(command.operationId)
  }
  // Receipt lookups are independent of the reader. A reconnect may replace
  // a queued lookup, but never the command identity or a newer terminal event.
  const queued = new Map<string, () => boolean>()
  const checking = new Map<string, Promise<unknown>>()
  let running = 0
  async function drainReceipts(): Promise<void> {
    running++
    try {
      for (const [operationId, current] of queued) {
        queued.delete(operationId)
        const pending = operations.value[operationId]
        if (!pending || !current() || checking.has(operationId)) continue
        // This background read can race a live submission on another channel.
        // Only the mutation or a receipt can establish its outcome.
        const command = await call("_deskfleet/command/get", { operationId }).catch(() => null)
        if (command && current() && operations.value[operationId] === pending && !checking.has(operationId)) commandReceived(command)
      }
    } finally { running-- }
  }
  function reconcileOperations(id: string | undefined, current: (sessionId: string) => boolean): void {
    for (const operation of Object.values(operations.value)) {
      const target = operation.sessionId
      if (target && (!id || target === id)) queued.set(operation.operationId, () => current(target))
    }
    while (queued.size && running < 2) void drainReceipts()
  }
  async function mutation<M extends AgentMutationMethod>(
    method: M, params: Omit<AgentMethods[M]["params"], "operationId">, text?: string, submittedDraft?: SubmittedAgentDraft,
  ): Promise<AgentMethods[M]["result"]> {
    const operationId = crypto.randomUUID()
    const requestParams = markRaw(cloneFnJSON({ ...params, operationId })) as PendingAgentOperation["params"]
    const sessionId = requestParams.sessionId as string | undefined
    operations.value[operationId] = { operationId, sessionId, method, text,
      ...(text !== undefined && sessionId ? {
        attachmentIds: submittedDraft ? [...submittedDraft.attachmentIds] : (draftAttachments.value[sessionId] ?? []).map(item => item.id),
        mentionSnapshot: JSON.stringify(submittedDraft?.mentions ?? draftMentions.value[sessionId] ?? []),
      } : {}),
      workspaceId: requestParams.workspaceId as string | undefined, params: requestParams }
    return send(method, operations.value[operationId]!)
  }

  // First attempts and retries send the same saved parameters. A live receipt
  // can settle the draft before the original RPC reports a connection loss.
  async function send<M extends AgentMutationMethod>(method: M, pending: PendingAgentOperation): Promise<AgentMethods[M]["result"]> {
    const { operationId, params } = pending
    delete pending.error
    try {
      const result = await call(method, params)
      completeOperation(operationId)
      return result
    } catch (reason) {
      if (method === "_deskfleet/input/submit" && pending.result) return pending.result as AgentMethods[M]["result"]
      if (pending.result && (method === "_deskfleet/session/create" || method === "_deskfleet/session/fork")) {
        return consumeSnapshot(pending)
      }
      if (isActiveSessionLimitError(reason)) delete operations.value[operationId]
      else pending.error = messageOf(reason)
      throw reason
    }
  }

  // The original RPC may already have removed the entry while a retry was
  // consulting the ledger. The receipt on the captured operation still wins.
  async function consumeSnapshot(pending: PendingAgentOperation): Promise<AgentSnapshot> {
    const snapshot = await resolveCommandResult(pending.result)
    completeOperation(pending.operationId)
    return snapshot as AgentSnapshot
  }

  async function createSession(params: Omit<AgentMethods["_deskfleet/session/create"]["params"], "operationId">): Promise<AgentSnapshot> {
    const pending = Object.values(operations.value).find(op => op.method === "_deskfleet/session/create"
      && op.workspaceId === params.workspaceId && op.params.superAgent === params.superAgent)
    if (!pending) return mutation("_deskfleet/session/create", params)
    const { operationId } = pending
    // A different target supersedes this draft's retry. Retire only the local
    // receipt, leaving any Session already created on the daemon untouched.
    if (creationTarget(params) !== creationTarget(pending.params)) {
      completeOperation(operationId)
      return mutation("_deskfleet/session/create", params)
    }
    const command = pending.result ? undefined : await call("_deskfleet/command/get", { operationId })
    if (command?.status === "completed") pending.result ??= command.result
    if (pending.result) return consumeSnapshot(pending)
    // A missing receipt can race admission. Replay the original wire payload
    // and identity even if the prompt (and thus its derived title) changed.
    if (!command || command.status === "accepted" || command.status === "completed") {
      return send("_deskfleet/session/create", pending)
    }
    delete operations.value[operationId]
    return mutation("_deskfleet/session/create", params)
  }

  function updateWatermark(sessionId: string, throughSeq?: string): Promise<AgentSessionUpdate> | undefined {
    const method = throughSeq === undefined ? "_deskfleet/session/unread" : "_deskfleet/session/read"
    const pending = Object.values(operations.value).find(op =>
      op.method === method && op.sessionId === sessionId && op.params.throughSeq === throughSeq)
    if (pending) return pending.error ? send(method, pending) : undefined
    return throughSeq === undefined
      ? mutation("_deskfleet/session/unread", { sessionId })
      : mutation("_deskfleet/session/read", { sessionId, throughSeq })
  }

  async function resolveCommandResult(result: unknown): Promise<unknown> {
    return isSnapshotReference(result) ? call("_deskfleet/session/subscribe", { sessionId: result.sessionId }) : result
  }
  function checkOperation(operationId: string, options?: { refreshSession?: boolean }): Promise<unknown> {
    const active = checking.get(operationId)
    if (active) return active
    const result = resolveOperation(operationId, options).finally(() => checking.delete(operationId))
    checking.set(operationId, result)
    return result
  }
  async function resolveOperation(operationId: string, { refreshSession = true } = {}): Promise<unknown> {
    const pending = operations.value[operationId]
    if (!pending) return
    const updateOnly = returnsSessionUpdate(pending.method)
    const received = async (result: unknown): Promise<unknown> => {
      const { method } = pending
      // Replaying a completed update reads only its Session record, even after a lost reply.
      const resolved = updateOnly && isSnapshotReference(result)
        ? await call(method, pending.params)
        : await resolveCommandResult(result)
      if (updateOnly) sessionUpdated(resolved as AgentSessionUpdate)
      else if (isSnapshotReference(result) || method === "_deskfleet/session/create"
        || method === "_deskfleet/session/fork" || method === "_deskfleet/session/yolo") {
        snapshotReceived(resolved as AgentSnapshot, method)
      }
      completeOperation(operationId)
      return resolved
    }
    try {
      if (pending.result) return await received(pending.result)
      const command = await call("_deskfleet/command/get", { operationId })
      if (command && ["failed", "rejected", "uncertain"].includes(command.status)) {
        delete operations.value[operationId]
        throw new Error(command.error ?? command.status)
      }
      if (command?.status === "completed") {
        pending.result = completedResult(pending, command)
        return await received(pending.result)
      }
      // Reuse the exact request identity when the first response was lost. The
      // daemon serializes duplicates, including a request still being accepted.
      const result = await call(pending.method, pending.params)
      if (pending.method === "_deskfleet/input/submit") pending.result = result
      return await received(result)
    } finally {
      if (!updateOnly && refreshSession && pending.sessionId && pending.method !== "_deskfleet/session/delete") await refreshActive(pending.sessionId)
    }
  }
  return {
    operations, commandReceived, mutation, reconcileOperations, createSession, updateWatermark,
    drafts, draftAttachments, draftMentions, draftErrors, checkOperation,
  }
}
