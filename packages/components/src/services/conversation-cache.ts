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
const maxSessions = 30
const maxRows = 256
// Each page is bounded by stagingBytes. Searches can outpace IndexedDB.
// Reserve only four waiting page slots, leaving the tail and removals free.
const pendingPages = new Set<string>()
let database: Promise<IDBDatabase> | undefined
let pending: Promise<unknown> = Promise.resolve()

// Serialization may yield. Keep writes, reads, and removals ordered so a slow
// save cannot recreate a cache entry after its Session or owner was removed.
function enqueue<T>(operation: () => Promise<T>): Promise<T | undefined> {
  const next = pending.then(operation).catch(() => undefined)
  pending = next
  return next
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

function removeMatching(matches: (owner: string, scope: string, id: string) => boolean) {
  return enqueue(() => transaction(store => {
    const request = store.openKeyCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      const [owner, scope, id] = JSON.parse(cursor.primaryKey as string)
      if (matches(owner, scope, id)) store.delete(cursor.primaryKey)
      cursor.continue()
    }
  }))
}

export function createConversationCache(owner: string, scope: string): ConversationCache {
  const key = (id: string, ...range: string[]) => JSON.stringify([owner, scope, id, ...range])
  async function save(id: string, rowKey: string, snapshot: string, events: readonly AgentEvent[]) {
    const captured = toRaw(events).slice()
    await enqueue(async () => {
      const json = await serializeConversation(snapshot, captured)
      await transaction(store => {
        if (json === undefined) { store.delete(rowKey); return }
        const bytes = json.length * 2
        let total = bytes
        let count = 1
        const sessions = new Set([key(id)])
        // Index keys contain the LRU metadata. Never load old JSON payloads to evict them.
        const request = store.index("recency").openKeyCursor(null, "prev")
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) {
            store.put({ key: rowKey, owner, scope, id, touched: Date.now(), bytes, json } satisfies Row)
            return
          }
          if (cursor.primaryKey !== rowKey) {
            const session = sessionKey(cursor.primaryKey as string)
            const size = (cursor.key as [number, number])[1]
            if ((!sessions.has(session) && sessions.size >= maxSessions) || count >= maxRows || total + size > maxConversationCacheBytes) {
              store.delete(cursor.primaryKey)
            } else {
              sessions.add(session)
              total += size
              count++
            }
          }
          cursor.continue()
        }
      })
    })
  }
  return {
    async read(id) {
      return enqueue(() => transaction<CachedConversation>((store, finish) => {
        const request = store.get(key(id))
        request.onsuccess = () => {
          const row = request.result as Row | undefined
          if (!row || row.bytes > stagingBytes) return
          try {
            const value = JSON.parse(row.json) as CachedConversation
            if (value.snapshot.session.id !== id || !Array.isArray(value.events)) return
            store.put({ ...row, touched: Date.now() })
            finish(value)
          } catch { store.delete(key(id)) }
        }
      }))
    },
    async write(id, value) {
      // Capture the mutable snapshot now; only immutable journal events can be
      // serialized later. Avoid walking Vue proxies while capturing it.
      let snapshot: string
      try { snapshot = JSON.stringify(toRaw(value.snapshot)) } catch { return }
      await save(id, key(id), snapshot, value.events)
    },
    async writePage(id, events) {
      if (!events.length) return
      const page = key(id, events[0]!.seq, events.at(-1)!.seq)
      if (pendingPages.size >= 4 || pendingPages.has(page)) return
      pendingPages.add(page)
      try { await save(id, page, "null", events) }
      finally { pendingPages.delete(page) }
    },
    async readPage(id, afterSeq, throughSeq) {
      return enqueue(() => transaction<AgentEvent[]>((store, finish) => {
        const keys = store.getAllKeys()
        keys.onsuccess = () => {
          const events: AgentEvent[] = []
          let cursor = BigInt(afterSeq)
          let bytes = 0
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
    async retain(ids) {
      const keep = new Set(ids)
      await removeMatching((o, s, id) => o === owner && s === scope && !keep.has(id))
    },
    async remove(id) { await removeMatching((o, s, entry) => o === owner && s === scope && entry === id) },
  }
}

export async function clearConversationOwner(owner: string): Promise<void> {
  await removeMatching(o => o === owner)
}
