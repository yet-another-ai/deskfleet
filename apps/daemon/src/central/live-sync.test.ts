import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { setImmediate } from "node:timers/promises"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "../agent/sessions.ts"
import type { HistoryCursor } from "../agent/store.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { HistoryProgress } from "./history-sync.ts"
import { CentralSync } from "./sync.ts"

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

const session = (id: string, seq = "1") =>
  ({ id, lastEventSeq: seq, archiveState: "active" }) as AgentSessionRecord

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const rows = new Map([["1", session("1")]])
  const uploads: string[] = [], heads: string[] = [], catalogs: string[][] = []
  const progress: HistoryProgress[] = []
  const reads: Record<string, HistoryCursor>[] = []
  const hooks = {
    inventory: async () => {},
    history: async (_id: string, _seq: string) => {},
  }
  let emit!: (event: {sessionId: string; kind: string; payload: AgentSessionRecord}) => void
  let revision = 0
  const events = (id: string, after: string) =>
    Array.from({ length: Math.min(200, Number(rows.get(id)!.lastEventSeq) - Number(after)) },
      (_, i) => ({ sessionId: id, seq: String(Number(after) + i + 1) }))
  const journal = {
    id: async () => String(++revision), identity: { originId: "origin" },
    list: async () => [...rows.values()],
    historyCaptures: async (cursors: Record<string, HistoryCursor>) => {
      reads.push(cursors)
      return Object.entries(cursors).map(([id, cursor]) => ({
        snapshot: {session: rows.get(id)}, events: events(id, cursor.afterSeq), revision: "8", commands: [],
      }))
    },
    historyPages: async (cursors: Record<string, string>) =>
      Object.fromEntries(Object.entries(cursors).map(([id, seq]) => [id, events(id, seq)])),
  }
  const agents = {
    journal, onEvent: (callback: typeof emit) => { emit = callback; return () => {} },
  } as unknown as AgentSessions
  const catalog = {
    onChange: () => () => {},
    snapshot: async () => ({
      sessionIds: [...rows.keys()], sessionArchiveStates: Object.fromEntries(rows),
    }),
  } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  let members: string[] = []
  const early: string[] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path === "/api/daemon/catalog") {
      const { snapshot, progressOrigin } = body as { snapshot: {sessionIds: string[]}; progressOrigin?: string }
      catalogs.push(snapshot.sessionIds)
      await hooks.inventory()
      members = snapshot.sessionIds
      return progressOrigin === "origin" ? {progress} : {}
    }
    if (path === "/api/daemon/session-heads") {
      for (const {session} of body as {session: AgentSessionRecord}[]) {
        if (!members.includes(session.id)) early.push(session.id)
        heads.push(session.id + "/" + session.lastEventSeq)
      }
      return {}
    }
    const send = async ({sessionId, events, receiptRevision}: {
      sessionId: string; events: {seq: string}[]; receiptRevision?: string
    }) => {
      if (!members.includes(sessionId)) early.push(sessionId)
      const seq = events.at(-1)?.seq ?? rows.get(sessionId)!.lastEventSeq
      uploads.push(sessionId + "/" + seq + (receiptRevision ? "/" + receiptRevision : ""))
      await hooks.history(sessionId, seq)
      return { sessionId, lastEventSeq: seq }
    }
    return Array.isArray(body) ? Promise.all(body.map(send)) : send(body as Parameters<typeof send>[0])
  }, async () => false, undefined, undefined, false, async () =>
    [...rows.values()].map(session => ({session, commandRevision: "8", turns: [], permissions: [], elicitations: []})))
  t.after(async () => {
    sync.disable()
    t.mock.timers.tick(30_000)
    await sync.close()
  })
  const change = (id: string, seq: string, kind = "session") => {
    rows.set(id, session(id, seq))
    emit({sessionId: id, kind, payload: rows.get(id)!})
  }
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate() }
  return {rows, uploads, heads, catalogs, early, sync, change, hooks, progress, reads, tick}
}

for (const fail of [false, true]) {
  test("inventory and live activity overtake 60 history pages, final failure=" + fail, async t => {
    const f = fixture(t)
    f.rows.set("1", session("1", "12000"))
    let lost = false
    f.hooks.history = async (_id, seq) => {
      await new Promise(resolve => setTimeout(resolve, 200))
      if (fail && seq === "12000" && !lost) { lost = true; throw new Error("response lost") }
    }
    f.sync.enable()
    await f.tick(40)
    await f.tick(250)
    assert.equal(f.uploads.length, 1)
    f.sync.changed()
    f.change("2", "1")
    f.change("1", "12001", "turn")
    await f.tick(40)
    await f.tick(40)
    assert.deepEqual(f.catalogs.at(-1), ["1", "2"])
    assert.ok(f.heads.includes("2/1") && f.heads.includes("1/12001"))
    assert.equal(f.uploads.length, 1)
    for (let page = 0; page < 61; page++) {
      await f.tick(200)
      await f.tick(0) // Let each bounded replay pass yield to fresh inventory.
    }
    assert.deepEqual(f.uploads.slice(0, 3), ["1/200/8", "1/400", "2/1/8"])
    assert.equal(f.uploads[60], "1/12000")
    assert.equal(lost, fail)
    if (fail) {
      await f.tick(5_000)
      await f.tick(250)
      assert.equal(f.uploads.at(-1), "1/12000/8")
      await f.tick(200)
    }
    assert.equal(f.uploads.at(-1), fail ? "1/12001" : "1/12001/8")
    await f.tick(200)
    assert.deepEqual(f.early, [])
  })
}

test("neither an in-flight catalog nor a history-only pass can upload an unknown ID", async t => {
  const f = fixture(t)
  const inventory = gate()
  f.hooks.inventory = () => inventory.promise
  f.sync.enable()
  await f.tick(40)
  f.change("2", "1")
  await f.tick(250)
  assert.equal(f.uploads.length, 0)
  inventory.resolve()
  await setImmediate()
  await f.tick(40)
  await f.tick(250)
  f.rows.set("3", session("3"))
  f.sync.changed("3")
  await f.tick(250)
  assert.ok(!f.uploads.includes("3/1/8"))
  await f.tick(40)
  await f.tick(250)
  assert.ok(f.uploads.includes("3/1/8"))
  assert.deepEqual(f.early, [])
})

test("restart, a lost receipt ACK and a server rollback use independent durable cursors", async t => {
  const f = fixture(t)
  f.progress.push({sessionId: "1", lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8"})
  f.sync.enable()
  await f.sync.flush()
  assert.deepEqual(f.reads, [])
  f.sync.disable()
  f.progress[0]!.receiptRevision = null
  f.hooks.history = async () => { throw new Error("ACK lost") }
  f.sync.enable()
  await assert.rejects(f.sync.flush(), /ACK lost/)
  assert.deepEqual(f.reads, [{"1": {afterSeq: "1", afterRevision: "-1"}}])
  f.sync.disable()
  f.progress[0]!.receiptRevision = "8"
  f.sync.enable()
  await f.sync.flush()
  assert.equal(f.reads.length, 1)
  f.sync.disable()
  f.progress[0]!.lastEventSeq = "0"
  f.hooks.history = async () => {}
  f.sync.enable()
  await f.sync.flush()
  assert.deepEqual(f.reads.at(-1), {"1": {afterSeq: "0", afterRevision: "8", snapshotSeq: "1"}})
})

test("a reconnect and live updates do not wait on a timed-out history POST", async t => {
  const f = fixture(t)
  const upload = gate()
  f.hooks.history = () => upload.promise
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  f.sync.disable()
  f.sync.enable()
  f.change("1", "2", "turn")
  await f.tick(40)
  await f.tick(40)
  assert.ok(f.heads.includes("1/2"))
  assert.equal(f.uploads.length, 1)
  upload.reject(new Error("request timed out"))
  await setImmediate()
  f.hooks.history = async () => {}
  await f.sync.flush()
  assert.equal(f.uploads.at(-1), "1/2/8")
})
