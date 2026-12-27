import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "../agent/sessions.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import { CentralSync } from "./sync.ts"

interface Step {
  op: string
  catalog: number
  published: number
  session: number
  head: number
  held: string
  sent: number
  admission: number
  newHead: boolean
  historyFailed: boolean
  uploads: number
}

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

for (const { file, steps } of quintTraces<Step>("daemon_central_sync")) test(`Quint central sync ${file}`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate() }
  let catalog = 0, session = 1, revision = 0
  let published = -1, head = 0, uploads = 0
  let admission = 0, newHead = false
  let members: string[] = []
  const early: string[] = []
  let emit!: (event: { sessionId: string; kind: string; payload?: AgentSessionRecord }) => void
  let changed!: () => void
  const row = (id: string) => ({ id, lastEventSeq: id === "1" ? String(session) : "1", archiveState: "active" }) as AgentSessionRecord
  const ids = () => admission ? ["1", "2"] : ["1"]
  const agents = {
    onEvent: (callback: typeof emit) => { emit = callback; return () => {} },
    journal: {
      id: async () => String(++revision), identity: { originId: "origin" },
      list: async () => ids().map(row),
      historyCaptures: async () => [{
        snapshot: { session: row("1") }, events: Array.from({ length: session }, (_, i) => ({ sessionId: "1", seq: String(i + 1) })),
        revision: "0", commands: [],
      }],
    },
  } as unknown as AgentSessions
  const directory = {
    onChange: (callback: typeof changed) => { changed = callback; return () => {} },
    snapshot: async () => ({ sessionIds: ids(), workspaces: [{ id: "2", name: String(catalog) }] }),
  } as unknown as DaemonCatalog
  const providers = { metadata: () => ({}), onChanged: () => () => {} } as unknown as AgentProviders
  let history: ReturnType<typeof gate> | undefined
  let hold = "", sent = 0
  let posting: ReturnType<typeof gate> | undefined
  const sync = new CentralSync(agents, directory, providers, async (path, body, signal) => {
    if (path === "/api/daemon/history") {
      uploads++
      history = gate()
      await history.promise
      return { lastEventSeq: (body as { events: { seq: string }[] }).events.at(-1)!.seq }
    }
    const snapshot = path === "/api/daemon/catalog"
      ? (body as { snapshot: { sessionIds: string[]; workspaces: { name: string }[] } }).snapshot : undefined
    const updates = snapshot ? [] : body as { session: AgentSessionRecord }[]
    // Observe membership at dispatch, even if a later catalog would repair it.
    for (const { session } of updates) if (!members.includes(session.id)) early.push(session.id)
    const lane = snapshot ? "catalog" : "session"
    if (lane === hold) {
      sent = Number(snapshot ? snapshot.workspaces[0]!.name : updates[0]!.session.lastEventSeq)
      const pending = posting = gate()
      const cancel = () => {
        posting = undefined
        hold = ""
        sent = 0
        pending.reject(new Error("Metadata POST cancelled"))
      }
      signal?.addEventListener("abort", cancel, { once: true })
      try { await pending.promise }
      finally { signal?.removeEventListener("abort", cancel) }
    }
    if (snapshot) {
      published = Number(snapshot.workspaces[0]!.name)
      members = snapshot.sessionIds
    } else for (const { session } of updates) {
      if (session.id === "1") head = Number(session.lastEventSeq)
      if (session.id === "2") newHead = true
    }
    return snapshot ? {} : { accepted: updates.map(({ session }) => session.id) }
  }, async () => false, undefined, undefined, false, async requested =>
    (requested.length ? requested : ids()).map(id => ({ session: row(id), commandRevision: "0", turns: [], permissions: [], elicitations: [] })))
  t.after(async () => {
    sync.disable()
    posting?.resolve()
    history?.resolve()
    await sync.close()
  })
  sync.enable()
  await tick(40) // Admit the Session.
  await tick(40) // Publish the initial head.
  await tick(250)
  assert.equal(uploads, 1)

  for (const step of steps) {
    switch (step.op) {
      case "create":
        hold = "catalog"
        admission = ++catalog
        emit({ sessionId: "2", kind: "session", payload: row("2") })
        await tick(40)
        break
      case "catalog":
      case "session":
        hold = step.held
        if (step.op === "catalog") { catalog++; changed() }
        else { session++; emit({ sessionId: "1", kind: "turn" }) }
        await tick(40)
        break
      case "accept":
      case "reject":
        assert.ok(posting)
        hold = ""
        sent = 0
        if (step.op === "accept") posting.resolve()
        else posting.reject(new Error("Metadata POST failed"))
        posting = undefined
        await setImmediate()
        await tick(40)
        if (admission && !newHead) await tick(40) // A fresh inventory must precede the new head.
        break
      case "lose_history":
        assert.ok(history)
        history.reject(new Error("History POST failed"))
        history = undefined
        await setImmediate()
        break
      case "retry":
        await tick(5_000)
        await tick(250)
        if (admission && !newHead) await tick(40)
        break
      default: assert.fail("Unknown operation " + step.op)
    }
    assert.deepEqual(early, [], "Session head sent before its inventory was acknowledged")
    assert.deepEqual({ admission, newHead }, { admission: step.admission, newHead: step.newHead }, step.op)
    assert.deepEqual({ catalog, session, published, head, sent, uploads, historyFailed: !history }, {
      catalog: step.catalog, session: step.session, published: step.published, head: step.head,
      sent: step.sent, uploads: step.uploads, historyFailed: step.historyFailed,
    }, step.op)
  }
})
