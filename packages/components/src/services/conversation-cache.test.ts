import { expect, test, vi } from "vitest"
import { reactive } from "vue"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { catalogFixture } from "../test/catalog.ts"
import { clearConversationOwner, createConversationCache } from "./conversation-cache.ts"

// Only the asynchronous request boundary needed by the cache ordering tests.
// Real IndexedDB upgrade, cursor, and eviction behavior is checked in Chromium.
function storage() {
  const rows = new Map<string, { key: string; bytes?: number; json: string }>()
  const changes: string[] = []
  const modes: string[] = []
  const database = {
    transaction(_name?: string, mode = "readwrite") {
      modes.push(mode)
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
        put: (row: { key: string; bytes?: number; json: string }) => request(() => { rows.set(row.key, row); changes.push(`put:${row.key}`) }),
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
  return { rows, changes, modes }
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

test("readonly read and readPage complete immediately while an unrelated write yields in serializeConversation", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const serializer = await import("./conversation-cache-serializer.ts")
  const fake = storage()
  try {
    const cache = createConversationCache("owner", "machine")
    const snap31 = agentSnapshot()
    snap31.session.id = "31"
    snap31.session.title = "Cached 31"
    const pageEvents = [1, 2, 3].map(seq => ({ ...agentEvent(seq, "input", agentInput({ id: String(seq), sessionId: "31" })), sessionId: "31" }))
    await cache.write("31", { snapshot: snap31, events: [] })
    await cache.writePage!("31", pageEvents)

    const gate = Promise.withResolvers<void>()
    const realSerialize = serializer.serializeConversation
    vi.spyOn(serializer, "serializeConversation").mockImplementation(async (snapshot, events) => {
      await gate.promise
      return realSerialize(snapshot, events)
    })

    const stalledWrite = cache.write("30", { snapshot: agentSnapshot(), events: [] })
    await Promise.resolve()

    fake.changes.length = 0
    fake.modes.length = 0
    const [preview, page] = await Promise.all([cache.read("31"), cache.readPage!("31", "0", "3")])
    expect(preview?.snapshot.session.title).toBe("Cached 31")
    expect(page).toEqual(pageEvents)
    expect(fake.modes).toEqual(["readonly", "readonly"])
    expect(fake.changes).toEqual([])

    gate.resolve()
    await stalledWrite
  } finally { vi.unstubAllGlobals() }
})

test("burst writes coalesce to the latest snapshot, hit WeakMap memoization on reactive proxies, and delete oversized rows", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const serializer = await import("./conversation-cache-serializer.ts")
  const fake = storage()
  try {
    const cache = createConversationCache("owner", "machine")
    const gate = Promise.withResolvers<void>()
    const realSerialize = serializer.serializeConversation
    const serialize = vi.spyOn(serializer, "serializeConversation").mockImplementation(async (snapshot, events) => {
      await gate.promise
      return realSerialize(snapshot, events)
    })

    const rawEvent = agentEvent(1, "input", agentInput({ content: [{ type: "text", text: "shared immutable event" }] }))
    const stringify = vi.spyOn(JSON, "stringify")
    const writes: Promise<void>[] = []
    for (let i = 0; i < 6; i++) {
      const snap = agentSnapshot()
      snap.session.title = `Version ${i}`
      writes.push(cache.write("30", { snapshot: reactive(snap), events: reactive([rawEvent]) }))
    }
    await Promise.resolve()

    gate.resolve()
    await Promise.all(writes)
    expect(serialize).toHaveBeenCalledTimes(2)
    expect(fake.changes).toEqual(['put:["owner","machine","30"]'])
    expect((await cache.read("30"))?.snapshot.session.title).toBe("Version 5")
    expect(stringify.mock.calls.filter(([val]) => val === rawEvent)).toHaveLength(1)

    // Oversized updates return undefined from serializeConversation and delete the stale row.
    const oversized = agentSnapshot()
    oversized.session.title = "x".repeat(1024 * 1024)
    await cache.write("30", { snapshot: oversized, events: [] })
    expect(fake.rows.size).toBe(0)
    expect(fake.changes).toEqual(['put:["owner","machine","30"]', 'delete:["owner","machine","30"]'])

    // Queue caps pending session entries in insertion order without hanging evicted waiters.
    const hold = Promise.withResolvers<void>()
    serialize.mockImplementation(async (snapshot, events) => {
      await hold.promise
      return realSerialize(snapshot, events)
    })
    const burst = Array.from({ length: 33 }, (_, i) => {
      const snap = agentSnapshot()
      snap.session.id = `s${i}`
      return cache.write(`s${i}`, { snapshot: snap, events: [] })
    })
    await Promise.resolve()
    hold.resolve()
    await Promise.all(burst)
    expect((await cache.read("s0"))?.snapshot.session.id).toBe("s0")
    expect(await cache.read("s1")).toBeUndefined()
    expect(await cache.read("s2")).toBeUndefined()
    expect((await cache.read("s32"))?.snapshot.session.id).toBe("s32")
  } finally { vi.unstubAllGlobals() }
})

test("remove, retain, and clearConversationOwner purge queued writes, cancel in-flight writes, and hide pending deletes from reads", async () => {
  vi.resetModules()
  const { createConversationCache, clearConversationOwner } = await import("./conversation-cache.ts")
  const serializer = await import("./conversation-cache-serializer.ts")
  const fake = storage()
  try {
    const first = createConversationCache("owner", "machine-a")
    const second = createConversationCache("owner", "machine-b")
    const pageEvents = [1, 2].map(seq => agentEvent(seq, "input", agentInput({ id: String(seq) })))
    await first.write("30", { snapshot: agentSnapshot(), events: [] })
    await first.writePage!("30", pageEvents)
    await second.write("30", { snapshot: agentSnapshot(), events: [] })
    fake.changes.length = 0

    const captured: string[] = []
    const release = Promise.withResolvers<void>()
    const serialize = vi.spyOn(serializer, "serializeConversation").mockImplementation(async snapshot => {
      captured.push(snapshot)
      if (captured.length === 1) await release.promise
      return `{"snapshot":${snapshot},"events":[]}`
    })

    const snapshot = reactive(agentSnapshot())
    const inFlightSave = first.write("30", { snapshot, events: [] })
    snapshot.session.title = "Changed after scheduling"
    await Promise.resolve()

    const removal = first.remove("30")
    const queuedSave31 = second.write("31", { snapshot: { ...agentSnapshot(), session: { ...agentSnapshot().session, id: "31" } }, events: [] })
    const retainOnly32 = second.retain(["32"])
    const doomedOwnerSave = second.write("30", { snapshot, events: [] })
    const clear = clearConversationOwner("owner")
    const postClearSave = second.write("30", { snapshot, events: [] })

    // Pending deletes hide pre-existing disk rows before the in-flight yield finishes.
    await expect(first.read("30")).resolves.toBeUndefined()
    await expect(first.readPage!("30", "0", "2")).resolves.toBeUndefined()
    await expect(second.read("30")).resolves.toBeUndefined()
    expect(serialize).toHaveBeenCalledTimes(1)

    release.resolve()
    await Promise.all([inFlightSave, removal, queuedSave31, retainOnly32, doomedOwnerSave, clear, postClearSave])

    expect(JSON.parse(captured[0]!).session.title).toBe("Fix tests")
    expect(JSON.parse(captured[1]!).session.title).toBe("Changed after scheduling")
    expect(serialize).toHaveBeenCalledTimes(2)
    expect(await first.read("30")).toBeUndefined()
    expect(await first.readPage!("30", "0", "2")).toBeUndefined()
    expect(await second.read("31")).toBeUndefined()
    expect((await second.read("30"))?.snapshot.session.title).toBe("Changed after scheduling")

    // A cancelled in-flight writePage does not drop a post-remove writePage for the same range.
    const pageRelease = Promise.withResolvers<void>()
    let gatedPage = true
    serialize.mockImplementation(async (snapshot, events) => {
      if (gatedPage) { gatedPage = false; await pageRelease.promise }
      return JSON.stringify({ snapshot: JSON.parse(snapshot), events })
    })
    const oldPageWrite = first.writePage!("30", pageEvents)
    await Promise.resolve()
    const removeBeforeReWrite = first.remove("30")
    const postRemovePageWrite = first.writePage!("30", pageEvents)
    pageRelease.resolve()
    await Promise.all([oldPageWrite, removeBeforeReWrite, postRemovePageWrite])
    await expect(first.readPage!("30", "0", "2")).resolves.toEqual(pageEvents)

    await clearConversationOwner("owner")
    expect(fake.rows.size).toBe(0)
  } finally { vi.unstubAllGlobals() }
})

test("a failed or unserializable queued save leaves subsequent cache operations usable", async () => {
  vi.resetModules()
  const { createConversationCache } = await import("./conversation-cache.ts")
  const encoding = await import("./conversation-cache-serializer.ts")
  vi.spyOn(encoding, "serializeConversation").mockRejectedValueOnce(new Error("Cannot encode"))
  const fake = storage()
  try {
    const cache = createConversationCache("owner", "machine")
    const unserializable = agentEvent(1, "acp", { bad: 1n } as unknown as AgentEvent["payload"])
    await expect(cache.write("30", { snapshot: agentSnapshot(), events: [] })).resolves.toBeUndefined()
    await expect(cache.write("30", { snapshot: agentSnapshot(), events: [unserializable] })).resolves.toBeUndefined()
    await cache.write("30", { snapshot: agentSnapshot(), events: [] })
    await cache.retain([])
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
