import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"
import { until } from "./fixtures/backend-peer.ts"
import { seedTurn, startSyncCluster, type SyncMachine } from "./fixtures/sync-cluster.ts"

const cluster = await startSyncCluster()
const { control, clients, team } = cluster
// Metadata mutations must stay well below the 5 MiB delivered input. Archive is
// the heaviest case: two session events, a header-only HistoryCapture, and
// pending-request reads. 16 KiB left ~0.6 KiB of headroom on main.
const ceiling = 20 * 1024
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// Instrument the native methods on just this registration. Include all reads,
// including accidental full snapshots outside the history uploader.
function meterReads(machine: SyncMachine) {
  const native = machine.registration().agents.journal.native
  const totals = new Map<string, number>()
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(native))) {
    if (!key.startsWith("agent")) continue
    const read = Reflect.get(native, key)
    if (typeof read !== "function") continue
    Object.defineProperty(native, key, { configurable: true, value: async (...args: unknown[]) => {
      const result = await Reflect.apply(read, native, args)
      const size = typeof result === "string" ? Buffer.byteLength(result) : bytes(result ?? null)
      totals.set(key, (totals.get(key) ?? 0) + size)
      return result
    } })
  }
  return totals
}

function outboxProbe(machine: SyncMachine) {
  const { native } = machine.registration().agents.journal
  return native.agentSyncOutbox.bind(native)
}

async function drained(machine: SyncMachine, read = outboxProbe(machine)) {
  await until(async () => JSON.parse(await read("-1", 1)), rows => !rows.length,
    "durable SQLite sync ACKs", 60_000)
}

async function amplification(machine: SyncMachine) {
  const { id, key, sessionId, link } = machine
  const { through } = await seedTurn(machine, "x".repeat(5 * 1024 * 1024))
  await drained(machine)
  assert.equal((await control.session(team, id, sessionId)).lastEventSeq, through)
  await machine.restart()
  await until(() => link.exchanges, rows => rows.some(row => row.path.endsWith("/catalog") && row.ok), "restart inventory")
  await drained(machine)
  await delay(1100) // Include the first periodic SQLite outbox scan.
  const uploads = () => link.exchanges.filter(row => row.path.startsWith("/api/daemon/history"))
  assert.equal(uploads().reduce((sum, row) => sum + row.sent, 0), 0, "S03 unchanged history bytes")

  const active = machine.registration().agents.journal
  const probe = outboxProbe(machine)
  const sessionProbe = active.native.agentSession.bind(active.native)
  const reads = meterReads(machine)
  const mutation = () => ({ sessionId, operationId: randomUUID() })
  async function measure(name: string, write: () => Promise<unknown>) {
    reads.clear()
    link.exchanges.length = 0
    for (const client of clients) client.link.exchanges.length = 0
    await write()
    const expected = JSON.parse(await sessionProbe(sessionId))
    await drained(machine, probe)
    await until(() => clients.every(c => c.summaries.get(key)?.session.lastEventSeq === expected.lastEventSeq),
      Boolean, name + " client projections")
    const ffi = [...reads.values()].reduce((a, b) => a + b, 0)
    const upload = link.exchanges.reduce((total, row) => total + row.sent, 0)
    const download = Math.max(...clients.map(c => c.link.exchanges.reduce((sum, row) => sum + row.received, 0)))
    const retained = Math.max(...clients.map(c => bytes(c.summaries.get(key))))
    console.log(name, { ffi, upload, download, retained })
    assert(uploads().some(row => row.ok) && reads.has("agentHistoryCaptures"), name + " missing capture")
    assert(ffi < ceiling, name + " FFI bytes " + JSON.stringify(Object.fromEntries(reads)))
    assert(upload < ceiling && download > 0 && download < ceiling && retained < ceiling, name + " amplification")
  }
  await measure("M02", () => control.rpc(team, id, "_deskfleet/session/rename", { ...mutation(), title: "After restart" }))
  await measure("M03", () => control.rpc(team, id, "_deskfleet/session/unread", mutation()))

  // Publish a second, running turn before measuring its completion. Keep the
  // large delivered input and the previous unread mark in the same Session.
  const running = await seedTurn(machine, "Next prompt", "running")
  await drained(machine, probe)
  await until(() => clients.every(c => c.summaries.get(key)?.session.lastEventSeq === running.through),
    Boolean, "running turn projections")
  await measure("M05", async () => {
    const updated = { ...running.turn, state: "completed" as const, stopReason: "end_turn", endedAt: new Date().toISOString() }
    await active.commit(await active.session(sessionId), {
      turns: [updated], events: [active.event(sessionId, "turn", updated)],
    })
  })
  for (const client of clients) {
    const session = client.summaries.get(key)!.session
    assert.equal(session.lastCompletedSeq, String(BigInt(running.through) + 1n))
    assert.equal(session.markedUnreadSeq, undefined)
  }
  await measure("M06", () => control.rpc(team, id, "_deskfleet/session/archive", mutation()))
}

async function latency(machine: SyncMachine) {
  const { id, link } = machine
  const { journal } = machine.registration().agents
  const { session: live } = await machine.create("Live")
  const { session: bulk } = await machine.create("Backfill")
  await drained(machine)
  const history = () => link.exchanges.flatMap(row => row.ok ? row.history ?? [] : [])
    .filter(page => page.sessionId === bulk.id && page.count)
  for (const client of clients) {
    client.link.rtt = 50
    client.state.copies = 100
  }
  link.rtt = 50
  link.exchanges.length = 0
  // One fixed capture has at least 60 real 200-row pages. The latency
  // clock excludes fixture creation and includes publication and both clients.
  const events = Array.from({ length: 12_000 }, (_, i) => journal.event(bulk.id, "acp", {
    sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(i) } },
  }))
  await journal.commit(await journal.session(bulk.id), { events })
  await until(history, rows => rows.length > 0, "history backfill start")
  const loop = monitorEventLoopDelay({ resolution: 5 })
  // Payload-free stage timings: journal commit, client read/apply, and
  // concurrent history upload progress for each title sample.
  const samples: {
    total: number
    journal: number
    historyPages: number
    reads: number
    changes: number
    readMs: number
    applyMs: number
    elapsedMs: number
  }[] = []
  loop.enable()
  try {
    for (let i = 0; i < 20; i++) {
      const title = "Write " + i
      const pagesBefore = history().length
      const obsBefore = clients.map(client => client.observations.length)
      const start = performance.now()
      let journalEnd = start
      await journal.serial(live.id, async () => {
        const current = await journal.session(live.id)
        const session = { ...current, title }
        await journal.commit(current, { session, events: [journal.event(live.id, "session", session)] })
        journalEnd = performance.now()
      })
      await until(() => clients.every(c => c.seen.has(title)), Boolean, "S11 " + title, 5000)
      const total = Math.max(...clients.map(c => c.seen.get(title)!)) - start
      const observed = clients.flatMap((client, index) => client.observations.slice(obsBefore[index]!))
      samples.push({
        total,
        journal: journalEnd - start,
        historyPages: history().length - pagesBefore,
        reads: observed.length,
        changes: observed.reduce((sum, row) => sum + row.changes, 0),
        readMs: Math.max(0, ...observed.map(row => row.readMs)),
        applyMs: Math.max(0, ...observed.map(row => row.applyMs)),
        elapsedMs: Math.max(0, ...observed.map(row => row.elapsedMs)),
      })
    }
  } finally { loop.disable() }
  const totals = samples.map(row => row.total).sort((a, b) => a - b)
  const p95 = totals[Math.ceil(totals.length * .95) - 1]!
  const p95Sample = samples.find(row => row.total === p95) ?? samples.at(-1)!
  const p99 = loop.percentile(99) / 1e6
  console.log("S11", {
    updates: samples.length, p95, eventLoopDelayP99: p99, uploadsDuringWrites: history().length,
    p95Stages: {
      journal: p95Sample.journal, historyPages: p95Sample.historyPages, reads: p95Sample.reads,
      changes: p95Sample.changes, readMs: p95Sample.readMs, applyMs: p95Sample.applyMs,
      elapsedMs: p95Sample.elapsedMs,
    },
  })
  assert(history().length > 1, "backfill stalled during live publication")
  assert(p95 < 500 && p99 < 50, "S11 latency budget exceeded")
  await drained(machine)
  const end = (await journal.session(bulk.id)).lastEventSeq
  assert.equal((await control.session(team, id, bulk.id, true)).lastEventSeq, end)
  assert(history().length >= 60)
  assert.equal(history().reduce((n, page) => n + page.count, 0), events.length)

  // A background reader may receive head and snapshot history invalidations
  // for one mutation. On foreground it should issue one changes GET and one
  // scoped GET.
  await delay(250)
  for (const client of clients) {
    client.reader.pause(true)
    client.link.exchanges.length = 0
  }
  await control.rpc(team, id, "_deskfleet/session/rename", {
    sessionId: live.id, title: "Scoped", operationId: randomUUID(),
  })
  await drained(machine)
  for (const client of clients) client.reader.pause(false)
  await until(() => clients.every(c => c.seen.has("Scoped")), Boolean, "S04 hint burst")
  await delay(200)
  for (const client of clients) {
    const reads = client.link.exchanges
    assert(reads.length <= 2 && reads.some(row => row.path.includes("/sync/changes")), "S04 duplicate hints")
    assert(reads.some(row => row.path.endsWith("&sessionId=" + live.id)), "S08 missing scoped read")
    assert(!reads.some(row => row.method === "_deskfleet/session/list"), "S08 full daemon list")
  }
}

try {
  const machine = await cluster.addMachine()
  await amplification(machine)
  await latency(machine)
} finally { await cluster.close() }
