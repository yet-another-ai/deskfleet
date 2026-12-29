import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { AgentJournal, HistoryCursor } from "../agent/store.ts"
import type { AgentSessions } from "../agent/sessions.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { ScheduledTask } from "@deskfleet/protocol/schedule"
import { CentralSync } from "./sync.ts"
import { SyncLane } from "./sync-lane.ts"

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  return async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(resolve => setImmediate(resolve)) }
}

test("continuous writes replace one slow send without starving its successor", async t => {
  const tick = clock(t)
  let fail!: (error: Error) => void, accept!: () => void
  const first = new Promise<void>((_, reject) => { fail = reject })
  const second = new Promise<void>(resolve => { accept = resolve })
  const signals: AbortSignal[] = []
  const lane = new SyncLane(async (_, signal) => {
    signals.push(signal)
    if (signals.length === 1) await first
    else if (signals.length === 2) await second
  }, 40, "latest")
  t.after(() => lane.disable())
  lane.enable()
  lane.request()
  await tick(40)
  for (let i = 0; i < 40; i++) {
    lane.changed()
    await tick(40)
  }
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false])
  fail(new Error("retired transport timed out"))
  await tick(40)
  await tick(5_000)
  assert.equal(signals.length, 2, "late failure must not release the active slot or restart backoff")
  accept()
  await lane.idle()
  await tick(40)
  assert.equal(signals.length, 3, "the unacknowledged trailing change still runs")
})

test("only a new change can expedite the first retry, even during a sustained outage", async t => {
  const tick = clock(t)
  let attempts = 0
  const lane = new SyncLane(async () => {
    attempts++
    if (attempts < 3 || attempts === 4) throw new Error("Offline")
  })
  t.after(() => lane.disable())
  lane.enable()
  lane.request()
  await tick(40)
  lane.request() // An internal wakeup does not imply a new revision.
  await tick(40)
  assert.equal(attempts, 1)
  lane.changed()
  lane.changed()
  await tick(40)
  assert.equal(attempts, 2)
  lane.changed()
  await tick(4_999)
  assert.equal(attempts, 2)
  await tick(1)
  assert.equal(attempts, 3)
  lane.changed()
  await tick(40)
  await tick(4_999)
  lane.changed() // Keep an earlier retry instead of starting a fresh window.
  await tick(1)
  assert.equal(attempts, 5)
})

for (const late of [false, true]) {
  test(`a failure ${late ? "settling after" : "before"} reconnect cannot consume the new connection's first retry`, async t => {
    const tick = clock(t)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let attempts = 0
    const lane = new SyncLane(async () => {
      attempts++
      if (late && attempts === 1) await pending
      if (attempts <= 2) throw new Error("Offline")
    })
    t.after(() => lane.disable())
    lane.enable()
    lane.request()
    await tick(40)
    lane.disable()
    lane.request()
    lane.enable()
    release()
    await lane.idle()
    await tick(40)
    assert.equal(attempts, 2, "Reconnect uses the normal window even if the prior POST rejected late")
    lane.changed()
    await tick(40)
    assert.equal(attempts, 3, "A fresh revision can overtake the new connection's first retry")
  })
}

function journalIds() {
  let id = 0n
  return async () => String(++id)
}

async function historyPages(this: AgentJournal, cursors: Record<string, string>) {
  return Object.fromEntries(await Promise.all(Object.entries(cursors).map(async ([id, after]) =>
    [id, await this.history(id, after, 200)])))
}

async function capture(this: AgentJournal, cursors: Record<string, HistoryCursor>) {
  return Promise.all(Object.entries(cursors).map(async ([id, cursor]) => ({
    snapshot: await this.read(id), events: await this.history(id, cursor.afterSeq, 200),
    ...await this.commandsSince(id, cursor.afterRevision),
  })))
}

test("catalog publication reports runtime desktop support and updates after authorization changes", async t => {
  let desktop = false, preview = false
  const agents = { onEvent: () => () => {}, journal: { id: journalIds(), list: async () => [] } } as unknown as AgentSessions
  const githubBranches = [{ sessionId: "1", repositories: [{ repository: "owner/repo", headRepository: "owner/repo", branch: "feature" }] }]
  const catalog = { snapshot: async () => ({ githubBranches }), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const published: boolean[] = []
  const sync = new CentralSync(agents, catalog, providers, async (_path, body) => {
    assert.deepEqual((body as { snapshot: unknown }).snapshot, { githubBranches })
    assert.equal((body as { capabilities: { mux: string } }).capabilities.mux, "fixed4-v1")
    assert.equal((body as { capabilities: { desktopPreview?: string } }).capabilities.desktopPreview, preview ? "jpeg-v1" : undefined)
    assert.equal("muxServer" in (body as { capabilities: object }).capabilities, false, "only the backend advertises its own support")
    published.push((body as { capabilities: { desktop: boolean } }).capabilities.desktop)
  }, async probe => probe ? preview : desktop)
  t.after(() => sync.close())
  sync.enable()
  await sync.flush()
  desktop = true
  sync.changed()
  await sync.flush()
  preview = true
  sync.changed()
  await sync.flush()
  assert.deepEqual(published, [false, true, true])
})

test("catalog revisions are allocated before capture and advance through retries and synchronization restart", async t => {
  let allocated = 0n
  const steps: string[] = []
  const agents = { onEvent: () => () => {}, journal: {
    list: async () => [],
    id: async () => { await Promise.resolve(); steps.push(`allocate:${++allocated}`); return String(allocated) },
  } } as unknown as AgentSessions
  const catalog = { onChange: () => () => {}, snapshot: async () => {
    assert.equal(steps.at(-1), `allocate:${allocated}`)
    steps.push(`capture:${allocated}`)
    return { sessionIds: [] }
  } } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const revisions: string[] = []
  const post = async (_path: string, body: unknown) => {
    const { revision } = body as { revision: string }
    revisions.push(revision)
    steps.push(`upload:${revision}`)
    if (revisions.length === 1) throw new Error("catalog response lost")
  }
  const sync = new CentralSync(agents, catalog, providers, post, async () => false)
  t.after(() => sync.close())
  sync.enable()
  await assert.rejects(sync.flush(), /catalog response lost/)
  await sync.flush()
  await sync.close()
  const restarted = new CentralSync(agents, catalog, providers, post, async () => false)
  t.after(() => restarted.close())
  restarted.enable(); await restarted.flush()
  assert.deepEqual(revisions, ["1", "2", "3"])
  assert.deepEqual(steps, revisions.flatMap(revision => [`allocate:${revision}`, `capture:${revision}`, `upload:${revision}`]))
})

test("inventory reservations order writes without waiting for a prior upload", async t => {
  function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }
  const reserved = gate(), post = gate(), started = gate(), write = gate()
  let applied = false
  const agents = { onEvent: () => () => {}, journal: { id: journalIds(), list: async () => [] } } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({ applied }), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const captures: [string, boolean][] = []
  const sync = new CentralSync(agents, catalog, providers, async (_path, body) => {
    const { revision, snapshot } = body as { revision: string; snapshot: { applied: boolean } }
    captures.push([revision, snapshot.applied])
    reserved.resolve()
    await post.promise
  }, async () => false)
  t.after(() => sync.close())
  sync.enable()
  const initial = sync.flush()
  await reserved.promise
  const receipt = sync.writeWorkspace(async () => {
    started.resolve()
    await write.promise
    applied = true
    return { id: "7" }
  })
  await started.promise
  post.resolve()
  await initial
  sync.changed()
  const next = sync.flush()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(captures, [["1", false]])
  write.resolve()
  assert.deepEqual(await receipt, { id: "7", inventoryRevision: "2" })
  await next
  assert.deepEqual(captures, [["1", false], ["3", true]])
})

test("history retries replay durable events while snapshot and audit may lead the contiguous ACK", async context => {
  let lastEventSeq = "251", acknowledged = 0, failNext = true
  const snapshot = () => ({ session: { id: "session", lastEventSeq } })
  const agents = {
    onEvent: () => () => {},
    journal: {
      id: journalIds(),
      list: async () => [snapshot().session], read: async () => snapshot(),
      commandsSince: async (_id: string, after: string) => ({ commands: after === "-1" ? [{ id: "1", operationId: "command", status: "completed" }] : [], revision: "1" }),
      historyCaptures: capture, historyPages,
      history: async (_id: string, after: string, limit: number) => Array.from({ length: Math.min(limit, Number(lastEventSeq) - Number(after)) }, (_, offset) => ({ sessionId: "session", seq: String(Number(after) + offset + 1) })),
    },
  } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({ workspaces: [] }), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({ providers: [{ id: "codex", name: "Codex", template: "codex" }] }), onChanged: () => () => {} } as unknown as AgentProviders
  const batches: number[][] = []
  const snapshots: boolean[] = [], receiptCounts: number[] = []
  const post = async (path: string, body: unknown) => {
    if (path.endsWith("catalog")) return {}
    const value = body as { snapshot?: ReturnType<typeof snapshot>; snapshotSeq?: string; events: { seq: string }[]; commands: unknown[] }
    assert.equal(value.snapshot?.session.lastEventSeq ?? value.snapshotSeq, lastEventSeq)
    snapshots.push(!!value.snapshot); receiptCounts.push(value.commands.length)
    batches.push(value.events.map(event => Number(event.seq)))
    for (const event of value.events) {
      const seq = Number(event.seq)
      if (seq > acknowledged) { assert.equal(seq, acknowledged + 1); acknowledged = seq }
    }
    // Simulate commit succeeding but its HTTP response being lost.
    if (failNext) { failNext = false; throw new Error("response lost") }
    return { lastEventSeq: String(acknowledged) }
  }
  const sync = new CentralSync(agents, catalog, providers, post, async () => false)
  context.after(() => sync.close())
  sync.enable()
  await assert.rejects(sync.flush(), /response lost/)
  assert.equal(acknowledged, 200)
  await sync.flush()
  assert.equal(acknowledged, 251)
  assert.deepEqual(batches.map(batch => [batch[0], batch.at(-1)]), [[1, 200], [1, 200], [201, 251]])
  assert.deepEqual(snapshots, [true, true, false])
  assert.deepEqual(receiptCounts, [1, 1, 0])
  lastEventSeq = "252"
  sync.changed("session")
  await sync.flush()
  assert.deepEqual(batches.at(-1), [252])
  assert.equal(receiptCounts.at(-1), 0, "Previously acknowledged receipts are not uploaded again")
  const count = batches.length
  sync.changed()
  await sync.flush()
  assert.equal(batches.length, count, "Catalog-only changes do not repeatedly upload unchanged history")
  await sync.close()
  const restarted = new CentralSync(agents, catalog, providers, post, async () => false)
  context.after(() => restarted.close())
  restarted.enable(); await restarted.flush()
  assert.equal(acknowledged, 252, "A fresh synchronization process accepts the backend's durable ACK")
})

test("shutdown flush reads final producer state even after live synchronization is disabled", async () => {
  let seq = 1
  let state = "running"
  let subscribed = true
  const snapshot = () => ({ session: { id: "session", lastEventSeq: String(seq) }, runs: [{ state }] })
  const agents = {
    onEvent: () => () => { subscribed = false },
    journal: {
      id: journalIds(),
      list: async () => [snapshot().session], read: async () => snapshot(),
      commandsSince: async () => ({ commands: [{ status: state }], revision: String(seq) }), historyCaptures: capture, historyPages,
      history: async (_id: string, after: string) => Array.from({ length: seq - Number(after) }, (_, index) => ({ seq: String(Number(after) + index + 1) })),
    },
  } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({}), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const sent: { snapshot: ReturnType<typeof snapshot>; commands: { status: string }[] }[] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path.endsWith("catalog")) return {}
    const value = body as typeof sent[number]
    sent.push(value)
    return { lastEventSeq: value.snapshot.session.lastEventSeq }
  }, async () => false)
  sync.enable(); await sync.flush()
  sync.disable()
  state = "cancelled"; seq = 2; sync.changed("session")
  await sync.close(true)
  assert.equal(subscribed, false)
  assert.deepEqual(sent.map(value => [value.snapshot.session.lastEventSeq, value.snapshot.runs[0]!.state, value.commands[0]!.status]), [
    ["1", "running", "running"], ["2", "cancelled", "cancelled"],
  ])
})

test("a failed Session does not block later summaries and retries from its acknowledged cursor", async context => {
  const records = [{ id: "1", lastEventSeq: "201" }, { id: "2", lastEventSeq: "1" }]
  const snapshots = new Map(records.map(session => [session.id, { session }]))
  const agents = {
    onEvent: () => () => {},
    journal: {
      id: journalIds(),
      list: async () => records, read: async (id: string) => snapshots.get(id),
      commandsSince: async () => ({ commands: [], revision: "0" }),
      historyCaptures: capture, historyPages,
      history: async (id: string, after: string, limit: number) => Array.from({
        length: Math.min(limit, Number(snapshots.get(id)!.session.lastEventSeq) - Number(after)),
      }, (_, offset) => ({ sessionId: id, seq: String(Number(after) + offset + 1) })),
    },
  } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({ sessionIds: records.map(session => session.id) }), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const attempts: { sessionId: string; firstSeq: string; snapshot: boolean }[] = []
  const acknowledged = new Map<string, string>()
  const failure = new Error("Session 1 upload failed")
  let failing = true
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path.endsWith("catalog")) return {}
    function accept(value: { sessionId: string; snapshot?: unknown; events: { seq: string }[] }) {
      attempts.push({ sessionId: value.sessionId, firstSeq: value.events[0]!.seq, snapshot: !!value.snapshot })
      if (value.sessionId === "1" && value.events[0]!.seq === "201" && failing) throw failure
      const lastEventSeq = value.events.at(-1)!.seq
      acknowledged.set(value.sessionId, lastEventSeq)
      return { sessionId: value.sessionId, lastEventSeq }
    }
    if (Array.isArray(body)) {
      assert.equal(path, "/api/daemon/history/batch")
      assert.equal(body.length, 2)
      return body.map(accept)
    }
    return accept(body as Parameters<typeof accept>[0])
  }, async () => false)
  context.after(() => sync.close())
  sync.enable()
  await assert.rejects(sync.flush(), error => error === failure)
  assert.equal(acknowledged.get("1"), "200")
  assert.equal(acknowledged.get("2"), "1", "A later Session publishes despite the earlier failure")
  await assert.rejects(sync.flush(), error => error === failure)
  failing = false
  await sync.flush()
  assert.equal(acknowledged.get("1"), "201")
  assert.deepEqual(attempts, [
    { sessionId: "1", firstSeq: "1", snapshot: true },
    { sessionId: "2", firstSeq: "1", snapshot: true },
    { sessionId: "1", firstSeq: "201", snapshot: false },
    { sessionId: "1", firstSeq: "201", snapshot: true },
    { sessionId: "1", firstSeq: "201", snapshot: true },
  ], "Retries preserve each Session's cursor without uploading an unchanged successful Session again")
})

test("receipt-only changes paginate independently and survive a lost response after the event ACK", async context => {
  let revision = "1", fail = true
  const snapshot = { session: { id: "session", lastEventSeq: "0" } }
  const cursors: string[] = []
  const agents = {
    onEvent: () => () => {},
    journal: {
      id: journalIds(),
      list: async () => [snapshot.session], read: async () => snapshot, history: async () => [],
      historyCaptures: capture, historyPages,
      commandsSince: async (_id: string, after: string) => {
        cursors.push(after)
        return { commands: Array.from({ length: revision === "1" ? 200 : 1 }, (_, id) => ({ id: String(id + 1), status: revision === "1" ? "accepted" : "completed" })), revision,
          ...(revision === "1" && { nextReceipt: { afterRevision: "0", afterId: "200", through: "1" } }) }
      },
      historyReceipts: async (_id: string, cursor: unknown) => {
        assert.deepEqual(cursor, { afterRevision: "0", afterId: "200", through: "1" })
        return { commands: Array.from({ length: 51 }, (_, id) => ({ id: String(id + 201), status: "accepted" })) }
      },
    },
  } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({}), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const batches: { snapshot?: unknown; snapshotSeq?: string; commands: { id: string; status: string }[] }[] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path.endsWith("catalog")) return {}
    const value = body as typeof batches[number]
    batches.push(value)
    if (!value.snapshot && fail) { fail = false; throw new Error("response lost") }
    return { lastEventSeq: "0" }
  }, async () => false)
  context.after(() => sync.close())
  sync.enable()
  await assert.rejects(sync.flush(), /response lost/)
  await sync.flush()
  assert.deepEqual(batches.map(batch => batch.commands.length), [200, 51, 200, 51])
  assert.deepEqual(cursors, ["-1", "-1"], "A completed event ACK does not discard pending receipt pages")
  assert.deepEqual(batches.map(batch => !!batch.snapshot), [true, false, true, false])
  revision = "2"
  sync.changed("session")
  await sync.flush()
  assert.equal(cursors.at(-1), "1")
  assert.equal(batches.at(-1)?.commands[0]?.status, "completed")
})

function scheduleSource() {
  let tasks: ScheduledTask[] = [{
    id: "task", title: "Review changes", prompt: "Review the latest commits", workspaceId: "1", enabled: true,
    target: { kind: "new", provider: "codex", context: "directory" }, trigger: { kind: "manual" },
    createdAt: "2026-10-31T00:00:00Z", updatedAt: "2026-10-31T00:00:00Z", runs: [],
  }]
  const listeners = new Set<() => void>()
  return {
    snapshot: () => structuredClone(tasks),
    onChanged: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    replace: (next: ScheduledTask[]) => { tasks = next; for (const listener of listeners) listener() },
    listeners,
  }
}

test("schedule snapshots replace the inventory on changes and reconnect, independently of chat streaming", async context => {
  const agents = { onEvent: () => () => {}, journal: { id: journalIds(), list: async () => [] } } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({}), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const schedules = scheduleSource()
  const publications: ScheduledTask[][] = []
  let catalogs = 0
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path.endsWith("catalog")) catalogs++
    if (path.endsWith("schedules")) publications.push((body as { tasks: ScheduledTask[] }).tasks)
  }, async () => false, schedules)
  context.after(() => sync.close())
  sync.enable(); await sync.flush()
  assert.equal(publications.length, 1)
  assert.equal(publications[0]![0]!.title, "Review changes")

  for (let i = 0; i < 10; i++) { sync.changed("chat"); await sync.flush() }
  assert.equal(publications.length, 1, "Chat chunks do not republish unchanged schedules")
  const task = schedules.snapshot()[0]!
  schedules.replace([{ ...task, title: "First edit" }])
  schedules.replace([{ ...task, title: "Latest edit" }])
  await sync.flush()
  assert.equal(publications.length, 2, "Multiple edits are coalesced into the latest committed snapshot")
  assert.equal(publications[1]![0]!.title, "Latest edit")
  assert.equal(catalogs, 1, "Schedule-only changes do not republish resource catalogs")

  schedules.replace([]); await sync.flush()
  assert.deepEqual(publications.at(-1), [], "An empty inventory removes deleted tasks centrally")
  sync.disable(); sync.enable(); await sync.flush()
  assert.equal(publications.length, 4, "Reconnect republishes the authoritative inventory")
  await sync.close()
  assert.equal(schedules.listeners.size, 0)
})

test("schedule publication retries the latest state and retains changes made during an upload", async context => {
  const tick = clock(context)
  const agents = { onEvent: () => () => {}, journal: { id: journalIds(), list: async () => [] } } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({}), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const schedules = scheduleSource()
  const publications: ScheduledTask[][] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (!path.endsWith("schedules")) return
    publications.push((body as { tasks: ScheduledTask[] }).tasks)
    if (publications.length === 1) {
      await Promise.resolve() // The POST is in flight when the next revision arrives.
      schedules.replace([{ ...schedules.snapshot()[0]!, title: "Changed during failed upload" }])
      throw new Error("response lost")
    }
    if (publications.length === 2) schedules.replace([])
    if (publications.length === 3) throw new Error("deletion response lost")
  }, async () => false, schedules)
  context.after(() => sync.close())
  sync.enable()
  await assert.rejects(sync.flush(), /response lost/)
  await tick(250)
  assert.equal(publications.length, 2, "A changed schedule can overtake the first retry")
  assert.equal(publications[1]![0]!.title, "Changed during failed upload")
  await assert.rejects(sync.flush(), /deletion response lost/)
  assert.deepEqual(publications[2], [], "An acknowledged older snapshot does not consume a concurrent deletion")
  schedules.replace(publications[0]!)
  await tick(250)
  assert.deepEqual(publications[3], publications[0], "An edit after failure preempts the scheduled retry")
})

test("a rejected batch retries individually and disconnect preserves unsent receipt-only changes", async t => {
  const ids = ["1", "2", "3"]
  const snapshot = (id: string) => ({ session: { id, lastEventSeq: "0" } })
  const agents = { onEvent: () => () => {}, journal: {
    id: journalIds(), list: async () => ids.map(id => snapshot(id).session),
    historyCaptures: async (cursors: Record<string, HistoryCursor>) => Object.keys(cursors).map(id =>
      ({ snapshot: snapshot(id), events: [], commands: [], revision: "0" })),
  } } as unknown as AgentSessions
  const catalog = { snapshot: async () => ({}), onChange: () => () => {} } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  const requests: string[][] = []
  const sync = new CentralSync(agents, catalog, providers, async (path, body) => {
    if (path.endsWith("catalog")) return {}
    if (Array.isArray(body)) {
      requests.push(body.map(page => page.sessionId))
      if (requests.length > 1) throw new Error("batch timed out")
      return ids.map(sessionId => ({ sessionId, lastEventSeq: "0" }))
    }
    const { sessionId } = body as { sessionId: string }
    requests.push([sessionId])
    if (sessionId === "1") sync.disable()
    return { lastEventSeq: "0" }
  }, async () => false)
  t.after(() => sync.close())
  sync.enable(); await sync.flush()
  for (const id of ids) sync.changed(id)
  await assert.rejects(sync.flush(), /batch timed out/)
  await sync.flush()
  assert.deepEqual(requests, [ids, ids, ["1"]])
  sync.enable(); await sync.flush()
  assert.deepEqual(requests, [ids, ids, ["1"], ["2"], ["3"]])
})
