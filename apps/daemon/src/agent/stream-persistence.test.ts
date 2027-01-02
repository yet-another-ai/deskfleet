import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { openInMemoryCatalog, type NativeCatalog } from "@deskfleet/native"
import { AgentJournal, timestamp, type AgentPersistence } from "./store.ts"
import { markSessionRead } from "./session-metadata.ts"
import type { AgentCommand, AgentEvent, AgentPreview, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "./sessions.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import { CentralSync } from "../central/sync.ts"

async function fixture(t: TestContext) {
  const native = await openInMemoryCatalog("streaming")
  t.after(() => native.close())
  const workspace = await native.createWorkspace("Streaming", [{ path: process.cwd() }])
  let failWrite = false
  let writes = 0
  const persistence = new Proxy(native, {
    get(target, property) {
      if (property === "agentCommit") return async (value: string) => {
        writes++
        if (failWrite) { failWrite = false; throw new Error("disk unavailable") }
        return native.agentCommit(value)
      }
      const value = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as AgentPersistence
  const journal = new AgentJournal(persistence)
  await journal.init()
  const session = await journal.create({
    id: await journal.id(), operationId: randomUUID(), actor: journal.actor(),
    workspaceId: workspace.id, method: "_deskfleet/session/create", params: {},
    isCanonical: true, status: "accepted", receivedAt: timestamp(),
  }, workspace.id, "Streaming", "directory", "codex")
  const events: AgentEvent[] = [], previews: AgentPreview[] = [], failures: unknown[] = []
  journal.onEvent(event => events.push(event))
  journal.onPreview(preview => previews.push(preview))
  const stream = (text: string) => journal.stream(journal.event(session.id, "acp", {
    sessionId: "provider", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
  }), error => failures.push(error))
  return { native, journal, session, events, previews, failures, stream, writes: () => writes, failWrite: () => { failWrite = true } }
}

test("text previews are immediate and continuous output commits at five seconds from the first chunk", async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.stream("first")
  assert.equal(f.writes(), 0)
  assert.equal(f.previews.length, 1)
  assert.equal(f.previews[0]!.offset, 0)
  assert.equal(f.previews[0]!.baseSeq, f.session.lastEventSeq)
  assert.equal(f.events.length, 0)
  assert.deepEqual(await f.journal.history(f.session.id, f.session.lastEventSeq), [])
  for (let second = 1; second < 5; second++) {
    t.mock.timers.tick(1_000)
    await f.stream(String(second))
    assert.equal(f.writes(), 0)
  }
  t.mock.timers.tick(1_000)
  await f.journal.serial(f.session.id, async () => {}, { flushStreaming: false })
  assert.equal(f.writes(), 1)
  assert.equal(f.events.length, 5)
  assert.deepEqual(f.events.map(event => event.seq), [1, 2, 3, 4, 5].map(offset => String(BigInt(f.session.lastEventSeq) + BigInt(offset))))
  assert.equal(f.journal.preview(f.session.id), undefined)
  const previous = f.previews[0]!.streamId
  await f.stream("next window")
  assert.notEqual(f.previews.at(-1)!.streamId, previous)
  assert.equal(f.previews.at(-1)!.baseSeq, f.events.at(-1)!.seq)
  await f.journal.serial(f.session.id, async () => {})
})

test("domain operations flush preceding text before reading their durable sequence", async t => {
  const f = await fixture(t)
  await f.stream("before tool")
  const replay = f.journal.preview(f.session.id)!
  await f.stream("second")
  assert.equal(replay.events.length, 1, "Subscription replay is a stable copy")
  await f.journal.serial(f.session.id, async () => {
    const current = await f.journal.session(f.session.id)
    assert.equal(current.lastEventSeq, String(BigInt(f.session.lastEventSeq) + 2n))
    await f.journal.commit(current, { events: [f.journal.event(f.session.id, "acp", {
      sessionId: "provider", update: { sessionUpdate: "tool_call", toolCallId: "tool", title: "Read", status: "pending" },
    })] })
  })
  assert.equal(f.writes(), 2)
  assert.deepEqual(f.events.map(event => "update" in event.payload && event.payload.update.sessionUpdate), ["agent_thought_chunk", "agent_thought_chunk", "tool_call"])
  assert.deepEqual(await f.journal.history(f.session.id, f.session.lastEventSeq), f.events)
})

function observeUploads(t: TestContext, journal: AgentJournal, native?: NativeCatalog) {
  const uploads: { events: AgentEvent[]; commands: AgentCommand[]; snapshot?: AgentSnapshot }[] = []
  const heads: string[] = [], catalogs: string[][] = []
  const sync = new CentralSync({ journal, onEvent: journal.onEvent.bind(journal) } as AgentSessions,
    {
      snapshot: async () => ({ ...await native?.snapshot(), sessionIds: (await journal.list()).map(row => row.id) }),
      onChange: () => () => {},
    } as unknown as DaemonCatalog,
    { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders,
    async (path, value) => {
      if (native && path.endsWith("catalog")) {
        const { snapshot } = value as {snapshot: {workspaces: {name: string}[]}}
        catalogs.push(snapshot.workspaces.map(row => row.name).sort())
      }
      if (path.endsWith("session-heads")) {
        const rows = value as Pick<AgentSnapshot, "session">[]
        for (const { session } of rows) heads.push(session.lastEventSeq)
        return { accepted: rows.map(row => row.session.id) }
      }
      if (!path.endsWith("history")) return {}
      const upload = value as typeof uploads[number]
      uploads.push(upload)
      return { lastEventSeq: upload.events.at(-1)?.seq ?? upload.snapshot!.session.lastEventSeq }
    }, async () => false, undefined, undefined, false, async ids => JSON.parse(await journal.native.agentSyncIndex(ids)))
  t.after(() => sync.close())
  return { sync, uploads, catalogs, heads }
}

test("central synchronization observes only durable history and does not shorten the text window", async t => {
  const f = await fixture(t)
  await f.stream("not yet persisted")
  const { sync, uploads } = observeUploads(t, f.journal)
  sync.enable()
  await sync.flush()
  assert.equal(f.writes(), 0)
  assert.ok(uploads.every(upload => upload.events.every(event => event.kind !== "acp")))
  await f.journal.serial(f.session.id, async () => {})
  await sync.flush()
  assert.ok(uploads.at(-1)!.events.some(event => event.kind === "acp"))
})

test("the SQLite outbox repairs a completely silent workspace, head, history and receipt write", async t => {
  const { journal, native, session } = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const { sync, uploads, catalogs, heads } = observeUploads(t, journal, native)
  sync.enable()
  await sync.flush()
  assert.equal(await native.agentSyncOutbox("-1", 128), "[]")
  uploads.length = heads.length = catalogs.length = 0

  // This writer shares SQLite but has no subscribers. No manual flush,
  // socket reconnect or later domain notification can rescue these writes.
  const silent = new AgentJournal(native)
  await silent.init()
  await native.createWorkspace("Silent", [{ path: process.cwd() }])
  await silent.commit(session, { events: [silent.event(session.id, "session", session)] })
  const poll = async () => {
    for (let i = 0; i < 100; i++) {
      t.mock.timers.tick(40)
      // Yield to outstanding native I/O on the same SQLite connection.
      if (await native.agentSyncOutbox("-1", 128) === "[]") return
    }
    assert.fail("SQLite work was not acknowledged")
  }
  await poll()
  assert.deepEqual(catalogs, [["Silent", "Streaming"]])
  assert.deepEqual(heads, ["1"])
  assert.deepEqual(uploads.map(upload => upload.events.map(event => event.seq)), [["1"]])
  const operationId = randomUUID()
  await markSessionRead(silent, {
    id: await silent.id(), operationId, sessionId: session.id,
    actor: {kind: "user", userId: "alice"}, method: "_deskfleet/session/read",
    params: {throughSeq: "0"}, isCanonical: true, status: "accepted", receivedAt: timestamp(),
  }, () => false)
  await poll()
  assert.deepEqual(uploads.at(-1)!.commands.map(command => command.operationId), [operationId])
  assert.deepEqual(uploads.at(-1)!.events, [])
  assert.deepEqual(heads, ["1"])
  assert.equal(catalogs.length, 1)
})

test("a committed Session publishes its provisioning state before the first event", async t => {
  const { journal, events } = await fixture(t)
  const { sync, uploads } = observeUploads(t, journal)
  sync.enable()
  await sync.flush()
  uploads.length = 0
  const operationId = randomUUID()
  const created = await journal.create({
    id: await journal.id(), operationId, actor: journal.actor(), method: "_deskfleet/session/create",
    params: {}, isCanonical: true, status: "accepted", receivedAt: timestamp(),
  }, undefined, "Provisioning", "directory", "codex")
  await sync.flush()
  assert.deepEqual(events, [])
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0]!.snapshot?.session.id, created.id)
  assert.equal(uploads[0]!.snapshot?.session.lifecycle, "provisioning")
  assert.deepEqual(uploads[0]!.events, [])
  assert.deepEqual(uploads[0]!.commands.map(command => command.operationId), [operationId])
})

test("a repeated read mark publishes its committed receipt without advancing history", async t => {
  const f = await fixture(t)
  const sessionId = f.session.id
  const mark = async (): Promise<AgentCommand> => ({
    id: await f.journal.id(), operationId: randomUUID(), sessionId,
    actor: { kind: "user", userId: "alice" }, method: "_deskfleet/session/read",
    params: { throughSeq: "1" }, isCanonical: true, status: "accepted", receivedAt: timestamp(),
  })
  const { sync, uploads } = observeUploads(t, f.journal)
  const receipts: string[] = []
  const unsubscribe = f.journal.onReceipt(id => receipts.push(id))
  await f.stream("first")
  const initial = await markSessionRead(f.journal, await mark(), () => false)
  assert.deepEqual(receipts, [], "The Session event already wakes synchronization")
  sync.enable()
  await sync.flush()
  uploads.length = 0
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const repeat = await mark()
  f.failWrite()
  await assert.rejects(markSessionRead(f.journal, repeat, () => false), /disk unavailable/)
  assert.deepEqual(receipts, [])
  await markSessionRead(f.journal, repeat, () => false)
  unsubscribe()
  assert.deepEqual(receipts, [sessionId])
  assert.deepEqual(await f.journal.history(sessionId, initial.session.lastEventSeq), [])
  t.mock.timers.tick(250)
  await sync.flush()
  assert.deepEqual(uploads.map(upload => upload.commands.map(command => command.operationId)), [[repeat.operationId]])
  assert.deepEqual(uploads[0]!.events, [])
})

test("failed timed persistence retains the preview without publishing durable events", async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await f.stream("retry me")
  f.failWrite()
  t.mock.timers.tick(5_000)
  await f.journal.serial(f.session.id, async () => {}, { flushStreaming: false })
  assert.equal(f.failures.length, 1)
  assert.equal(f.events.length, 0)
  assert.equal(f.journal.preview(f.session.id)?.events.length, 1)
  assert.deepEqual(await f.journal.history(f.session.id, f.session.lastEventSeq), [])
  await f.journal.serial(f.session.id, async () => {})
  assert.equal(f.events.length, 1)
  assert.equal(f.journal.preview(f.session.id), undefined)
})

test("high-priority commands preempt queued background ACP commits while preserving contiguous sequences", async t => {
  const f = await fixture(t)
  await f.stream("buffered-before-command")
  let markBlocked!: () => void
  const blocked = new Promise<void>(resolve => { markBlocked = resolve })
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const order: string[] = []
  const blocker = f.journal.serial(f.session.id, async () => {
    order.push("blocker")
    markBlocked()
    await gate
  }, { flushStreaming: false })
  await blocked
  const background = Array.from({ length: 5 }, (_, index) =>
    f.journal.appendAcp(f.session.id, () => {
      order.push(`acp-${index}`)
      return {
        events: [f.journal.event(f.session.id, "acp", {
          sessionId: "provider", update: { sessionUpdate: "tool_call_update", toolCallId: `tool-${index}`, status: "in_progress" },
        })],
      }
    }))
  const interactive = f.journal.serial(f.session.id, async () => {
    order.push("interactive")
    const current = await f.journal.session(f.session.id)
    const command: AgentCommand = {
      id: await f.journal.id(), operationId: randomUUID(), sessionId: f.session.id,
      actor: f.journal.actor(), method: "_deskfleet/input/withdraw", params: {},
      isCanonical: true, status: "completed", receivedAt: timestamp(), completedAt: timestamp(),
    }
    await f.journal.commit(current, {
      command,
      events: [f.journal.event(f.session.id, "command", command, { commandId: command.id })],
    })
  }, { priority: "high" })
  releaseGate()
  await Promise.all([blocker, interactive, ...background])
  assert.equal(order[0], "blocker")
  assert.equal(order[1], "interactive")
  assert.deepEqual(order.slice(2), ["acp-0", "acp-1", "acp-2", "acp-3", "acp-4"])
  const history = await f.journal.history(f.session.id, f.session.lastEventSeq, 50)
  assert.equal(history.length, 7)
  assert.equal(history[0]!.kind, "acp")
  assert.equal(history[1]!.kind, "command")
  assert.deepEqual(history.map(event => event.seq), ["1", "2", "3", "4", "5", "6", "7"])
})

test("consecutive appendAcp updates coalesce with buffered text into one commit and preserve interleaved order", async t => {
  const f = await fixture(t)
  await f.stream("text-1")
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const blocker = f.journal.serial(f.session.id, () => gate, { flushStreaming: false })
  const firstBatch = [
    f.journal.appendAcp(f.session.id, () => ({
      events: [f.journal.event(f.session.id, "acp", {
        sessionId: "provider", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" },
      })],
    })),
    f.journal.appendAcp(f.session.id, () => ({
      events: [f.journal.event(f.session.id, "acp", {
        sessionId: "provider", update: { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed" },
      })],
    })),
  ]
  const interleavedText = f.stream("text-2")
  const secondBatch = [
    f.journal.appendAcp(f.session.id, () => ({
      events: [f.journal.event(f.session.id, "acp", {
        sessionId: "provider", update: { sessionUpdate: "tool_call_update", toolCallId: "t3", status: "completed" },
      })],
    })),
    f.journal.appendAcp(f.session.id, () => ({
      events: [f.journal.event(f.session.id, "acp", {
        sessionId: "provider", update: { sessionUpdate: "tool_call_update", toolCallId: "t4", status: "completed" },
      })],
    })),
  ]
  releaseGate()
  await Promise.all([blocker, ...firstBatch, interleavedText, ...secondBatch])
  // text-1 + t1 + t2 commit together (1 write), then text-2 + t3 + t4 commit together (2 writes total).
  assert.equal(f.writes(), 2)
  const history = await f.journal.history(f.session.id, f.session.lastEventSeq, 20)
  assert.deepEqual(
    history.map(event => {
      if (event.kind !== "acp" || !("update" in event.payload)) return event.kind
      const update = event.payload.update
      return update.sessionUpdate === "tool_call_update" ? update.toolCallId
        : update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text" ? update.content.text
        : update.sessionUpdate
    }),
    ["text-1", "t1", "t2", "text-2", "t3", "t4"],
  )
})
