import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomInt, randomUUID } from "node:crypto"
import { mkdtempDisposable, readFile, readdir, readlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isDeepStrictEqual, promisify } from "node:util"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as fc from "fast-check"
import { FilesService } from "../apps/daemon/src/files/service.ts"
import type { AgentEvent } from "../packages/protocol/src/agent.ts"
import { until } from "./fixtures/backend-peer.ts"
import { ChaosLink } from "./fixtures/chaos-link.ts"
import { seedTurn, startSyncCluster, type SyncCluster, type SyncMachine } from "./fixtures/sync-cluster.ts"

const seed = Number(process.env.CHAOS_SEED ?? randomInt(1, 0x7fffffff))
assert(Number.isSafeInteger(seed))
console.log("Replay with CHAOS_SEED=" + seed + " mise run sync:chaos")

async function bounded<T>(work: Promise<T>, label: string, ms = 5000) {
  const abort = new AbortController()
  try {
    return await Promise.race([work, delay(ms, undefined, { signal: abort.signal }).then(() => {
      throw new Error(label + " exceeded " + ms + " ms")
    })])
  } finally { abort.abort() }
}

async function interruptedFiles(directory: string) {
  const source = join(directory, "source")
  await writeFile(source, "partial")
  const service = new FilesService()
  try {
    await service.call("openRead", { path: source })
    const { transferId } = (await service.call("begin", { directory, name: "upload", kind: "file", conflict: "ask" })).value
    await service.call("write", { transferId, path: "", offset: 0 }, Buffer.from("partial"))
    assert((await readdir(directory)).some(name => name.startsWith(".deskfleet-transfer-")))
  } finally { await service.close() }
  assert.deepEqual(await readdir(directory), ["source"])
  if (process.platform === "linux") {
    for (const fd of await readdir("/proc/self/fd")) {
      const path = await readlink("/proc/self/fd/" + fd).catch(() => "")
      assert(!path.startsWith(directory + "/"), "leaked file descriptor " + fd)
    }
  }
}

type Client = SyncCluster["clients"][number]

// This subscriber advances only after reading the durable transcript. A live
// head may lead history. Rejecting that batch exercises RegistrationSync's
// own retry, including when no further hint arrives.
function watchJournal(client: Client, team: string, machines: SyncMachine[]) {
  const transcripts = new Map<string, AgentEvent[]>()
  const online = new Set<string>()
  const poll = async () => {
    const { machines: rows } = await client.api.syncWatermarks(team)
    client.reader.reconcile(team, rows)
    for (const row of rows) {
      if (row.online) online.add(row.machineId)
      else online.delete(row.machineId)
    }
  }
  const timer = setInterval(() => { void poll().catch(() => {}) }, 3000)
  for (const { id, sessionId } of machines) {
    client.reader.watch(team, id, async batch => {
      if (!batch.inventoryChanged && !batch.sessionIds.includes(sessionId)) return
      const { snapshot, lastEventSeq } = await client.api.session(team, id, sessionId, true)
      const events = batch.baseline ? [] : [...transcripts.get(id) ?? []]
      while (BigInt(events.length) < BigInt(lastEventSeq)) {
        const page = await client.api.events(team, id, sessionId, String(events.length), 200)
        if (!page.events.length) throw new Error("missing journal suffix")
        events.push(...page.events)
      }
      if (batch.valid()) transcripts.set(id, events)
      if (BigInt(lastEventSeq) < BigInt(snapshot.session.lastEventSeq)) throw new Error("journal behind live head")
    })
  }
  return { client, transcripts, online, dispose: () => clearInterval(timer) }
}

async function exercise(cluster: SyncCluster) {
  const { team, clients, nodes, control } = cluster
  const active = clients[0]!
  const a = await cluster.addMachine(), b = await cluster.addMachine()
  const machines = [a, b]
  const links = [...clients, ...machines].map(({ link }) => {
    assert(link instanceof ChaosLink)
    return link
  })
  const [interactive, frozen, primary, sibling] = links as [ChaosLink, ChaosLink, ChaosLink, ChaosLink]
  const readers = clients.map(client => watchJournal(client, team, machines))
  const rpc = () => active.api.rpc(team, a.id, "catalogList", {})
  const rename = (m: SyncMachine, title: string) => active.api.rpc(team, m.id, "_deskfleet/session/rename", {
    sessionId: m.sessionId, operationId: randomUUID(), title,
  })
  const local = (m: SyncMachine) => m.registration().agents.journal
  let revision = 0
  async function change(m: SyncMachine) { await rename(m, "Revision " + ++revision) }

  async function outstanding(): Promise<string | undefined> {
    for (const machine of machines) {
      const { id, key, sessionId } = machine
      if (!machine.registration().central.status().connected) return id + " registration"
      const journal = local(machine)
      const session = await journal.session(sessionId)
      const workspaces = (await machine.registration().catalog.snapshot()).workspaces
      const events = await journal.history(sessionId, "0", 1000)
      assert.equal(String(events.length), session.lastEventSeq)
      events.forEach((event, i) => assert.equal(event.seq, String(i + 1)))
      const remote = await control.session(team, id, sessionId)
      if (remote.lastEventSeq !== session.lastEventSeq) return id + " remote session " + remote.lastEventSeq + "/" + session.lastEventSeq
      assert.deepEqual(remote.snapshot.session, session)
      const summary = (await control.sessions(team, id, sessionId))[0]
      if (summary?.session.lastEventSeq !== session.lastEventSeq) return id + " remote summary"
      assert.deepEqual(summary.session, session)
      if (!isDeepStrictEqual((await control.catalog(team, id)).snapshot.workspaces, workspaces)) return id + " remote catalog"
      for (const { client, online, transcripts } of readers) {
        if (!client.state.connected || !online.has(id)
          || !isDeepStrictEqual(client.catalogs.get(id)?.workspaces, workspaces)
          || !isDeepStrictEqual(client.summaries.get(key), summary)) return id + " client metadata " + clients.indexOf(client)
        const received = transcripts.get(id)
        if (received?.length !== events.length) return id + " journal " + received?.length + "/" + events.length
        assert.deepEqual(received, events)
      }
    }
    if (links.some(link => link.pending)) return "in-flight HTTP"
  }
  async function quiesce(label: string, start = performance.now()) {
    // Read-only oracle. Never wake the socket or call refresh/reconcile here.
    const remaining = 5000 - (performance.now() - start)
    assert(remaining > 0, label + " missed the convergence deadline")
    let waiting: string | undefined
    const probe = async () => { waiting = await outstanding(); return !waiting }
    try { await bounded(until(probe, Boolean, label, remaining), label, remaining) }
    catch (error) { console.error("Waiting for", waiting); throw error }
    console.log(label, "converged in", Math.round(performance.now() - start), "ms")
  }

  async function rollover(signal: "SIGKILL" | "SIGTERM") {
    // Hold an actual daemon reply on the old route. The surviving API owns
    // the pending request and must retire it when the daemon re-registers.
    primary.discarded = 0
    const count = primary.requests
    primary.holdReplies = true
    const pending = rpc().then(() => "unexpected response", () => "retired")
    await until(() => primary.requests, n => n > count, "in-flight RPC")
    await until(() => primary.discarded, n => n > 0, "discarded reply")
    for (const link of [primary, sibling, frozen]) link.target = nodes[1]!.backend
    const ready = primary.reconnects
    const stopped = nodes[0]!.stopServer(signal)
    await until(() => a.registration().central.status().connected, connected => !connected, "old route close", 5000)
    const start = performance.now()
    primary.holdReplies = false
    await bounded((async () => {
      await bounded(until(() => primary.reconnects, n => n > ready, "daemon failover", 1000), "daemon failover", 1000)
      console.log(signal, "authenticated in", Math.round(performance.now() - start), "ms")
      assert.equal(await pending, "retired")
      await rpc()
      await change(a)
      await quiesce(signal, start)
    })(), signal)
    await bounded(stopped, "node shutdown")
    await nodes[0]!.restartServer()
    for (const link of [primary, sibling, frozen]) {
      link.target = nodes[0]!.backend
      link.drop()
    }
    await quiesce("return to first node")
  }

  async function halfOpen(probe: boolean) {
    const attempts = interactive.reconnects
    interactive.blackhole()
    const start = performance.now()
    if (probe) active.api.wake()
    await changeViaControl()
    // First client bytes into the blackhole: wake ping or the next heartbeat ping.
    await until(() => interactive.discarded, n => n > 0, "half-open detection")
    const detected = performance.now()
    console.log(probe ? "wake probe" : "idle heartbeat", "detected after", Math.round(detected - start), "ms")
    // A missed probe expires at 10s. Without wake the 20s heartbeat arms that
    // same 10s probe, so fault-to-ready stays within one heartbeat plus probe.
    const detection = probe ? 10_000 : 30_000
    const label = probe ? "wake probe" : "idle heartbeat"
    await until(() => interactive.reconnects, n => n > attempts, label + " ready", detection + 5000)
    const ready = performance.now()
    console.log(label, "ready after", Math.round(ready - start), "ms")
    await quiesce(label + " convergence", Math.min(ready, start + detection))
  }

  type Fault = "rename" | "focus" | "presence" | "archive" | "restore" | "files"
  interface Model { archived: boolean }
  function command(op: Fault, rtt: number): fc.AsyncCommand<Model, SyncMachine> {
    return {
      check: model => op === "restore" ? model.archived : op !== "archive" || !model.archived,
      toString: () => op + "(" + rtt + ")",
      async run(model, machine) {
        console.log(op, rtt)
        interactive.rtt = rtt
        try {
          if (op === "focus" || op === "presence") {
            active.api.wake()
            const admitted = rpc()
            if (op === "presence") sibling.drop()
            await bounded(admitted, "admission to continuously online machine")
          } else if (op === "rename") await change(machine)
          else if (op === "files") await interruptedFiles(machine.directoryPath)
          else {
            await active.api.rpc(team, machine.id, op === "archive" ? "_deskfleet/session/archive" : "_deskfleet/session/restore",
              { sessionId: machine.sessionId, operationId: randomUUID() })
            model.archived = op === "archive"
          }
        } finally { interactive.rtt = 0 }
      },
    }
  }
  try {
    await quiesce("baseline")
    await using reports = await mkdtempDisposable(join(tmpdir(), "deskfleet-chaos-"))
    const report = join(reports.path, "fleet.json")
    await promisify(execFile)(process.execPath, [
      "node_modules/vitest/vitest.mjs", "run", "--project", "renderer", "fleet.chaos.test.ts",
      "--reporter=json", "--silent", "--outputFile=" + report,
    ], {
      cwd: "apps/desktop", timeout: 60_000,
      env: { ...process.env, DESKFLEET_CHAOS_FLEET: JSON.stringify({
        serverUrl: nodes[1]!.backend, token: cluster.token, team, machineIds: machines.map(m => m.id),
      }) },
    })
    assert.equal(JSON.parse(await readFile(report, "utf8")).numPassedTests, 1, "catalog eligibility test did not run")
    console.log("Catalog writes recovered on both machines")
    const { through } = await seedTurn(a, "Unread result")
    const unread = await active.api.rpc(team, a.id, "_deskfleet/session/unread",
      { sessionId: a.sessionId, operationId: randomUUID() })
    assert.equal(unread.session.markedUnreadSeq, through)
    await quiesce("unread")
    const roster = interactive.holdNext("/machines")
    active.api.wake()
    const admitted = rpc()
    let detach!: () => void
    const offline = new Promise<void>(resolve => {
      detach = active.api.onEvent(event => {
        if (event.type === "presence" && event.machineId === b.id && !event.online) resolve()
      })
    })
    try {
      await bounded(roster.received, "wake roster")
      sibling.drop()
      await bounded(offline, "concurrent sibling disconnect", 2500)
    } finally { detach(); roster.release() }
    await bounded(admitted, "healthy admission during presence churn")
    await quiesce("presence")
    const get = interactive.holdNext("/sessions")
    const older = active.api.sessions(team, a.id, a.sessionId)
    await bounded(get.received, "older GET")
    await change(a)
    get.release()
    assert.notEqual((await older)[0]!.session.title, "Revision " + revision)
    const held = primary.holdNext("/session-heads")
    await change(a)
    await bounded(held.received, "held publication")
    const cut = primary.exchanges.length
    await change(a)
    await until(() => primary.exchanges.slice(cut), rows => rows.some(row => row.path.endsWith("/session-heads") && row.ok), "lane replacement", 2000)
    held.release()
    await quiesce("reordering")

    const arbitrary = fc.tuple(fc.constantFrom<Fault>("focus", "rename", "presence", "archive", "restore", "files"),
      fc.integer({ min: 5, max: 300 })).map(([op, rtt]) => command(op, rtt))
    const generated = await fc.sample(fc.commands([arbitrary], { maxCommands: 15 }), { seed, numRuns: 4 })
    await fc.asyncModelRun(() => ({ model: { archived: false }, real: a }), [
      command("presence", 300), command("archive", 5), command("restore", 100), command("files", 10),
      ...generated.flatMap(commands => [...commands]),
    ])
    await quiesce("seeded commands")

    await rollover("SIGKILL")
    await rollover("SIGTERM")
    await halfOpen(true)
    await halfOpen(false)
    frozen.freeze(true)
    const start = performance.now()
    while (performance.now() - start < 35_000) {
      await bounded(Promise.all([rpc(), changeViaControl()]), "slow consumer blocked healthy RPC")
      await delay(100)
    }
    frozen.freeze(false)
    await quiesce("35s slow consumer")
  } finally {
    frozen.freeze(false)
    for (const link of links) link.holdReplies = false
    for (const reader of readers) reader.dispose()
  }

  async function changeViaControl() {
    await control.rpc(team, b.id, "_deskfleet/session/rename", {
      sessionId: b.sessionId, operationId: randomUUID(), title: "Sibling " + ++revision,
    })
  }
}

const proxies: ChaosLink[] = []
try {
  const cluster = await startSyncCluster(async target => {
    const link = await ChaosLink.open(target)
    proxies.push(link)
    return link
  })
  try { await exercise(cluster) } finally { await cluster.close() }
} finally { await Promise.all(proxies.map(link => link.close())) }
