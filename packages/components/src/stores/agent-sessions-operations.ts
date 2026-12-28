import type { AgentCommand, AgentMethods, AgentReceipt, AgentSessionUpdate, AgentSnapshot } from "@deskfleet/protocol/agent"
import { isSnapshotReference, returnsSessionUpdate } from "@deskfleet/protocol/agent-command-results"
import { cloneFnJSON } from "@vueuse/core"
import { markRaw, ref, type Ref } from "vue"
import { isActiveSessionLimitError } from "../composables/useActiveSessionLimit.ts"
import type { ComposerAttachment } from "../services/composer-attachments.ts"
import type { ComposerMention } from "../services/composer-mentions.ts"
import { messageOf, type AgentCall, type AgentMutationMethod, type PendingAgentOperation, type SubmittedAgentDraft } from "./agent-sessions-shared.ts"

interface AgentSessionOperationsOptions {
  call: AgentCall
  drafts: Ref<Record<string, string>>
  draftAttachments: Ref<Record<string, ComposerAttachment[]>>
  draftMentions: Ref<Record<string, ComposerMention[]>>
  draftErrors: Ref<Record<string, string>>
  sessionUpdated(update: AgentSessionUpdate): void
  snapshotReceived(snapshot: AgentSnapshot, method: PendingAgentOperation["method"]): void
  deleted(id: string): void
  refreshActive(id: string): Promise<void>
}

/**
 * Idempotent command ledger: each mutation keeps its operation identity until the
 * daemon confirms it, so a lost response can be checked or replayed without duplication.
 */
export function useAgentSessionOperations({ call, drafts, draftAttachments, draftMentions, draftErrors, sessionUpdated, snapshotReceived, deleted, refreshActive }: AgentSessionOperationsOptions) {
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
    const requestParams = markRaw(cloneFnJSON({ ...params, operationId }))
    const sessionId = "sessionId" in requestParams ? requestParams.sessionId as string : undefined
    operations.value[operationId] = { operationId, sessionId, method, text,
      ...(text !== undefined && sessionId ? {
        attachmentIds: submittedDraft ? [...submittedDraft.attachmentIds] : (draftAttachments.value[sessionId] ?? []).map(item => item.id),
        mentionSnapshot: JSON.stringify(submittedDraft?.mentions ?? draftMentions.value[sessionId] ?? []),
      } : {}),
      workspaceId: "workspaceId" in requestParams ? requestParams.workspaceId as string : undefined, params: requestParams }
    // Navigation can open this Session and reconcile the receipt before
    // the original call times out. Do not resurrect a confirmed first draft.
    const issued = operations.value[operationId]!
    try {
      const result = await call(method, requestParams as AgentMethods[M]["params"])
      completeOperation(operationId)
      return result
    } catch (reason) {
      if (method === "_deskfleet/input/submit" && issued.result) return issued.result as AgentMethods[M]["result"]
      const pending = operations.value[operationId]
      if (pending?.result && (pending.method === "_deskfleet/session/create" || pending.method === "_deskfleet/session/fork")) {
        const result = await resolveCommandResult(pending.result)
        completeOperation(operationId)
        return result as AgentMethods[M]["result"]
      }
      if (isActiveSessionLimitError(reason)) delete operations.value[operationId]
      else if (pending) pending.error = messageOf(reason)
      throw reason
    }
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
        ? await call(method, pending.params as AgentMethods[typeof method]["params"])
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
      const result = await call(pending.method, pending.params as AgentMethods[typeof pending.method]["params"])
      if (pending.method === "_deskfleet/input/submit") pending.result = result
      return await received(result)
    } finally {
      if (!updateOnly && refreshSession && pending.sessionId && pending.method !== "_deskfleet/session/delete") await refreshActive(pending.sessionId)
    }
  }
  return { operations, completeOperation, commandReceived, mutation, checkOperation, reconcileOperations }
}
