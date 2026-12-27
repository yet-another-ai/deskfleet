import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { setImmediate } from "node:timers/promises"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "../agent/sessions.ts"
import type { AgentPersistence, HistoryCursor } from "../agent/store.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { HistoryProgress } from "./history-sync.ts"
import { CentralSync } from "./sync.ts"
import type { DirtySession } from "./sync-outbox.ts"

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

const session = (id: string, seq = "1") =>
  ({ id, lastEventSeq: seq, archiveState: "active" }) as AgentSessionRecord

function fixture(t: TestContext, native?: Pick<AgentPersistence, "agentSyncOutbox" | "agentSyncAck">) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const rows = new Map([["1", session("1")]])
  const uploads: string[] = [], heads: string[] = [], catalogs: string[][] = []
  const progress: HistoryProgress[] = []
  const reads: Record<string, HistoryCursor>[] = []
  const scans: number[] = []
  const hooks = {
    index: async () => {},
    snapshot: async () => {},
    inventory: async (_signal?: AbortSignal) => {},
    heads: async (): Promise<void | string[]> => {},
    history: async (_id: string, _seq: string) => {},
  }
  let emit!: (event: {sessionId: string; kind: string; payload: AgentSessionRecord}) => void
  let receipt: ((id: string) => void) | undefined
  let receiptRevision = "8"
  let revision = 0
  const events = (id: string, after: string) =>
    Array.from({ length: Math.min(200, Number(rows.get(id)!.lastEventSeq) - Number(after)) },
      (_, i) => ({ sessionId: id, seq: String(Number(after) + i + 1) }))
  const journal = {
    native,
    onReceipt: (callback: typeof receipt) => { receipt = callback; return () => { receipt = undefined } },
    id: async () => String(++revision), identity: { originId: "origin" },
    list: async () => { scans.push(rows.size); return [...rows.values()] },
    historyCaptures: async (cursors: Record<string, HistoryCursor>) => {
      reads.push(cursors)
      return Object.entries(cursors).map(([id, cursor]) => ({
        snapshot: {session: rows.get(id)}, events: events(id, cursor.afterSeq), revision: receiptRevision, commands: [],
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
    snapshot: async () => {
      const snapshot = {sessionIds: [...rows.keys()], sessionArchiveStates: Object.fromEntries(rows)}
      await hooks.snapshot()
      return snapshot
    },
  } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  let members: string[] = []
  let acceptedRevision = 0
  const early: string[] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body, signal) => {
    if (path === "/api/daemon/catalog") {
      const { snapshot, progressOrigin, revision } = body as { snapshot: {sessionIds: string[]}; progressOrigin?: string; revision: string }
      catalogs.push(snapshot.sessionIds)
      await hooks.inventory(signal)
      // A delayed response cannot roll back the server's revision fence.
      if (Number(revision) > acceptedRevision) {
        acceptedRevision = Number(revision)
        members = snapshot.sessionIds
      }
      return progressOrigin === "origin" ? {progress} : {}
    }
    if (path === "/api/daemon/session-heads") {
      for (const {session} of body as {session: AgentSessionRecord}[]) {
        if (!members.includes(session.id)) early.push(session.id)
        heads.push(session.id + "/" + session.lastEventSeq)
      }
      const accepted = await hooks.heads()
      return { accepted: accepted ?? (body as {session: AgentSessionRecord}[]).map(row => row.session.id) }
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
  }, async () => false, undefined, undefined, false, async ids => {
    const selected = ids.length ? ids.flatMap(id => rows.has(id) ? [rows.get(id)!] : []) : [...rows.values()]
    await hooks.index()
    return selected.map(session => ({session, commandRevision: receiptRevision, turns: [], permissions: [], elicitations: []}))
  })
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
  const commitReceipt = (id: string) => { receiptRevision = "9"; receipt?.(id) }
  return {rows, uploads, heads, catalogs, early, sync, change, hooks, progress, reads, scans, tick, commitReceipt}
}

interface DurableStep {
  op: string
  version: number
  dirty: boolean
  pending: number
  head: number
  history: number
}

for (const { file, steps } of quintTraces<DurableStep>("daemon_durable_sync")) test(`Quint durable sync ${file}`, async t => {
  let row: DirtySession | undefined, race = false, version = 1
  const f = fixture(t, {
    agentSyncOutbox: async () => JSON.stringify(row ? [row] : []),
    agentSyncAck: async versions => {
      if (race) { race = false; commit() }
      if (row && versions.includes(row.version)) row = undefined
    },
  })
  function commit() {
    const seq = String(++version)
    row = { sessionId: "1", version: seq, eventSeq: seq, headSeq: seq, receiptRevision: null }
    f.rows.set("1", session("1", seq)) // Deliberately bypass every notification.
  }
  f.progress.push({ sessionId: "1", lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8" })
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  let send = gate()
  let acknowledged = 1
  try {
    for (const step of steps) {
      switch (step.op) {
        case "commit": commit(); break
        case "discover":
          send = gate()
          f.hooks.heads = () => send.promise
          await f.tick(1_000)
          await f.tick(40)
          await f.tick(250)
          break
        case "delayed":
          await f.tick(1_000)
          await f.tick(250)
          break
        case "deliver":
          acknowledged = Number(f.heads.at(-1)?.split("/")[1])
          send.resolve()
          await f.tick(0)
          break
        case "reconnect":
          f.sync.disable()
          f.progress[0]!.lastEventSeq = f.progress[0]!.snapshotSeq = String(version)
          f.hooks.heads = async () => {}
          f.sync.enable()
          await f.tick(40)
          await f.tick(40)
          acknowledged = Number(f.heads.at(-1)?.split("/")[1])
          send.resolve()
          await f.tick(0)
          break
        case "race":
        case "confirm":
        case "idle":
          race = step.op === "race"
          await f.tick(1_000)
          break
        default: assert.fail(step.op)
      }
      assert.equal(row?.version, step.dirty ? String(step.version) : undefined, step.op)
      assert.equal(acknowledged, step.head, step.op)
      if (step.pending) assert.equal(f.heads.at(-1), "1/" + step.pending, step.op)
      assert.equal(Number(f.uploads.at(-1)?.split("/")[1] ?? "1"), step.history, step.op)
      assert.deepEqual(f.scans, [])
    }
  } finally { send.resolve() }
})

test("a missed inventory write can replace an older blocked catalog without a reconnect", async t => {
  let version = "10"
  const old = gate()
  const acknowledged: string[] = []
  const f = fixture(t, {
    agentSyncOutbox: async () => JSON.stringify(version ? [{ sessionId: "0", version }] : []),
    agentSyncAck: async versions => {
      acknowledged.push(...versions)
      if (versions.includes(version)) version = ""
    },
  })
  let first = true
  f.hooks.inventory = async () => {
    if (first) { first = false; await old.promise }
  }
  f.sync.enable()
  await f.tick(40)
  await f.tick(1_000)
  await f.tick(540)
  assert.deepEqual(f.catalogs, [["1"]], "a slow send of the same version should not be interrupted")
  version = "11"
  f.rows.set("2", session("2"))
  await f.tick(1_000)
  await f.tick(500)
  await f.tick(40)
  assert.deepEqual(f.catalogs, [["1"], ["1", "2"]])
  old.resolve()
  await f.tick(0)
  await f.tick(1_000)
  assert.deepEqual(acknowledged, ["11"])
})

test("an unacknowledged first page cannot hide a later dirty Session", async t => {
  const dirty = new Map<string, DirtySession>()
  const f = fixture(t, {
    agentSyncOutbox: async (after, count) => JSON.stringify([...dirty.values()]
      .filter(row => Number(row.sessionId) > Number(after)).slice(0, count)),
    agentSyncAck: async versions => { for (const version of versions) dirty.delete(version) },
  })
  for (let id = 1; id <= 129; id++) {
    const sessionId = String(id)
    f.rows.set(sessionId, session(sessionId))
    f.progress.push({ sessionId, lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8" })
  }
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  for (const sessionId of f.rows.keys()) {
    dirty.set(sessionId, { sessionId, version: sessionId, headSeq: "1", eventSeq: "1", receiptRevision: null })
  }
  f.hooks.heads = async () => ["129"]
  for (let round = 0; round < 2; round++) {
    await f.tick(1_000)
    await f.tick(10)
    await f.tick(40)
  }
  assert.equal(dirty.size, 128)
  assert.ok(!dirty.has("129"))
  assert.deepEqual(f.scans, [])
  assert.deepEqual(f.reads, [])
})

test("partial head receipts retain the unaccepted IDs despite a successful history upload", async t => {
  const dirty = new Map<string, DirtySession>(["1", "2"].map(sessionId => [sessionId, {
    sessionId, version: sessionId, headSeq: "1", eventSeq: "1", receiptRevision: "8",
  }]))
  const f = fixture(t, {
    agentSyncOutbox: async () => JSON.stringify([...dirty.values()]),
    agentSyncAck: async versions => { for (const version of versions) dirty.delete(version) },
  })
  f.rows.set("2", session("2"))
  f.hooks.heads = async () => ["1"]
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  await f.tick(1_000)
  assert.deepEqual([...dirty.keys()], ["2"])
  assert.deepEqual(f.uploads, ["1/1/8", "2/1/8"])
  f.hooks.heads = async () => {}
  await f.tick(5_000)
  await f.tick(1_000)
  assert.deepEqual(f.heads, ["1/1", "2/1", "2/1"])
  assert.equal(dirty.size, 0)
})

test("a rejected first head batch cannot indefinitely hide the next hundred Sessions", async t => {
  const f = fixture(t)
  for (let id = 1; id <= 200; id++) f.rows.set(String(id), session(String(id)))
  let attempts = 0
  f.hooks.heads = async () => { if (++attempts === 1) throw new Error("first batch failed") }
  f.sync.enable()
  await f.tick(40)
  await f.tick(40)
  assert.equal(attempts, 2)
  assert.ok(f.heads.includes("200/1"))
  await f.tick(5_000)
  assert.equal(attempts, 3)
  assert.equal(f.heads.filter(head => head === "200/1").length, 1)
})

test("allocation during a held bootstrap publishes the provisioning Session before startup", async t => {
  const f = fixture(t)
  const index = gate()
  f.hooks.index = () => index.promise
  f.sync.enable()
  await f.tick(40)
  f.rows.set("2", { ...session("2"), lifecycle: "provisioning" })
  f.commitReceipt("2")
  index.resolve()
  await setImmediate()
  await f.tick(40)
  await f.tick(40)
  assert.deepEqual(f.catalogs.at(-1), ["1", "2"])
  assert.ok(f.heads.includes("2/1"))
  await f.tick(250)
  assert.ok(f.uploads.includes("2/1/9"))
  assert.equal(f.catalogs.length, 2, "the first successful admission must not trigger a redundant snapshot")
  assert.deepEqual(f.early, [])
})

test("a receipt-only commit wakes just that Session without a new head or a reconnect", async t => {
  const f = fixture(t)
  f.progress.push({ sessionId: "1", lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8" })
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  f.commitReceipt("1")
  await f.tick(250)
  assert.deepEqual(f.reads, [{ "1": { afterSeq: "1", afterRevision: "8" } }])
  assert.deepEqual(f.uploads, ["1/1/9"])
  assert.deepEqual(f.heads, [])
  assert.deepEqual(f.scans, [])
})

test("each automatic pass bounds catch-up and admits new activity while old pages continue", async t => {
  const f = fixture(t)
  for (let id = 1; id <= 80; id++) f.rows.set(String(id), session(String(id), "600"))
  f.rows.set("81", session("81"))
  f.progress.push({ sessionId: "81", lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8" })
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  assert.deepEqual(f.reads.map(page => Object.keys(page).length), [16])
  assert.equal(f.uploads.length, 32, "one capture and one continuation batch")
  for (let seq = 2; seq <= 10; seq++) {
    const count = f.uploads.length
    f.change("81", String(seq), "turn")
    await f.tick(0)
    assert.ok(f.uploads.includes("81/" + seq + "/8"), "missing recent sequence " + seq)
    assert.ok(f.uploads.length - count <= 32)
  }
  for (let i = 0; i < 2; i++) await f.tick(0)
  for (let id = 1; id <= 80; id++) assert.ok(f.uploads.includes(id + "/600"), String(id))
  assert.deepEqual(f.scans, [])
})

test("one active Session among 2,000 catches up and streams without relisting the journal", async t => {
  const f = fixture(t)
  for (let i = 1; i <= 2000; i++) {
    const id = String(i)
    const seq = i === 1 ? "1001" : "1"
    f.rows.set(id, session(id, seq))
    // A current snapshot does not mean all event pages arrived.
    f.progress.push({ sessionId: id, lastEventSeq: "1", snapshotSeq: seq, receiptRevision: "8" })
  }
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  for (let i = 0; i < 4; i++) await f.tick(0)
  assert.equal(f.uploads.at(-1), "1/1001")
  f.change("1", "1002", "turn")
  await f.tick(250)
  assert.equal(f.uploads.at(-1), "1/1002/8")
  assert.deepEqual(f.reads.map(Object.keys), [["1"], ["1"]])
  assert.deepEqual(f.scans, [])
})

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

interface RoundStep {
  op: string
  bound: number
  firstSent: number
  secondSent: number
  attempts: number
}

async function heldRound(t: TestContext) {
  const f = fixture(t)
  for (const id of ["1", "2"]) f.rows.set(id, session(id, "600"))
  f.rows.set("3", session("3"))
  f.progress.push({ sessionId: "3", lastEventSeq: "1", snapshotSeq: "1", receiptRevision: "8" })
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  assert.deepEqual(f.uploads, ["1/200/8", "2/200/8", "1/400", "2/400"])

  // Both continuations are now owned by the pass sending Session 3.
  const upload = gate()
  f.hooks.history = async id => { if (id === "3") await upload.promise }
  f.change("3", "2", "turn")
  await f.tick(0)
  assert.equal(f.uploads.at(-1), "3/2/8")
  f.hooks.history = async () => {}
  return { f, upload }
}

for (const { file, steps } of quintTraces<RoundStep>("daemon_history_round")) test(`Quint history round ${file}`, async t => {
  const { f, upload } = await heldRound(t)
  const last = (id: string) => Number(f.uploads.findLast(row => row.startsWith(id + "/"))?.split("/")[1])
  for (const step of steps) {
    switch (step.op) {
      case "removeFirst":
      case "removeSecond":
        f.rows.delete(step.op === "removeFirst" ? "1" : "2")
        f.sync.changed()
        await f.tick(40)
        break
      case "append": f.change("2", String(step.bound), "turn"); break
      case "accept": upload.resolve(); await setImmediate(); break
      case "fail": upload.reject(new Error("lost third Session")); await setImmediate(); break
      case "drain": await f.tick(0); await f.tick(5_000); await f.tick(250); break
      default: assert.fail(step.op)
    }
    assert.deepEqual(f.scans, [])
    assert.deepEqual(f.early, [])
    assert.equal(last("1"), step.firstSent, step.op)
    assert.equal(last("2"), step.secondSent, step.op)
    assert.equal(f.uploads.filter(row => row.startsWith("3/")).length, step.attempts)
  }
})

test("deleting one queued Session while another upload is pending preserves its neighbors' history", async t => {
  const { f, upload } = await heldRound(t)
  f.rows.delete("1")
  f.sync.changed()
  await f.tick(40)
  assert.deepEqual(f.catalogs.at(-1), ["2", "3"])
  upload.resolve()
  await f.tick(0)
  await f.tick(5_000)
  await f.tick(250)
  assert.deepEqual(f.uploads.slice(5), ["2/600"])
  assert.deepEqual(f.early, [])
  assert.deepEqual(f.scans, [])
})

test("membership alone admits an already populated journal without a second local event", async t => {
  const f = fixture(t)
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  f.rows.set("2", session("2", "5"))
  f.sync.changed()
  await f.tick(40)
  await f.tick(250)
  assert.deepEqual(f.uploads, ["1/1/8", "2/5/8"])
  assert.deepEqual(f.early, [])
  assert.deepEqual(f.scans, [])
})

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

interface EpochStep {
  op: string
  version: number
  visible: number
  held: boolean
  retired: boolean
  admitted: boolean
}

for (const { file, steps } of quintTraces<EpochStep>("daemon_sync_epochs")) test(`Quint sync epochs ${file}`, async t => {
  const f = fixture(t)
  f.sync.enable()
  await f.tick(40)
  await f.tick(250)
  const old = gate()
  let signal: AbortSignal | undefined
  f.hooks.inventory = current => { signal = current; return old.promise }
  f.sync.changed()
  await f.tick(40)
  f.hooks.inventory = async () => {}
  assert.ok(signal)
  let version = 0
  for (const step of steps) {
    switch (step.op) {
      case "write":
        version++
        f.change("2", String(version), version === 1 ? "session" : "turn")
        await f.tick(40)
        break
      case "disconnect": f.sync.disable(); break
      case "reconnect": f.sync.enable(); break
      case "deadline": await f.tick(500); break
      case "accept": old.resolve(); await setImmediate(); break
      case "reject": old.reject(new Error("lost ACK")); await setImmediate(); break
      default: assert.fail(step.op)
    }
    if (step.op !== "write" && step.op !== "disconnect") {
      await f.tick(40)
      await f.tick(40)
    }
    const visible = Number(f.heads.findLast(head => head.startsWith("2/"))?.slice(2) ?? 0)
    assert.deepEqual(f.early, [], step.op)
    assert.equal(version, step.version)
    if (step.held) assert.equal(signal.aborted, step.retired, step.op)
    assert.equal(f.catalogs.some(ids => ids.includes("2")), step.admitted, step.op)
    assert.equal(visible, step.visible, step.op)
  }
})

test("a catalog snapshot completing after disconnect cannot start a POST", async t => {
  const f = fixture(t)
  const snapshot = gate()
  let started = false
  f.hooks.snapshot = () => { started = true; return snapshot.promise }
  f.sync.enable()
  await f.tick(40)
  f.sync.disable()
  snapshot.resolve()
  await setImmediate()
  assert.ok(started)
  assert.deepEqual(f.catalogs, [])
})

for (const reconnect of [true, false]) {
  test(reconnect ? "reconnect publishes a new head within 80ms despite an outstanding catalog POST"
    : "a new Session overtakes a stalled catalog POST within one second", async t => {
    const f = fixture(t)
    f.sync.enable()
    await f.tick(40)
    await f.tick(250)
    const old = gate()
    f.hooks.inventory = () => old.promise
    f.sync.changed()
    await f.tick(40)
    f.hooks.inventory = async () => {}
    if (reconnect) { f.sync.disable(); f.sync.enable() }
    f.change("2", "1")
    // The old transport deliberately ignores cancellation.
    for (let elapsed = 0; elapsed < (reconnect ? 80 : 1_000); elapsed += 40) await f.tick(40)
    const published = f.catalogs.at(-1)
    if (!reconnect) await f.tick(40)
    const sent = f.heads.includes("2/1")
    old.resolve()
    await setImmediate()
    assert.deepEqual(f.catalogs.slice(0, 2), [["1"], ["1"]])
    assert.deepEqual(published, ["1", "2"])
    assert.ok(sent)

    // A late ACK for the old membership must not force a fresh inventory.
    const count = f.catalogs.length
    f.change("2", "2", "turn")
    await f.tick(40)
    await f.tick(40)
    assert.ok(f.heads.includes("2/2"))
    assert.equal(f.catalogs.length, count)
    assert.deepEqual(f.early, [])
  })
}

for (const lane of ["heads", "history"] as const) {
  test(`reconnect resumes ${lane} before its previous POST returns`, async t => {
    const f = fixture(t)
    const old = gate()
    f.hooks[lane] = () => old.promise
    f.sync.enable()
    await f.tick(40)
    await f.tick(250)
    f.sync.disable()
    f.hooks[lane] = async () => {}
    f.sync.enable()
    f.change("1", "2", "turn")
    await f.tick(40)
    await f.tick(40)
    await f.tick(250)
    const beforeRelease = lane === "heads" ? [...f.heads] : [...f.uploads]
    old.resolve()
    await setImmediate()
    assert.deepEqual(beforeRelease, lane === "heads" ? ["1/1", "1/2"] : ["1/1/8", "1/2/8"])
  })
}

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
