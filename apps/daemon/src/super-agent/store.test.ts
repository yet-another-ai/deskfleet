import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openCatalog } from "@deskfleet/native"
import { LocalSuperStore } from "./store.ts"
import { observeUserState, type SuperStateStore, type SuperUserState } from "./state.ts"
import { superWorkspaces } from "./workspaces.ts"
import { DaemonCatalog } from "../machine/catalog.ts"

test("front desk edits are durable, serialized and isolated per user; stale writers fail", async t => {
  const root = await mkdtemp(join(tmpdir(), "deskfleet-front-state-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const open = () => openCatalog(join(root, "old.sqlite"), "machine")
  const db = await open()
  const store = new LocalSuperStore<string[]>(db)
  const stale = new LocalSuperStore<string[]>(db)
  await store.init()
  await store.update("one", () => [], rows => rows.push("first"))
  await stale.init()
  await Promise.all(["a", "b"].map(id => store.update("one", () => [], rows => rows.push(id))))
  await assert.rejects(stale.update("one", () => [], rows => rows.push("stale")), /changed during write/)
  await assert.rejects(store.update("one", () => [], rows => { rows.length = 0; throw Error("interrupted") }))
  await store.update("two", () => [], rows => rows.push("private"))
  store.get("one")!.push("outside")
  await db.close()
  const reopened = await open()
  try {
    const loaded = new LocalSuperStore<string[]>(reopened)
    await loaded.init()
    assert.deepEqual(loaded.get("one"), ["first", "a", "b"])
    assert.deepEqual(loaded.get("two"), ["private"])
  } finally { await reopened.close() }
})

test("peek shares the live ledger buffer; get returns an isolated clone", async () => {
  const rows = new Map<string, { revision: number; stateJson: string }>()
  const catalog = {
    async superAgentStates() {
      return [...rows.entries()].map(([userId, row]) => ({ userId, revision: row.revision, stateJson: row.stateJson }))
    },
    async saveSuperAgentState(userId: string, expectedRevision: number, stateJson: string) {
      const current = rows.get(userId)?.revision ?? 0
      if (current !== expectedRevision) throw new Error("changed during write")
      rows.set(userId, { revision: expectedRevision + 1, stateJson })
    },
  }
  const store = new LocalSuperStore<{ rooms: { id: string; blob: string }[]; intents: string[] }>(catalog)
  await store.init()
  const fat = "x".repeat(64 * 1024)
  await store.update("alice", () => ({ rooms: [], intents: [] }), state => {
    for (let i = 0; i < 32; i++) state.rooms.push({ id: `room-${i}`, blob: fat })
    for (let i = 0; i < 256; i++) state.intents.push(`intent-${i}:${fat}`)
  })

  const peeked = store.peek("alice")
  const cloned = store.get("alice")
  assert.ok(peeked)
  assert.ok(cloned)
  assert.equal(peeked, store.peek("alice"), "repeated peek must reuse the live buffer")
  assert.notEqual(cloned, peeked, "get must not return the live buffer")
  assert.notEqual(store.get("alice"), cloned, "each get must allocate a fresh clone")
  cloned!.rooms[0]!.blob = "mutated"
  assert.equal(store.peek("alice")!.rooms[0]!.blob, fat, "mutating a get() clone must not change the live ledger")
})

test("observeUserState prefers peek over cloning get", () => {
  const live: SuperUserState = { rooms: [], intents: [] }
  let gets = 0
  let peeks = 0
  const withPeek: SuperStateStore = {
    get() { gets++; return structuredClone(live) },
    peek() { peeks++; return live },
    users: () => ["alice"],
    async update() { throw new Error("unused") },
  }
  const withoutPeek: SuperStateStore = {
    get() { gets++; return structuredClone(live) },
    users: () => ["alice"],
    async update() { throw new Error("unused") },
  }

  assert.equal(observeUserState(withPeek, "alice"), live)
  assert.equal(peeks, 1)
  assert.equal(gets, 0)

  const fallback = observeUserState(withoutPeek, "alice")
  assert.deepEqual(fallback, live)
  assert.notEqual(fallback, live)
  assert.equal(gets, 1)
})

test("default worker directory is created once per user and excluded from cross-project evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "deskfleet-front-workspace-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const catalog = new DaemonCatalog(root)
  await catalog.init()
  try {
    const { workspaces, ensureDefaultWorkspace } = superWorkspaces(catalog, root)
    assert.deepEqual(await workspaces("one"), [])
    const [first, duplicate, second] = await Promise.all(["one", "one", "two"].map(ensureDefaultWorkspace))
    assert.equal(first, duplicate)
    assert.notEqual(first, second)
    assert.deepEqual(await workspaces("one"), [])
    assert.deepEqual((await workspaces("one", true)).map(x => x.id), [first])
    assert.deepEqual((await workspaces("two", true)).map(x => x.id), [second])
  } finally { await catalog.close() }
})
