import { useEventListener, useTimeoutFn } from "@vueuse/core"
import { mergeSaMarkerRef, type SaVisibleMarkerRef, type SuperSessionArchiveState, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"

const STORAGE_KEY = "deskfleet.workspace-agent.unread"
const ARCHIVE_STATES_STORAGE_KEY = "deskfleet.workspace-agent.archive-states"

export interface PersistedWorkspaceUnread {
  latestVisible?: SaVisibleMarkerRef
  lastRead?: SaVisibleMarkerRef
  activeErrorKeys?: string[]
  readErrorKeys?: string[]
  delegatedCompletedSeqs?: Record<string, string>
}

export interface UnreadScopeIdentity {
  serverUrl?: string
  userId?: string
  teamId?: string
}

function readPersistedStore(): Record<string, PersistedWorkspaceUnread> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, PersistedWorkspaceUnread>
      : {}
  } catch {
    return {}
  }
}

export function workspaceUnreadStorageKey(
  identity: UnreadScopeIdentity,
  machineId: string,
  workspaceId: SuperWorkspaceId,
): string {
  return JSON.stringify([identity.serverUrl ?? "", identity.userId ?? "", identity.teamId ?? "", machineId, workspaceId])
}

export function machineArchiveStorageKey(identity: UnreadScopeIdentity, machineId: string): string {
  return JSON.stringify([identity.serverUrl ?? "", identity.userId ?? "", identity.teamId ?? "", machineId])
}

const DECIMAL_SEQ = /^\d+$/u

function isValidArchiveState(value: unknown): value is SuperSessionArchiveState {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (record.archiveState === "active" || record.archiveState === "archiving" || record.archiveState === "archived")
    && typeof record.lastEventSeq === "string"
    && DECIMAL_SEQ.test(record.lastEventSeq)
}

function readPersistedArchiveStore(): Record<string, Record<string, SuperSessionArchiveState>> {
  try {
    const raw = window.localStorage.getItem(ARCHIVE_STATES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const validated: Record<string, Record<string, SuperSessionArchiveState>> = {}
    for (const [scopeKey, machineEntries] of Object.entries(parsed as Record<string, unknown>)) {
      if (!machineEntries || typeof machineEntries !== "object" || Array.isArray(machineEntries)) continue
      const sessions: Record<string, SuperSessionArchiveState> = {}
      for (const [sessionId, state] of Object.entries(machineEntries as Record<string, unknown>)) {
        if (isValidArchiveState(state)) {
          sessions[sessionId] = { archiveState: state.archiveState, lastEventSeq: state.lastEventSeq }
        }
      }
      if (Object.keys(sessions).length) validated[scopeKey] = sessions
    }
    return validated
  } catch {
    return {}
  }
}

export function mergePersistedArchiveStates(
  incoming: Readonly<Record<string, SuperSessionArchiveState>>,
  previous?: Readonly<Record<string, SuperSessionArchiveState>>,
  persisted?: Readonly<Record<string, SuperSessionArchiveState>>,
): Record<string, SuperSessionArchiveState> {
  const merged: Record<string, SuperSessionArchiveState> = {}
  for (const [sessionId, next] of Object.entries(incoming)) {
    let latest = next
    const visible = previous?.[sessionId]
    const saved = persisted?.[sessionId]
    if (visible && BigInt(visible.lastEventSeq) > BigInt(latest.lastEventSeq)) latest = visible
    if (saved && BigInt(saved.lastEventSeq) > BigInt(latest.lastEventSeq)) latest = saved
    merged[sessionId] = { archiveState: latest.archiveState, lastEventSeq: latest.lastEventSeq }
  }
  return merged
}

export function mergeErrorKeys(a?: readonly string[], b?: readonly string[]): string[] | undefined {
  const merged = new Set<string>([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])
  return merged.size ? [...merged].slice(-200) : undefined
}

export function mergeDelegatedSeqs(
  a?: Readonly<Record<string, string>>,
  b?: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [sessionId, seq] of Object.entries(a ?? {})) {
    if (typeof seq === "string" && DECIMAL_SEQ.test(seq)) merged[sessionId] = seq
  }
  for (const [sessionId, seq] of Object.entries(b ?? {})) {
    if (typeof seq !== "string" || !DECIMAL_SEQ.test(seq)) continue
    const existing = merged[sessionId]
    if (!existing || BigInt(seq) > BigInt(existing)) merged[sessionId] = seq
  }
  return merged
}

function mergeUnread(next: PersistedWorkspaceUnread, previous: PersistedWorkspaceUnread | undefined): PersistedWorkspaceUnread {
  if (!previous) return next
  const latestVisible = next.latestVisible && mergeSaMarkerRef(previous.latestVisible, next.latestVisible)
  const lastRead = mergeSaMarkerRef(previous.lastRead, next.lastRead)
  const readErrorKeys = mergeErrorKeys(previous.readErrorKeys, next.readErrorKeys)
  const delegated = mergeDelegatedSeqs(previous.delegatedCompletedSeqs, next.delegatedCompletedSeqs)
  return {
    ...next,
    ...(latestVisible ? { latestVisible } : {}),
    ...(lastRead ? { lastRead } : {}),
    ...(readErrorKeys ? { readErrorKeys } : {}),
    ...(Object.keys(delegated).length ? { delegatedCompletedSeqs: delegated } : {}),
  }
}

/** Keep the most recently observed records for this scope. Re-read the backing
 * object once per batch so another window's keys and newer sequences survive. */
function useSummaryPersistence<T extends object>(
  key: string,
  read: () => Record<string, T>,
  merge: (next: T, previous?: T) => T,
) {
  const cache = new Map<string, T | undefined>()
  const dirty = new Set<string>()
  const timer = useTimeoutFn(flush, 100, { immediate: false })
  function load(ids: string[]) {
    if (ids.every(id => cache.has(id))) return
    const persisted = read()
    for (const id of ids) if (!cache.has(id)) cache.set(id, persisted[id])
  }
  function get(id: string): T | undefined {
    if (!cache.has(id)) cache.set(id, read()[id])
    return cache.get(id)
  }
  function entries(prefix: string): [string, T][] {
    const persisted = read()
    for (const [id, record] of Object.entries(persisted)) {
      if (id.startsWith(prefix) && !cache.has(id)) cache.set(id, record)
    }
    return [...cache].filter((row): row is [string, T] => row[0].startsWith(prefix) && row[1] !== undefined)
  }
  function stage(id: string, next: T) {
    const previous = get(id)
    if (!previous && !Object.keys(next).length) return
    if (JSON.stringify(previous) === JSON.stringify(next)) return
    cache.set(id, next)
    dirty.add(id)
    if (!timer.isPending.value) timer.start()
  }
  function flush() {
    timer.stop()
    if (!dirty.size) return
    const store = read()
    let changed = false
    for (const id of dirty) {
      const next = merge(cache.get(id)!, store[id])
      cache.set(id, next)
      const record = Object.keys(next).length ? next : undefined
      if (JSON.stringify(store[id]) === JSON.stringify(record)) continue
      changed = true
      if (record) store[id] = record
      else delete store[id]
    }
    dirty.clear()
    if (!changed) return
    try { window.localStorage.setItem(key, JSON.stringify(store)) }
    catch { /* The in-memory summary remains available if storage is unavailable. */ }
  }
  const page = useEventListener(window, "pagehide", flush)
  const changes = useEventListener(window, "storage", event => {
    if (event.key !== null && event.key !== key) return
    const incoming = read()
    for (const [id, value] of cache) {
      if (value && dirty.has(id)) cache.set(id, merge(value, incoming[id]))
      else cache.set(id, incoming[id])
    }
  })
  function reset() { flush(); cache.clear() }
  function dispose() { reset(); page(); changes() }
  return { get, entries, load, stage, reset, dispose }
}

export function useWorkspacePersistence() {
  return {
    unread: useSummaryPersistence(STORAGE_KEY, readPersistedStore, mergeUnread),
    archives: useSummaryPersistence(ARCHIVE_STATES_STORAGE_KEY, readPersistedArchiveStore, mergePersistedArchiveStates),
  }
}
