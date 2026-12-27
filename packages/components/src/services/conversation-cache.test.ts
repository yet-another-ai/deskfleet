import { expect, test, vi } from "vitest"
import { reactive } from "vue"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { catalogFixture } from "../test/catalog.ts"
import { clearConversationOwner, createConversationCache } from "./conversation-cache.ts"

// Only the asynchronous request boundary needed by the cache ordering tests.
// Real IndexedDB upgrade, cursor, and eviction behavior is checked in Chromium.
function storage() {
  const rows = new Map<string, { key: string; json: string }>()
  const changes: string[] = []
  const database = {
    transaction() {
      let requests = 0
      const transaction = { oncomplete: undefined as (() => void) | undefined, objectStore: () => store }
      function request<T>(value: () => T) {
        requests++
        const result = { result: undefined as T | undefined, onsuccess: undefined as (() => void) | undefined }
        queueMicrotask(() => {
          result.result = value()
          result.onsuccess?.()
          if (--requests === 0) transaction.oncomplete?.()
        })
        return result
      }
      const store = {
        getAllKeys: () => request(() => [...rows.keys()]),
        get: (key: string) => request(() => rows.get(key)),
        put: (row: { key: string; json: string }) => request(() => { rows.set(row.key, row); changes.push(`put:${row.key}`) }),
        delete: (key: string) => request(() => { rows.delete(key); changes.push(`delete:${key}`) }),
        index: () => ({ openKeyCursor: () => request(() => null) }),
        openKeyCursor() {
          const keys = [...rows.keys()]
          let index = 0
          const result = request(next)
          function next(): { primaryKey: string; continue: () => void } | null {
            const key = keys[index++]
            if (key === undefined) return null
            return { primaryKey: key, continue() {
              const continuation = request(next)
              continuation.onsuccess = () => { result.result = continuation.result; result.onsuccess?.() }
            } }
          }
          return result
        },
      }
      return transaction
    },
  }
  vi.stubGlobal("indexedDB", { open: () => {
    const request = { result: database, onsuccess: undefined as (() => void) | undefined }
    queueMicrotask(() => request.onsuccess?.())
    return request
  } })
  return { rows, changes }
}

test("a 100k Session inventory reads only 128 preview records and never touches bodies", async () => {
  vi.resetModules()
  const { createMachinePreview } = await import("./machine-preview.ts")
  const fake = storage()
  try {
    const cache = createMachinePreview("account", "team", "machine")
    const sample = agentSnapshot().session
    let reads = 0
    const records = new Proxy(new Array<typeof sample>(100_000).fill(sample), {
      get(target, key, receiver) {
        if (typeof key !== "string" || !/^\d+$/u.test(key)) return Reflect.get(target, key, receiver)
        reads++
        return { ...sample, id: key, title: "x".repeat(2048), get viewers() { throw new Error("Not sidebar metadata") } }
      },
    })
    await cache.replace(records)
    expect(reads).toBe(128)
    expect((await cache.read())?.sessions).toHaveLength(128)
    expect((await cache.read())?.sessions?.at(-1)?.id).toBe("99999")
    expect(JSON.stringify([...fake.rows.values()]).length * 2).toBeLessThan(256 * 1024)
  } finally { vi.unstubAllGlobals() }
})

test("sidebar previews reject stale writes, isolate owners and allow lower sequences only in a new epoch", async () => {
  vi.resetModules()
  const { clearMachinePreviews, createMachinePreview } = await import("./machine-preview.ts")
  storage()
  try {
    const preview = createMachinePreview("owner", "team", "machine")
    const other = createMachinePreview("other", "team", "machine")
    const sample = agentSnapshot().session
    const catalog = catalogFixture()
    await preview.begin("epoch-1")
    await preview.catalog({ ...catalog, inventoryRevision: "8" })
    await preview.catalog({ ...catalog, inventoryRevision: "7", workspaces: [] })
    await preview.replace([{ ...sample, lastEventSeq: "6", title: "New" }])
    await preview.update(sample)
    expect((await preview.read())?.sessions?.[0]?.title).toBe("New")
    expect((await preview.read())?.workspaces).toEqual([{ id: catalog.workspaces[0]!.id, name: "storefront", worktrees: [] }])
    expect(await other.read()).toBeUndefined()
    expect(await createMachinePreview("owner", "other", "machine").read()).toBeUndefined()
    expect(await createMachinePreview("owner", "team", "other").read()).toBeUndefined()
    const reopened = createMachinePreview("owner", "team", "machine")
    await reopened.begin("epoch-2")
    await reopened.replace([sample])
    await preview.update({ ...sample, lastEventSeq: "99" })
    expect((await reopened.read())?.sessions?.[0]?.lastEventSeq).toBe(sample.lastEventSeq)
    expect((await reopened.read())?.workspaces).toBeUndefined()
    await reopened.remove(sample.id)
    expect((await reopened.read())?.sessions).toEqual([])
    await other.update(sample)
    await clearMachinePreviews("owner")
    expect(await reopened.read()).toBeUndefined()
    expect((await other.read())?.sessions?.[0]?.id).toBe(sample.id)
  } finally { vi.unstubAllGlobals() }
})

test("unavailable browser storage leaves conversation operations usable", async () => {
  vi.stubGlobal("indexedDB", undefined)
  try {
    const cache = createConversationCache("account", "team-machine")
    await expect(cache.read("30")).resolves.toBeUndefined()
    await expect(cache.write("30", { snapshot: agentSnapshot(), events: [] })).resolves.toBeUndefined()
    await expect(cache.remove("30")).resolves.toBeUndefined()
    await expect(cache.retain([])).resolves.toBeUndefined()
    await expect(clearConversationOwner("account")).resolves.toBeUndefined()
  } finally { vi.unstubAllGlobals() }
})

test("a frozen tab blocking an upgrade does not stall reads or queue additional database opens", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const request = { result: { close: vi.fn() }, onblocked: () => {}, onsuccess: () => {} }
  const open = vi.fn(() => {
    queueMicrotask(() => request.onblocked())
    return request
  })
  vi.stubGlobal("indexedDB", { open })
  try {
    const cache = createConversationCache("owner", "machine")
    await expect(cache.read("30")).resolves.toBeUndefined()
    await expect(cache.readPage!("30", "3", "6")).resolves.toBeUndefined()
    expect(open).toHaveBeenCalledTimes(1)
    request.onsuccess()
    expect(request.result.close).toHaveBeenCalledOnce()
    storage()
    await cache.write("30", { snapshot: agentSnapshot(), events: [] })
    expect((await cache.read("30"))?.snapshot.session.id).toBe("30")
  } finally { vi.unstubAllGlobals() }
})

test("queued saves capture snapshots immediately and cannot undo later removals", async () => {
  vi.resetModules()
  const { createConversationCache, clearConversationOwner } = await import("./conversation-cache.ts")
  const encoding = await import("./conversation-cache-serializer.ts")
  const captured: string[] = []
  const release = Promise.withResolvers<void>()
  const serialize = vi.spyOn(encoding, "serializeConversation").mockImplementation(async snapshot => {
    captured.push(snapshot)
    await release.promise
    return `{"snapshot":${snapshot},"events":[]}`
  })
  const fake = storage()
  try {
    const first = createConversationCache("owner", "machine-a")
    const second = createConversationCache("owner", "machine-b")
    const snapshot = reactive(agentSnapshot())
    const save = first.write("30", { snapshot, events: [] })
    snapshot.session.title = "Changed after scheduling"
    const removal = first.remove("30")
    const otherSave = second.write("30", { snapshot, events: [] })
    const clear = clearConversationOwner("owner")
    await Promise.resolve()
    expect(fake.changes).toEqual([])
    expect(serialize).toHaveBeenCalledTimes(1)
    release.resolve()
    await Promise.all([save, removal, otherSave, clear])
    expect(JSON.parse(captured[0]!).session.title).toBe("Fix tests")
    expect(JSON.parse(captured[1]!).session.title).toBe("Changed after scheduling")
    expect(fake.changes).toEqual([
      'put:["owner","machine-a","30"]', 'delete:["owner","machine-a","30"]',
      'put:["owner","machine-b","30"]', 'delete:["owner","machine-b","30"]',
    ])
    expect(fake.rows.size).toBe(0)
  } finally { vi.unstubAllGlobals() }
})

test("a failed queued serialization leaves subsequent cache operations usable", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const encoding = await import("./conversation-cache-serializer.ts")
  vi.spyOn(encoding, "serializeConversation").mockRejectedValueOnce(new Error("Cannot encode"))
  const fake = storage()
  try {
    const cache = createConversationCache("owner", "machine")
    await expect(cache.write("30", { snapshot: agentSnapshot(), events: [] })).resolves.toBeUndefined()
    await cache.write("30", { snapshot: agentSnapshot(), events: [] })
    await cache.retain([])
    expect(fake.rows.size).toBe(0)
    expect(fake.changes).toEqual(['put:["owner","machine","30"]', 'delete:["owner","machine","30"]'])
  } finally { vi.unstubAllGlobals() }
})

test("a row beyond the read budget cannot displace readable pages", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const fake = storage()
  try {
    const cache = createConversationCache("owner", "machine")
    const snapshot = agentSnapshot()
    await cache.write("30", { snapshot, events: [] })
    snapshot.session.title = "x".repeat(1024 * 1024)
    await cache.write("30", { snapshot, events: [] })
    expect(fake.rows.size).toBe(0)
    expect(fake.changes).toEqual(['put:["owner","machine","30"]', 'delete:["owner","machine","30"]'])
  } finally { vi.unstubAllGlobals() }
})

test("reads overlapping pages independently of the tail and never crosses a gap or scope", async () => {
  vi.resetModules()
  const { createConversationCache, clearConversationOwner } = await import("./conversation-cache.ts")
  const fake = storage()
  const events = Array.from({ length: 7 }, (_, index) => agentEvent(index + 1, "input", agentInput({ id: String(index) })))
  try {
    const cache = createConversationCache("account", "machine-a")
    const other = createConversationCache("account", "machine-b")
    await cache.write("30", { snapshot: agentSnapshot(), events: events.slice(6) })
    await cache.writePage!("30", events.slice(0, 3))
    await cache.writePage!("30", events.slice(4, 6))
    await other.writePage!("30", events.slice(0, 6))
    await expect(cache.readPage!("30", "1", "5")).resolves.toBeUndefined()
    await cache.writePage!("30", events.slice(2, 5))
    await expect(cache.readPage!("30", "1", "6")).resolves.toEqual(events.slice(1, 6))
    // A valid range key alone does not establish continuity or ownership.
    await cache.writePage!("30", [events[0]!, events[2]!])
    await expect(cache.readPage!("30", "0", "3")).resolves.toBeUndefined()
    await cache.writePage!("30", [events[0]!, { ...events[1]!, sessionId: "31" }, events[2]!])
    await expect(cache.readPage!("30", "0", "3")).resolves.toBeUndefined()
    expect((await cache.read("30"))?.events).toEqual(events.slice(6))
    await cache.remove("30")
    await expect(cache.readPage!("30", "0", "3")).resolves.toBeUndefined()
    await expect(other.readPage!("30", "0", "3")).resolves.toEqual(events.slice(0, 3))
    await other.retain([])
    expect(fake.rows.size).toBe(0)
    await other.writePage!("30", events)
    await clearConversationOwner("account")
    expect(fake.rows.size).toBe(0)
  } finally { vi.unstubAllGlobals() }
})
