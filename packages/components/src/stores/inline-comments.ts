import { useEventListener } from "@vueuse/core"
import { defineStore } from "pinia"
import { ref, shallowRef, watch } from "vue"
import { useAccountSession } from "../composables/account-session-context.ts"
import { pendingCommentLocate, pulseComment, requestCommentLocate, type CommentLocateRequest } from "../composables/useInlineComments.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import {
  hasCommentBody,
  isPendingCommentThread,
  type CommentAuthor,
  type CommentMessage,
  type CommentThread,
  type CreateCommentThreadInput,
} from "../services/inline-comments.ts"
import type { useLayoutStore } from "./layout.ts"

const STORAGE_PREFIX = "deskfleet.inline-comments:"
export const LOCAL_INLINE_COMMENTS_STORAGE_KEY = STORAGE_PREFIX + "local"

// Capture the owning runtime once. Session IDs are local to a registration,
// and the previous unscoped key carries no evidence of who wrote its drafts.
function draftStorageKey(): string | undefined {
  const session = useAccountSession()
  const host = usePlatformClient()
  const target = host.target
  if (!session && !host.central && host.platform !== "web") {
    if (!target) return LOCAL_INLINE_COMMENTS_STORAGE_KEY
    // A registered Machine can also use local IPC. It still needs an account owner.
    if (target.local && target.id && !target.teamId) return LOCAL_INLINE_COMMENTS_STORAGE_KEY + ":" + target.id
    return
  }
  const account = session?.account?.value
  if (!account?.serverUrl || !account.user?.id || !target?.id || !target.teamId
    || session?.teamId?.value !== target.teamId) return
  return STORAGE_PREFIX + JSON.stringify([account.serverUrl, account.user.id, target.teamId, target.id])
}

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

/**
 * Keep draft threads across reloads; drop empty drafts and already-submitted history.
 * When `keepTombstones` is set, empty session arrays are retained so peers can
 * observe per-session deletions without treating omitted keys as clears.
 */
export function sanitizePersistedThreads(
  raw: unknown,
  options: { keepTombstones?: boolean } = {},
): Record<string, CommentThread[]> {
  if (!raw || typeof raw !== "object") return {}
  const next: Record<string, CommentThread[]> = {}
  for (const [sessionId, threads] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(threads)) continue
    const kept = threads.filter((thread): thread is CommentThread => {
      if (!isCommentThread(thread) || thread.sessionId !== sessionId) return false
      return thread.status === "draft" && hasCommentBody(thread)
    })
    if (kept.length) next[sessionId] = kept
    else if (options.keepTombstones) next[sessionId] = []
  }
  return next
}

function readPersistedThreads(key: string | undefined): Record<string, CommentThread[]> {
  if (!key) return {}
  try {
    const raw = localStorage.getItem(key)
    return raw ? sanitizePersistedThreads(JSON.parse(raw)) : {}
  } catch {
    return {}
  }
}

/**
 * Merge a remote draft snapshot into the live catalog without dropping
 * submitted/resolved/empty threads that exist only in memory.
 *
 * Persistable drafts are removed when `cleared` (storage key deleted) or when
 * the session appears in `incoming` (including as an empty tombstone). Sessions
 * omitted from a partial peer write are left alone.
 */
export function mergePersistedDrafts(
  current: Record<string, CommentThread[]>,
  incoming: Record<string, CommentThread[]>,
  options: { cleared?: boolean } = {},
): Record<string, CommentThread[]> {
  const sessionIds = new Set([...Object.keys(current), ...Object.keys(incoming)])
  const next: Record<string, CommentThread[]> = {}
  for (const sessionId of sessionIds) {
    const local = current[sessionId] ?? []
    const remoteDrafts = incoming[sessionId] ?? []
    const remoteIds = new Set(remoteDrafts.map(thread => thread.id))
    const byId = new Map<string, CommentThread>()
    for (const thread of local) {
      const persistableDraft = thread.status === "draft" && hasCommentBody(thread)
      if (persistableDraft && !remoteIds.has(thread.id) && (options.cleared || sessionId in incoming)) continue
      byId.set(thread.id, thread)
    }
    for (const thread of remoteDrafts) {
      const existing = byId.get(thread.id)
      if (!existing || thread.updatedAt >= existing.updatedAt) byId.set(thread.id, thread)
    }
    const merged = [...byId.values()]
    if (merged.length) next[sessionId] = merged
  }
  return next
}

/** In-memory composer state for an inline comment thread. Not persisted. */
export interface InlineCommentComposerDraft {
  text: string
  editingMessageId: string | null
  replying: boolean
}

/** Session-scoped store for inline comment threads across Changes and Previews. */
export const useInlineCommentsStore = defineStore("inline-comments", () => {
  // In-memory catalog holds the full live set. Persistence only snapshots draft
  // threads with bodies, and storage events merge without wiping live state.
  const storageKey = draftStorageKey()
  const threadsBySession = ref<Record<string, CommentThread[]>>(readPersistedThreads(storageKey))
  const composerDrafts = ref<Record<string, InlineCommentComposerDraft>>({})
  const activeThreadId = ref<string | null>(null)
  const hoveredThreadId = ref<string | null>(null)
  const pulsedThreadId = ref<string | null>(null)
  const pendingLocate = shallowRef<CommentLocateRequest | null>(null)
  let pulseTimer: ReturnType<typeof setTimeout> | undefined
  let syncingStorage = false
  // Sessions this window last wrote with drafts; used to emit [] tombstones.
  let persistedDraftSessions = new Set(Object.keys(threadsBySession.value))

  function writePersistedThreads(key: string, value: Record<string, CommentThread[]>): void {
    const drafts = sanitizePersistedThreads(value)
    if (!Object.keys(drafts).length) {
      localStorage.removeItem(key)
      persistedDraftSessions = new Set()
      return
    }
    // Tombstone sessions that previously had drafts so peers drop them; omit
    // sessions this window never persisted so stale writers cannot erase unseen drafts.
    const next: Record<string, CommentThread[]> = { ...drafts }
    for (const sessionId of persistedDraftSessions) {
      if (!(sessionId in next)) next[sessionId] = []
    }
    localStorage.setItem(key, JSON.stringify(next))
    persistedDraftSessions = new Set(Object.keys(drafts))
  }

  watch(threadsBySession, (value) => {
    if (!storageKey || syncingStorage) return
    syncingStorage = true
    try { writePersistedThreads(storageKey, value) }
    catch { /* Storage may be disabled or full. Keep the in-memory draft. */ }
    finally { syncingStorage = false }
  }, { deep: true, flush: "sync" })

  useEventListener(window, "storage", (event: StorageEvent) => {
    if (!storageKey || syncingStorage || event.key !== storageKey) return
    try {
      // Delivery can lag a local edit or submission. Never restore an obsolete snapshot.
      if (event.storageArea && event.storageArea !== localStorage) return
      if (localStorage.getItem(storageKey) !== event.newValue) return
      const incoming = event.newValue ? sanitizePersistedThreads(JSON.parse(event.newValue), { keepTombstones: true }) : {}
      syncingStorage = true
      threadsBySession.value = mergePersistedDrafts(threadsBySession.value, incoming, { cleared: event.newValue === null })
      persistedDraftSessions = new Set(Object.keys(sanitizePersistedThreads(threadsBySession.value)))
    } catch { /* Ignore malformed or inaccessible storage. */ }
    finally {
      syncingStorage = false
    }
  })

  const threadsForSession = (sessionId: string) => threadsBySession.value[sessionId] ?? []
  const pendingThreads = (sessionId: string) => threadsForSession(sessionId).filter(isPendingCommentThread)
  const threadsForTarget = (sessionId: string, targetKey: string) =>
    threadsForSession(sessionId).filter(thread => thread.anchor.targetKey === targetKey)
  const findThread = (sessionId: string, threadId: string) =>
    threadsForSession(sessionId).find(thread => thread.id === threadId)
  const isThreadActive = (threadId: string) => hoveredThreadId.value === threadId || pulsedThreadId.value === threadId
  const composerDraft = (threadId: string) => composerDrafts.value[threadId]
  const hasComposerBody = (threadId: string) => Boolean(composerDrafts.value[threadId]?.text.trim())

  function setComposerDraft(threadId: string, draft: InlineCommentComposerDraft): void {
    composerDrafts.value = { ...composerDrafts.value, [threadId]: draft }
  }

  function clearComposerDraft(threadId: string): void {
    if (!(threadId in composerDrafts.value)) return
    const { [threadId]: _removed, ...rest } = composerDrafts.value
    composerDrafts.value = rest
  }

  function clearComposerDraftsForSession(sessionId: string): void {
    for (const thread of threadsForSession(sessionId)) clearComposerDraft(thread.id)
  }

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
    const saved = patchThread(sessionId, threadId, (thread, now) => ({
      ...thread,
      status: "draft",
      updatedAt: now,
      messages: thread.messages.length
        ? thread.messages.map((m, i) => i === 0 ? { ...m, body: trimmed, updatedAt: now } : m)
        : trimmed ? [{ id: crypto.randomUUID(), author: "user", body: trimmed, createdAt: now }] : [],
    }))
    if (saved) clearComposerDraft(threadId)
    return saved
  }

  function addReply(sessionId: string, threadId: string, body: string, author: CommentAuthor = "user"): CommentMessage | undefined {
    const trimmed = body.trim()
    if (!trimmed) return undefined
    let created: CommentMessage | undefined
    patchThread(sessionId, threadId, (thread, now) => {
      created = { id: crypto.randomUUID(), author, body: trimmed, createdAt: now }
      return { ...thread, status: author === "user" ? "draft" : thread.status, messages: [...thread.messages, created], updatedAt: now }
    })
    if (created) clearComposerDraft(threadId)
    return created
  }

  const updateMessage = (sessionId: string, threadId: string, messageId: string, body: string) => {
    const trimmed = body.trim()
    if (!trimmed) return false
    const updated = Boolean(patchThread(sessionId, threadId, (thread, now) => {
      if (!thread.messages.some(m => m.id === messageId)) return null
      return { ...thread, updatedAt: now, messages: thread.messages.map(m => m.id === messageId ? { ...m, body: trimmed, updatedAt: now } : m) }
    }))
    if (updated) clearComposerDraft(threadId)
    return updated
  }

  function removeThread(sessionId: string, threadId: string): boolean {
    const current = threadsForSession(sessionId)
    const next = current.filter(thread => thread.id !== threadId)
    if (next.length === current.length) return false
    writeSession(sessionId, next)
    clearComposerDraft(threadId)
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
    return Boolean(thread && !hasCommentBody(thread) && !hasComposerBody(threadId) && removeThread(sessionId, threadId))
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
    pendingLocate.value = requestCommentLocate(sessionId, thread.id, thread.anchor, layout)
    activeThreadId.value = thread.id
    pulseThread(thread.id)
    return true
  }

  function clearLocate(seq: number): void {
    if (pendingLocate.value?.seq === seq) pendingLocate.value = null
    if (pendingCommentLocate.value?.seq === seq) pendingCommentLocate.value = null
  }

  return {
    threadsBySession, composerDrafts, activeThreadId, hoveredThreadId, pulsedThreadId, pendingLocate,
    threadsForSession, pendingThreads, threadsForTarget, findThread, isThreadActive, pulseThread,
    composerDraft, setComposerDraft, clearComposerDraft,
    createThread, saveDraftBody, addReply, updateMessage, deleteMessage, removeThread,
    discardIfEmpty, resolveThread, reopenThread, markSubmitted, moveSession, locateThread, clearLocate,
    clearSession: (sessionId: string) => {
      clearComposerDraftsForSession(sessionId)
      writeSession(sessionId, [])
    },
  }
})
