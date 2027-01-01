import { hasInjectionContext, inject, toRaw, type InjectionKey } from "vue"
import type { AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import { stagingBytes } from "../stores/agent-history-turns.ts"
import { maxConversationCacheBytes, serializeConversation } from "./conversation-cache-serializer.ts"

export interface CachedConversation { snapshot: AgentSnapshot; events: AgentEvent[] }
export interface ConversationCache {
  /** The last rendered tail and its snapshot can be shown before reconnecting. */
  read(id: string): Promise<CachedConversation | undefined>
  write(id: string, value: CachedConversation): Promise<void>
  /** Contiguous, immutable display history. Never replay a page into the live journal. */
  readPage?(id: string, afterSeq: string, throughSeq: string): Promise<AgentEvent[] | undefined>
  writePage?(id: string, events: readonly AgentEvent[]): Promise<void>
  remove(id: string): Promise<void>
  retain(ids: string[]): Promise<void>
}
export const conversationCacheKey: InjectionKey<ConversationCache> = Symbol("conversation cache")
export const useConversationCache = () => hasInjectionContext() ? inject(conversationCacheKey, undefined) : undefined

interface Row { key: string; owner: string; scope: string; id: string; touched: number; bytes: number; json: string }
interface QueuedWrite {
  rowKey: string; owner: string; scope: string; id: string; page: boolean
  snapshot: string; events: readonly AgentEvent[]; cancelled: boolean; waiters: (() => void)[]
}
interface PendingDelete { predicate: (owner: string, scope: string, id: string) => boolean; run: () => Promise<void> }
const maxSessions = 30, maxRows = 256, maxQueuedPages = 4
const queuedWrites = new Map<string, QueuedWrite>()
const pendingDeletes: PendingDelete[] = []
let inFlight: QueuedWrite | undefined, draining = false, database: Promise<IDBDatabase> | undefined

const matchesPendingDelete = (owner: string, scope: string, id: string) => pendingDeletes.some(t => t.predicate(owner, scope, id))
async function readCached<T>(owner: string, scope: string, id: string, run: () => Promise<T | undefined>): Promise<T | undefined> {
  if (matchesPendingDelete(owner, scope, id)) return undefined
  const value = await run()
  return matchesPendingDelete(owner, scope, id) ? undefined : value
}

function open(): Promise<IDBDatabase> {
  let blocked = false
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("deskfleet-conversations", 4)
    // Frozen tabs may not process versionchange immediately. Let callers use
    // the network without queuing more upgrades behind the blocked request.
    request.onblocked = () => { blocked = true; reject(new Error("Conversation cache upgrade blocked")) }
    request.onupgradeneeded = event => {
      // Old cache rows contain entire journals. Discard these disposable previews
      // without deserializing them on the first open after upgrade.
      if (event.oldVersion < 3) {
        if (request.result.objectStoreNames.contains("conversations")) request.result.deleteObjectStore("conversations")
        const store = request.result.createObjectStore("conversations", { keyPath: "key" })
        store.createIndex("recency", ["touched", "bytes"])
      }
      request.result.createObjectStore("sidebar", { keyPath: "key" }).createIndex("touched", "touched")
    }
    request.onsuccess = () => {
      if (blocked) { request.result.close(); database = undefined; return }
      request.result.onversionchange = () => { request.result.close(); database = undefined }
      resolve(request.result)
    }
    request.onerror = () => { database = undefined; reject(request.error) }
  }).catch(error => { if (!blocked) database = undefined; throw error })
}

// Cache failures (including private browsing and storage quota) never block a conversation.
export async function cacheTransaction<T>(name: "conversations" | "sidebar", run: (store: IDBObjectStore, finish: (value: T) => void) => void, mode: IDBTransactionMode = "readwrite"): Promise<T | undefined> {
  try {
    const db = await open()
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(name, mode)
      let result: T | undefined
      tx.oncomplete = () => resolve(result)
      tx.onerror = tx.onabort = () => reject(tx.error)
      run(tx.objectStore(name), value => { result = value })
    })
  } catch { return undefined }
}

function transaction<T>(run: (store: IDBObjectStore, finish: (value: T) => void) => void, mode?: IDBTransactionMode) {
  return cacheTransaction("conversations", run, mode)
}

function sessionKey(key: string): string {
  return JSON.stringify(JSON.parse(key).slice(0, 3))
}

// A window can be trimmed at a different turn on the way back. Read only
// intersecting pages that jointly cover the requested range, without gaps.
function coveringPages(keys: IDBValidKey[], session: string, after: bigint, through: bigint): string[] {
  const pages: { key: string; first: bigint; last: bigint }[] = []
  for (const key of keys) {
    if (typeof key !== "string" || key === session || sessionKey(key) !== session) continue
    const [, , , first, last] = JSON.parse(key)
    if (BigInt(first) <= through && BigInt(last) > after) pages.push({ key, first: BigInt(first), last: BigInt(last) })
  }
  // Longer overlapping pages take priority when they start at the same sequence.
  pages.sort((a, b) => Number(a.first - b.first || b.last - a.last))
  const selected: string[] = []
  for (const { first, last, key } of pages) {
    if (first > after + 1n) break
    if (last <= after) continue
    selected.push(key)
    after = last
    if (after >= through) return selected
  }
  return []
}

async function drain(): Promise<void> {
  if (draining) return
  draining = true
  try {
    while (pendingDeletes.length || queuedWrites.size) {
      if (pendingDeletes.length) { await pendingDeletes[0]!.run(); continue }
      const item = queuedWrites.values().next().value!
      queuedWrites.delete(item.rowKey)
      inFlight = item
      try {
        const stale = () => item.cancelled || queuedWrites.has(item.rowKey)
        const json = await serializeConversation(item.snapshot, item.events)
        if (!stale()) {
          await transaction(store => {
            if (stale()) return
            if (json === undefined) { store.delete(item.rowKey); return }
            const bytes = json.length * 2
            let total = bytes, count = 1
            const sessions = new Set([sessionKey(item.rowKey)])
            // Index keys contain the LRU metadata. Never load old JSON payloads to evict them.
            const request = store.index("recency").openKeyCursor(null, "prev")
            request.onsuccess = () => {
              if (stale()) return
              const cursor = request.result
              if (!cursor) {
                store.put({ key: item.rowKey, owner: item.owner, scope: item.scope, id: item.id, touched: Date.now(), bytes, json } satisfies Row)
                return
              }
              if (cursor.primaryKey !== item.rowKey) {
                const entrySession = sessionKey(cursor.primaryKey as string)
                const size = (cursor.key as [number, number])[1]
                if ((!sessions.has(entrySession) && sessions.size >= maxSessions) || count >= maxRows || total + size > maxConversationCacheBytes) {
                  store.delete(cursor.primaryKey)
                } else { sessions.add(entrySession); total += size; count++ }
              }
              cursor.continue()
            }
          })
        }
      } catch { /* Disposable cache errors never reject callers or wedge the queue. */ }
      finally { inFlight = undefined; for (const resolve of item.waiters) resolve() }
    }
  } finally { draining = false }
}

function enqueueWrite(input: Omit<QueuedWrite, "cancelled" | "waiters">): Promise<void> {
  return new Promise<void>(resolve => {
    const existing = queuedWrites.get(input.rowKey)
    if (existing) queuedWrites.delete(input.rowKey)
    if (inFlight?.rowKey === input.rowKey) inFlight.cancelled = true
    queuedWrites.set(input.rowKey, { ...input, cancelled: false, waiters: existing ? [...existing.waiters, resolve] : [resolve] })
    let sessions = 0, oldest: QueuedWrite | undefined
    for (const entry of queuedWrites.values()) if (!entry.page) { oldest ??= entry; sessions++ }
    if (sessions > maxSessions && oldest) { queuedWrites.delete(oldest.rowKey); for (const w of oldest.waiters) w() }
    void drain()
  })
}

function removeMatching(predicate: (owner: string, scope: string, id: string) => boolean): Promise<void> {
  return new Promise<void>(resolve => {
    for (const [rowKey, entry] of queuedWrites) {
      if (predicate(entry.owner, entry.scope, entry.id)) { queuedWrites.delete(rowKey); for (const waiter of entry.waiters) waiter() }
    }
    if (inFlight && predicate(inFlight.owner, inFlight.scope, inFlight.id)) inFlight.cancelled = true
    pendingDeletes.push({ predicate, async run() {
      try {
        await transaction(store => {
          const request = store.openKeyCursor()
          request.onsuccess = () => {
            const cursor = request.result
            if (!cursor) return
            const [owner, scope, id] = JSON.parse(cursor.primaryKey as string)
            if (predicate(owner, scope, id)) store.delete(cursor.primaryKey)
            cursor.continue()
          }
        })
      } finally { pendingDeletes.shift(); resolve() }
    } })
    void drain()
  })
}

export function createConversationCache(owner: string, scope: string): ConversationCache {
  const key = (id: string, ...range: string[]) => JSON.stringify([owner, scope, id, ...range])
  return {
    async read(id) {
      return readCached(owner, scope, id, () => transaction<CachedConversation>((store, finish) => {
        const request = store.get(key(id))
        request.onsuccess = () => {
          const row = request.result as Row | undefined
          if (!row || row.bytes > stagingBytes) return
          try {
            const value = JSON.parse(row.json) as CachedConversation
            if (value.snapshot.session.id !== id || !Array.isArray(value.events)) return
            finish(value)
          } catch { return }
        }
      }, "readonly"))
    },
    async write(id, value) {
      // Capture the mutable snapshot now; only immutable journal events can be
      // serialized later. Unwrap element proxies so WeakMap encodings hit.
      try {
        const snapshot = JSON.stringify(toRaw(value.snapshot))
        const events = Array.from(toRaw(value.events), event => toRaw(event))
        await enqueueWrite({ rowKey: key(id), owner, scope, id, page: false, snapshot, events })
      } catch { return }
    },
    async writePage(id, events) {
      if (!events.length) return
      const raw = Array.from(toRaw(events), event => toRaw(event))
      const page = key(id, raw[0]!.seq, raw.at(-1)!.seq)
      const activeInFlight = inFlight && !inFlight.cancelled ? inFlight : undefined
      let pages = activeInFlight?.page ? 1 : 0
      for (const entry of queuedWrites.values()) if (entry.page) pages++
      if (activeInFlight?.rowKey === page || queuedWrites.has(page) || pages >= maxQueuedPages) return
      await enqueueWrite({ rowKey: page, owner, scope, id, page: true, snapshot: "null", events: raw })
    },
    async readPage(id, afterSeq, throughSeq) {
      return readCached(owner, scope, id, () => transaction<AgentEvent[]>((store, finish) => {
        const keys = store.getAllKeys()
        keys.onsuccess = () => {
          const events: AgentEvent[] = []
          let cursor = BigInt(afterSeq), bytes = 0
          const end = BigInt(throughSeq)
          for (const page of coveringPages(keys.result, key(id), cursor, end)) {
            const request = store.get(page)
            request.onsuccess = () => {
              const row = request.result as Row
              bytes += row.bytes
              if (bytes > stagingBytes) return
              try {
                const segment = JSON.parse(row.json) as { events: AgentEvent[] }
                for (const event of segment.events) {
                  if (BigInt(event.seq) <= cursor) continue
                  if (event.sessionId !== id || event.seq !== String(cursor + 1n)) return
                  events.push(event)
                  cursor++
                  if (cursor === end) { finish(events); break }
                }
              } catch { return } // A malformed immutable page is a miss. A fresh fetch replaces it.
            }
          }
        }
      }, "readonly"))
    },
    async retain(ids) { const keep = new Set(ids); await removeMatching((o, s, id) => o === owner && s === scope && !keep.has(id)) },
    async remove(id) { await removeMatching((o, s, entry) => o === owner && s === scope && entry === id) },
  }
}

export const clearConversationOwner = (owner: string): Promise<void> => removeMatching(o => o === owner)
