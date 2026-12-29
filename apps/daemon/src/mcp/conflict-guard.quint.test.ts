import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { createMcpSession, sendMcpSession } from "./dispatch.ts"
import { AgentSessionNotFoundError } from "../agent/store.ts"
import { activeResourceLocks, beginResourceLockClaim, releaseResourceLocks, sessionResourceLocks } from "./resource-locks.ts"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"

type Context = "directory" | "worktree"
type Dispatch = () => Promise<unknown>
const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }
const source = { sessionId: "origin" }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

// Pause real MCP dispatch at the first side effect. The test journal publishes
// the Session and busy state only when their corresponding commands succeed.
function fixture(beforeList?: () => Promise<void>) {
  const snapshots = new Map<string, AgentSnapshot>()
  const receipts = new Map<string, { sessionId: string }>()
  const effects: string[] = []
  const gates = new Map<string, { entered: ReturnType<typeof deferred<void>>; result: ReturnType<typeof deferred<boolean>> }>()
  function add(id: string, context: Context = "directory") {
    const snapshot = makeTestSnapshot(makeTestSessionRecord(id, { workspaceId: "ws", context }))
    snapshots.set(id, snapshot)
    return snapshot
  }

  const { agents } = makeTestOperations({ agents: {
    journal: {
      list: async () => {
        await beforeList?.()
        return [...snapshots.values()].map(s => s.session)
      },
      read: async (id: string) => snapshots.get(id)!,
      session: async (id: string) => {
        const snapshot = snapshots.get(id)
        if (!snapshot) throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
        return snapshot.session
      },
      command: async (op: string) => receipts.get(op),
      commit: async () => [],
      serial: async (_id: string, action: () => Promise<unknown>) => action(),
      event: (sessionId: string, kind: string, payload: unknown) => ({ sessionId, kind, payload }),
    },
    handle: async (method: string, params: Record<string, unknown>) => {
      const id = String(params.sessionId ?? params.title)
      if (method === "_deskfleet/session/subscribe") return snapshots.get(id)
      const op = String(params.operationId)
      const prior = receipts.get(op)
      const create = method === "_deskfleet/session/create"
      if (prior) return create ? snapshots.get(prior.sessionId) : prior
      const key = `${method}:${id}`
      effects.push(key)
      const gate = gates.get(key)
      if (gate) {
        gates.delete(key)
        gate.entered.resolve()
        if (!await gate.result.promise) throw new Error("injected failure")
      }
      receipts.set(op, { sessionId: id })
      if (create) return add(id, params.context as Context)
      assert.equal(method, "_deskfleet/input/submit")
      snapshots.get(id)!.turns = [{
        id: "turn", sessionId: id, initialInputId: "input", dispatchCommandId: op,
        runGeneration: 1, state: "running", startedAt: "2026-01-01T00:00:00Z",
      }]
      return receipts.get(op)
    },
  } })

  function create(title: string, context: Context, options: Record<string, unknown> = {}): Dispatch {
    const params = { title, workspaceId: "ws", context, requestId: randomUUID(), provider: "codex", prompt: "go", ...options }
    return () => createMcpSession(agents, params, actor, source)
  }

  function send(sessionId: string, options: Record<string, unknown> = {}): Dispatch {
    const params = { sessionId, requestId: randomUUID(), prompt: "go", ...options }
    return () => sendMcpSession(agents, params, actor, source)
  }

  async function pause(id: string, dispatch: Dispatch, method: "session/create" | "input/submit") {
    const gate = { entered: deferred<void>(), result: deferred<boolean>() }
    gates.set(`_deskfleet/${method}:${id}`, gate)
    const result = dispatch()
    await Promise.race([gate.entered.promise, result.then(() => assert.fail("Expected in-flight dispatch"))])
    return async (commit: boolean) => {
      gate.result.resolve(commit)
      if (commit) await result
      else await assert.rejects(result, /injected failure/)
    }
  }

  return { agents, add, create, send, pause, effects, snapshots }
}

test("an older idle poll or stop cannot erase an in-flight or newer resource claim", async () => {
  const idle = deferred<object>()
  const { agents } = makeTestOperations({ agents: { journal: { telemetry: () => idle.promise } } })
  beginResourceLockClaim(agents, "a", ["old"]).commit()
  const poll = activeResourceLocks(agents)
  const current = beginResourceLockClaim(agents, "a", ["desktop"])
  releaseResourceLocks(agents, "a")
  assert.deepEqual(sessionResourceLocks(agents, "a"), ["desktop"])
  current.commit()
  idle.resolve({})
  assert.deepEqual(await poll, [{ lock: "desktop", sessionId: "a" }])
  assert.deepEqual(await activeResourceLocks(agents), [])
})

test("a create publishes directory and lock claims before enrichment awaits", async () => {
  const lookup = deferred<void>()
  const resume = deferred<void>()
  const { agents, create, effects } = fixture()
  const original = agents.journal.command.bind(agents.journal)
  let commands = 0
  let gated = false
  agents.journal.command = async (op: string) => {
    commands++
    // 1=assignmentStopped, 2=submit-receipt replay check, 3=createId enrich after
    // the reservation is published. Gate only that enrich lookup.
    if (commands < 3 || gated) return original(op)
    gated = true
    lookup.resolve()
    await resume.promise
    return original(op)
  }
  const first = create("a", "directory", { resourceLocks: ["desktop"] })()
  await lookup.promise
  await assert.rejects(create("b", "directory", { resourceLocks: ["usb"] })(), /Directory Workspace/)
  await assert.rejects(create("c", "worktree", { resourceLocks: ["desktop"] })(), /Resource lock conflict/)
  assert.deepEqual(effects, [])
  resume.resolve()
  await first
  assert.deepEqual(sessionResourceLocks(agents, "a"), ["desktop"])
})

test("concurrent creates reserve before provisioning and serialize only duplicate requests", async () => {
  const { agents, create, send, pause, effects, add } = fixture()
  const first = create("a", "directory", { resourceLocks: [" Desktop ", "port"] })
  const settle = await pause("a", first, "session/create")
  const duplicate = first()
  add("b")
  await assert.rejects(send("b", { provider: "codex" }), /Directory Workspace/)
  await assert.rejects(create("c", "worktree", { resourceLocks: ["usb", "desktop"] }), /Resource lock conflict/)
  assert.deepEqual(effects, ["_deskfleet/session/create:a"])
  await create("d", "worktree", { resourceLocks: ["usb"] })()
  await fixture().create("a", "directory", { resourceLocks: ["desktop"] })()
  await settle(true)
  await duplicate
  assert.deepEqual(sessionResourceLocks(agents, "a"), ["desktop", "port"])
  assert.equal(effects.length, 4)
})

test("simultaneous sends cannot both pass an idle scan and claim the same resource", async () => {
  const { add, send, effects } = fixture()
  add("a", "worktree")
  add("b", "worktree")
  const results = await Promise.allSettled(["a", "b"].map(id => send(id, { resourceLocks: ["desktop"] })()))
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1)
  const failure = results.find(result => result.status === "rejected")
  assert.match(failure?.reason.message, /Resource lock conflict/)
  assert.equal(effects.length, 1)
})

test("a create reserves both dimensions before the busy scan and each override is independent", async () => {
  const scanning = deferred<void>()
  const resume = deferred<void>()
  const { add, create, send, effects } = fixture(() => {
    scanning.resolve()
    return resume.promise
  })
  add("b")
  const locks = { resourceLocks: ["desktop"] }
  const first = create("a", "directory", locks)()
  await scanning.promise
  await assert.rejects(send("b", { ...locks, forceResourceLock: true }), /Directory Workspace/)
  await assert.rejects(send("b", { ...locks, allowConcurrentDirectory: true }), /Resource lock conflict/)
  assert.deepEqual(effects, [])
  resume.resolve()
  await first
  await send("b", { ...locks, forceResourceLock: true, allowConcurrentDirectory: true })()
  assert.equal(effects.length, 3)
})

test("retry after a partial create still checks conflicts and duplicate receipts do not reclaim locks", async () => {
  const { add, agents, create, send, pause, snapshots } = fixture()
  const request = create("a", "directory", { resourceLocks: ["desktop"] })
  // Fail input/submit after session/create committed.
  const fail = await pause("a", request, "input/submit")
  await fail(false)
  assert.ok(snapshots.has("a"))
  add("b")
  await send("b", { resourceLocks: ["desktop"] })()
  await assert.rejects(request, /Directory Workspace/)
  snapshots.get("b")!.turns = []
  await request()
  snapshots.get("a")!.turns = []
  await send("b", { resourceLocks: ["desktop"] })()
  await request()
  assert.deepEqual(sessionResourceLocks(agents, "a"), [])
})

test("a durable submit receipt replays without reacquiring locks held by a peer", async () => {
  const { agents, create, send, pause, snapshots } = fixture()
  const request = create("a", "worktree", { resourceLocks: ["desktop"] })
  await request()
  snapshots.get("a")!.turns = []
  await activeResourceLocks(agents)
  assert.deepEqual(sessionResourceLocks(agents, "a"), [])
  const peer = await pause("b", create("b", "worktree", { resourceLocks: ["desktop"] }), "session/create")
  // Replay must not publish a reservation or fail against `b`'s pending claim.
  await request()
  await peer(false)
  assert.deepEqual(sessionResourceLocks(agents, "a"), [])
  await send("a", { resourceLocks: ["desktop"] })()
  assert.deepEqual(sessionResourceLocks(agents, "a"), ["desktop"])
})

test("duplicate submitIds serialize across the receipt lookup so only one admission is live", async () => {
  const lookup = deferred<void>()
  const resume = deferred<void>()
  const { agents, create, effects } = fixture()
  const original = agents.journal.command.bind(agents.journal)
  let commands = 0
  let gated = false
  agents.journal.command = async (op: string) => {
    commands++
    // 1=assignmentStopped, 2=submit-receipt probe inside the reserved slot.
    if (commands < 2 || gated) return original(op)
    gated = true
    lookup.resolve()
    await resume.promise
    return original(op)
  }
  const request = create("a", "worktree", { resourceLocks: ["desktop"] })
  const first = request()
  await lookup.promise
  // Same submitId must wait on the live admission instead of publishing a second claim.
  const second = request()
  assert.deepEqual(effects, [])
  resume.resolve()
  await first
  await second
  assert.deepEqual(sessionResourceLocks(agents, "a"), ["desktop"])
  assert.equal(effects.filter(effect => effect === "_deskfleet/session/create:a").length, 1)
})

interface Slot {
  phase: "absent" | "admitted" | "creating" | "idle" | "sending" | "busy"
  ctx: Context
  lock: boolean
  allowDir: boolean
  forceLock: boolean
}
interface Step {
  op: string
  who: "a" | "b"
  request: Slot
  a: Slot
  b: Slot
}

for (const { file, steps } of quintTraces<Step>("daemon_mcp_conflict_guard")) {
  test(`Quint MCP conflict guard ${file}`, async () => {
    const { agents, create, send, effects, pause, snapshots } = fixture()
    const pending = new Map<string, (commit: boolean) => Promise<void>>()
    const last = new Map<string, Dispatch>()
    for (const step of steps) {
      const { who, op, request } = step
      const count = effects.length
      switch (op) {
        case "promptless":
          await create(who, "directory", { prompt: undefined })()
          break
        case "admit":
          // Model-only: records intent without publishing. Fixed dispatch
          // publishes in the same turn as begin, so this is a no-op here.
          break
        case "begin":
        case "blocked": {
          const options = {
            resourceLocks: request.lock ? ["desktop"] : [],
            allowConcurrentDirectory: request.allowDir,
            forceResourceLock: request.forceLock,
          }
          const dispatch = request.phase === "creating" ? create(who, request.ctx, options) : send(who, options)
          if (op === "blocked") {
            await assert.rejects(dispatch, /Directory Workspace|Resource lock conflict/)
            assert.equal(effects.length, count)
          } else {
            const settle = await pause(who, dispatch, request.phase === "creating" ? "session/create" : "input/submit")
            pending.set(who, async ok => {
              await settle(ok)
              if (ok) last.set(who, dispatch)
            })
          }
          break
        }
        case "commit":
        case "rollback":
          await pending.get(who)!(op === "commit")
          pending.delete(who)
          break
        case "stop":
        case "complete":
          snapshots.get(who)!.turns = []
          if (op === "stop") releaseResourceLocks(agents, who)
          break
        case "retry":
          await last.get(who)!()
          assert.equal(effects.length, count)
          break
        default:
          assert.fail(`Unknown operation ${op}`)
      }
      const locks = await activeResourceLocks(agents)
      for (const id of ["a", "b"] as const) {
        const slot = step[id]
        const snapshot = snapshots.get(id)
        // Admitted is unpublished intent: no Session yet, and no lock ownership.
        const provisioned = slot.phase !== "absent" && slot.phase !== "creating" && slot.phase !== "admitted"
        assert.equal(!!snapshot, provisioned)
        assert.equal(!!snapshot?.turns.length, slot.phase === "busy")
        // A create has no Session ID for telemetry until provisioning finishes.
        assert.equal(
          locks.some(l => l.sessionId === id),
          slot.lock && (slot.phase === "sending" || slot.phase === "busy"),
        )
      }
    }
    for (const settle of pending.values()) await settle(false)
  })
}

interface LockStep { op: string; pending: number; committed: boolean }

for (const { file, steps } of quintTraces<LockStep>("daemon_mcp_lock_lifetime")) {
  test(`Quint MCP lock lifetime ${file}`, async () => {
    let busy = false
    let gate = deferred<void>()
    const { agents } = makeTestOperations({ agents: { journal: {
      telemetry: async () => {
        const observed = busy
        await gate.promise
        return { a: { busy: observed } }
      },
    } } })
    const claim = () => beginResourceLockClaim(agents, "a", ["desktop"])
    const pending: ReturnType<typeof claim>[] = []
    claim().commit()
    let read: ReturnType<typeof activeResourceLocks> | undefined
    for (const step of steps) {
      const expected = step.pending > 0 || step.committed ? ["desktop"] : []
      switch (step.op) {
        case "begin": pending.push(claim()); break
        case "commit": pending.shift()!.commit(); busy = true; break
        case "rollback": pending.shift()!.rollback(); break
        case "idle": busy = false; break
        case "stop": releaseResourceLocks(agents, "a"); busy = false; break
        case "poll":
          gate = deferred<void>()
          read = activeResourceLocks(agents)
          break
        case "respond":
          gate.resolve()
          assert.deepEqual((await read!).map(entry => entry.lock), expected)
          read = undefined
          break
        default: assert.fail(step.op)
      }
      assert.equal(pending.length, step.pending)
      assert.deepEqual(sessionResourceLocks(agents, "a"), expected)
    }
    gate.resolve()
    await read
  })
}
