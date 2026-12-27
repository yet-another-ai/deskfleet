import { useStorage } from "@vueuse/core"
import { defineStore } from "pinia"
import { ref, shallowRef } from "vue"
import { getActiveCommentsSdk, getActivePreviewSdk } from "../core/container.ts"
import { pendingCommentLocate, pulseComment, type CommentLocateRequest } from "../composables/useInlineComments.ts"
import {
  hasCommentBody,
  isPendingCommentThread,
  type CommentAuthor,
  type CommentMessage,
  type CommentThread,
  type CreateCommentThreadInput,
} from "../services/inline-comments.ts"
import type { useLayoutStore } from "./layout.ts"

let locateSeq = 0

export const INLINE_COMMENTS_STORAGE_KEY = "deskfleet.inline-comments"

function isCommentThread(value: unknown): value is CommentThread {
  if (!value || typeof value !== "object") return false
  const thread = value as Partial<CommentThread>
  return typeof thread.id === "string"
    && typeof thread.sessionId === "string"
    && typeof thread.label === "string"
    && typeof thread.uri === "string"
    && typeof thread.quote === "string"
    && (thread.status === "draft" || thread.status === "submitted" || thread.status === "resolved")
    && Array.isArray(thread.messages)
    && thread.anchor !== undefined
}

/** Keep draft threads across reloads; drop empty drafts and already-submitted history. */
export function sanitizePersistedThreads(raw: unknown): Record<string, CommentThread[]> {
  if (!raw || typeof raw !== "object") return {}
  const next: Record<string, CommentThread[]> = {}
  for (const [sessionId, threads] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(threads)) continue
    const kept = threads.filter((thread): thread is CommentThread => {
      if (!isCommentThread(thread) || thread.sessionId !== sessionId) return false
      return thread.status === "draft" && hasCommentBody(thread)
    })
    if (kept.length) next[sessionId] = kept
  }
  return next
}

/** Session-scoped store for inline comment threads across Changes and Previews. */
export const useInlineCommentsStore = defineStore("inline-comments", () => {
  const threadsBySession = useStorage<Record<string, CommentThread[]>>(
    INLINE_COMMENTS_STORAGE_KEY,
    {},
    undefined,
    {
      writeDefaults: false,
      flush: "sync",
      serializer: {
        read: raw => sanitizePersistedThreads(JSON.parse(raw)),
        write: value => JSON.stringify(sanitizePersistedThreads(value)),
      },
    },
  )
  const activeThreadId = ref<string | null>(null)
  const hoveredThreadId = ref<string | null>(null)
  const pulsedThreadId = ref<string | null>(null)
  const pendingLocate = shallowRef<CommentLocateRequest | null>(null)
  let pulseTimer: ReturnType<typeof setTimeout> | undefined

  const threadsForSession = (sessionId: string) => threadsBySession.value[sessionId] ?? []
  const pendingThreads = (sessionId: string) => threadsForSession(sessionId).filter(isPendingCommentThread)
  const threadsForTarget = (sessionId: string, targetKey: string) =>
    threadsForSession(sessionId).filter(thread => thread.anchor.targetKey === targetKey)
  const findThread = (sessionId: string, threadId: string) =>
    threadsForSession(sessionId).find(thread => thread.id === threadId)
  const isThreadActive = (threadId: string) => hoveredThreadId.value === threadId || pulsedThreadId.value === threadId

  function writeSession(sessionId: string, next: CommentThread[]): void {
    if (next.length) threadsBySession.value = { ...threadsBySession.value, [sessionId]: next }
    else {
      const { [sessionId]: _removed, ...rest } = threadsBySession.value
      threadsBySession.value = rest
    }
  }

  /** Move draft/pending threads from a new-session draft key onto the created Session. */
  function moveSession(fromSessionId: string, toSessionId: string): CommentThread[] {
    if (fromSessionId === toSessionId) return threadsForSession(toSessionId)
    const moving = threadsForSession(fromSessionId)
    if (!moving.length) return []
    const now = new Date().toISOString()
    const relocated = moving.map(thread => ({ ...thread, sessionId: toSessionId, updatedAt: now }))
    writeSession(fromSessionId, [])
    writeSession(toSessionId, [...threadsForSession(toSessionId), ...relocated])
    return relocated
  }

  function patchThread(sessionId: string, threadId: string, updater: (thread: CommentThread, now: string) => CommentThread | null): CommentThread | undefined {
    const now = new Date().toISOString()
    let result: CommentThread | undefined
    const next = threadsForSession(sessionId).map(thread => {
      if (thread.id !== threadId) return thread
      const updated = updater(thread, now)
      if (!updated) return thread
      result = updated
      return updated
    })
    if (result) writeSession(sessionId, next)
    return result
  }

  function pulseThread(threadId: string): void {
    clearTimeout(pulseTimer)
    pulsedThreadId.value = threadId
    pulseComment(threadId)
    pulseTimer = setTimeout(() => { if (pulsedThreadId.value === threadId) pulsedThreadId.value = null }, 1600)
  }

  function createThread(input: CreateCommentThreadInput): CommentThread {
    const now = new Date().toISOString()
    const trimmed = input.body?.trim()
    const thread: CommentThread = {
      id: input.id ?? crypto.randomUUID(),
      sessionId: input.sessionId,
      anchor: input.anchor,
      label: input.label,
      uri: input.uri,
      quote: input.quote,
      ...(input.previewImage ? { previewImage: input.previewImage } : {}),
      status: input.status ?? "draft",
      messages: trimmed ? [{ id: crypto.randomUUID(), author: input.author ?? "user", body: trimmed, createdAt: now }] : [],
      createdAt: now,
      updatedAt: now,
    }
    writeSession(input.sessionId, [...threadsForSession(input.sessionId), thread])
    activeThreadId.value = thread.id
    return thread
  }

  const saveDraftBody = (sessionId: string, threadId: string, body: string) => {
    const trimmed = body.trim()
    return patchThread(sessionId, threadId, (thread, now) => ({
      ...thread,
      status: "draft",
      updatedAt: now,
      messages: thread.messages.length
        ? thread.messages.map((m, i) => i === 0 ? { ...m, body: trimmed, updatedAt: now } : m)
        : trimmed ? [{ id: crypto.randomUUID(), author: "user", body: trimmed, createdAt: now }] : [],
    }))
  }

  function addReply(sessionId: string, threadId: string, body: string, author: CommentAuthor = "user"): CommentMessage | undefined {
    const trimmed = body.trim()
    if (!trimmed) return undefined
    let created: CommentMessage | undefined
    patchThread(sessionId, threadId, (thread, now) => {
      created = { id: crypto.randomUUID(), author, body: trimmed, createdAt: now }
      return { ...thread, status: author === "user" ? "draft" : thread.status, messages: [...thread.messages, created], updatedAt: now }
    })
    return created
  }

  const updateMessage = (sessionId: string, threadId: string, messageId: string, body: string) => {
    const trimmed = body.trim()
    if (!trimmed) return false
    return Boolean(patchThread(sessionId, threadId, (thread, now) => {
      if (!thread.messages.some(m => m.id === messageId)) return null
      return { ...thread, updatedAt: now, messages: thread.messages.map(m => m.id === messageId ? { ...m, body: trimmed, updatedAt: now } : m) }
    }))
  }

  function removeThread(sessionId: string, threadId: string): boolean {
    const current = threadsForSession(sessionId)
    const next = current.filter(thread => thread.id !== threadId)
    if (next.length === current.length) return false
    writeSession(sessionId, next)
    if (activeThreadId.value === threadId) activeThreadId.value = null
    if (hoveredThreadId.value === threadId) hoveredThreadId.value = null
    if (pulsedThreadId.value === threadId) pulsedThreadId.value = null
    return true
  }

  function deleteMessage(sessionId: string, threadId: string, messageId: string): boolean {
    const thread = findThread(sessionId, threadId)
    if (!thread) return false
    const remaining = thread.messages.filter(m => m.id !== messageId)
    if (remaining.length === thread.messages.length) return false
    return remaining.length ? Boolean(patchThread(sessionId, threadId, (item, now) => ({ ...item, messages: remaining, updatedAt: now }))) : removeThread(sessionId, threadId)
  }

  const discardIfEmpty = (sessionId: string, threadId: string) => {
    const thread = findThread(sessionId, threadId)
    return Boolean(thread && !hasCommentBody(thread) && removeThread(sessionId, threadId))
  }

  const resolveThread = (sessionId: string, threadId: string) =>
    Boolean(patchThread(sessionId, threadId, (thread, now) => thread.status === "resolved" ? null : { ...thread, status: "resolved", updatedAt: now }))

  const reopenThread = (sessionId: string, threadId: string) =>
    Boolean(patchThread(sessionId, threadId, (thread, now) => thread.status !== "resolved" ? null : { ...thread, status: "submitted", updatedAt: now }))

  function markSubmitted(sessionId: string, threadIds: readonly string[]): void {
    if (!threadIds.length) return
    const ids = new Set(threadIds)
    const now = new Date().toISOString()
    let changed = false
    const next = threadsForSession(sessionId).map(thread => {
      if (!ids.has(thread.id) || thread.status !== "draft") return thread
      changed = true
      return {
        ...thread,
        status: "submitted" as const,
        updatedAt: now,
        messages: thread.messages.map(m => m.sentAt || m.author === "agent" ? m : { ...m, sentAt: now }),
      }
    })
    if (changed) writeSession(sessionId, next)
  }

  function locateThread(sessionId: string, threadId: string, layout?: ReturnType<typeof useLayoutStore>): boolean {
    const thread = findThread(sessionId, threadId)
    if (!thread) return false
    const origin = thread.anchor.origin
    if (origin?.kind === "preview") {
      const { window } = origin
      const sdk = getActivePreviewSdk()
      const target = sessionId ? { sessionId } : undefined
      if (window.kind === "preview") sdk?.openPreview(window.item, { reuseExisting: true, target })
      else sdk?.openResource(window.item, { reuseExisting: true, target })
    }
    else if (origin?.kind === "git-diff") layout?.requestDetailsOpen()
    else if (origin?.kind === "plugin") {
      getActiveCommentsSdk()?.resolveOrigin(origin.originId)?.locate?.({ sessionId, attachmentId: thread.id, comment: thread.anchor, params: origin.params ?? {} })
    }
    const request: CommentLocateRequest = { seq: ++locateSeq, id: thread.id, sessionId, comment: thread.anchor }
    pendingLocate.value = pendingCommentLocate.value = request
    activeThreadId.value = thread.id
    pulseThread(thread.id)
    return true
  }

  function clearLocate(seq: number): void {
    if (pendingLocate.value?.seq === seq) pendingLocate.value = null
    if (pendingCommentLocate.value?.seq === seq) pendingCommentLocate.value = null
  }

  return {
    threadsBySession, activeThreadId, hoveredThreadId, pulsedThreadId, pendingLocate,
    threadsForSession, pendingThreads, threadsForTarget, findThread, isThreadActive, pulseThread,
    createThread, saveDraftBody, addReply, updateMessage, deleteMessage, removeThread,
    discardIfEmpty, resolveThread, reopenThread, markSubmitted, moveSession, locateThread, clearLocate,
    clearSession: (sessionId: string) => writeSession(sessionId, []),
  }
})
