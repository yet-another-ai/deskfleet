import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolContext } from "eve/tools"
import { advance, delegate, delegateWithReview, operationId, readWork, type Invoke } from "../agent/lib/coordinator.ts"
import { resolveTarget } from "../agent/lib/targets.ts"
import schedule from "../agent/tools/schedule_work.ts"

const target = { machineId: "host", workspaceId: "repo", provider: "codex" }
const assignment = { ...target, prompt: "Run tests" }
const caller = (principalId = "person") => ({
  id: "conversation",
  turn: { id: "turn", sequence: 1 },
  auth: { initiator: null, current: { authenticator: "deskfleet", principalType: "user", principalId,
    attributes: { loginId: "login", teamId: "team", sessionId: "conversation", userRequestHash: "hash", userRequestKey: "delivery" } } },
})

test("delivery IDs survive replay but separate principal, action and human request", () => {
  const session = caller()
  const id = operationId(session, "t1", "delegate")
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(operationId(session, "another-turn", "delegate"), id)
  assert.notEqual(operationId(caller("another"), "t1", "delegate"), id)
  assert.notEqual(operationId(session, "t1", "schedule"), id)
  session.auth.current.attributes.userRequestKey = "next"
  assert.notEqual(operationId(session, "t1", "delegate"), id)
})

test("resolve targets checks host consent, load and provider and excludes unrelated data", async () => {
  const host = (id: string, busyScore: number, allowSessions = true) => ({
    machine: { id, name: id }, scheduling: { busyScore, activeLocks: ["port:3000"] }, access: { allowSessions },
  })
  const result = await resolveTarget(async (name, args) => {
    if (name === "deskfleet_remote_machines") return {
      machines: [host("busy", 9), host("denied", 0, false), host("host", 1)],
      unavailableMachines: [{ id: "offline", name: "laptop", reason: "offline" }],
    }
    assert.notEqual(args.machineId, "denied")
    if (args.machineId === "busy") throw new Error("offline")
    if (name === "deskfleet_remote_machine") return {
      catalog: { workspaces: [{ id: "repo", name: "Orchard", directories: ["private"] }, { name: "private" }] },
      providers: { providers: [{ id: "codex", name: "Codex", command: "private" }, { id: "private" }] },
      sessions: ["private"],
    }
    assert.deepEqual(args, { machineId: "host", provider: "codex" })
    if (name === "deskfleet_remote_provider_probe") return { auth: "authenticated", status: "found" }
    if (name === "deskfleet_remote_agent_usage") return [{ label: "day", remaining: 0.42, details: "private" }]
    throw new Error(name)
  }, { workspace: "orch", provider: "Codex" })
  assert.deepEqual(result.candidates.map(host => host.machineId), ["host", "busy"])
  assert.partialDeepStrictEqual(result.candidates[1], { unavailable: true })
  assert.partialDeepStrictEqual(result.candidates[0], { providers: [{ quota: [{ remaining: 0.42 }] }] })
  assert.equal(result.unavailable[0]?.reason, "offline")
  assert.equal(result.unavailable[1]?.reason, "session_access_denied")
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test("delegate isolates Git work and reuses an existing worker without exposing its transcript", async () => {
  const create = await delegate(async (name, args) => {
    assert.equal(name, "deskfleet_remote_session_create")
    assert.deepEqual(args, { ...assignment, context: "worktree", requestId: "create" })
    return { session: { id: "s1" }, messages: ["private"], delegationReceipt: { sessionId: "s1", inputId: "i1" } }
  }, assignment, "create")
  assert.deepEqual(create, { machineId: "host", sessionId: "s1", inputId: "i1", status: "submitted", requestId: "create" })
  const continuation = { machineId: "host", sessionId: "s1", prompt: "Check the test report" }
  const sent = await delegate(async (name, args) => {
    assert.equal(name, "deskfleet_remote_session_send")
    assert.deepEqual(args, { ...continuation, requestId: "send" })
    return { inputId: "i2" }
  }, continuation, "send")
  assert.equal(sent.sessionId, "s1")
  await assert.rejects(delegate(async () => ({}), assignment, "create"), /worker ID/)
  await assert.rejects(delegate(async () => ({ sessionId: "s2" }), continuation, "send"), /mismatched/)
  const never = async () => assert.fail("invalid assignment reached the host")
  await assert.rejects(delegate(never, { ...assignment, context: "directory", baseBranch: "main" }, "x"), /worktree/)
  await assert.rejects(delegate(never, { ...continuation, provider: "other" }, "x"), /Continue/)
})

test("independent review depends on the exact implementation and never starts ahead of it", async () => {
  const plan = { ...assignment, reviewProvider: "reviewer", criteria: "All checks pass", sharedConstraints: ["Only tests"] }
  const commands: unknown[] = []
  const invoke: Invoke = async (_, args) => {
    if (args.action === "create") {
      assert.equal(args.objectiveId, "goal")
      assert.equal("userRequest" in args, false)
      const spec = { ...target, required: true, context: "worktree" }
      assert.partialDeepStrictEqual(args, {
        criteria: plan.criteria, sharedConstraints: plan.sharedConstraints, assignments: [
          { ...spec, key: "implement", scope: assignment.prompt, role: "implement", dependsOn: [] },
          { ...spec, key: "review", role: "verify", provider: "reviewer", dependsOn: ["implement"] },
        ],
      })
      return { status: "working", commands: [{ assignment: "implement", arguments: { requestId: "one" } }] }
    }
    commands.push(args)
    return { status: "dispatched", machineId: "host", sessionId: "worker" }
  }
  await delegateWithReview(invoke, "goal", plan)
  assert.deepEqual(commands, [{ action: "dispatch", objectiveId: "goal", requestId: "one" }])
})

test("advance reuses stored commands, preserves partial failures and never accepts for the owner", async () => {
  const calls: unknown[] = []
  const invoke: Invoke = async (name, args) => {
    assert.equal(name, "deskfleet_team_objective")
    if (args.action === "advance") return {
      status: "working", revision: 3, commands: ["a", "b"].map(requestId => ({
        assignment: requestId, arguments: { requestId, prompt: "private", machineId: "private" },
      })),
    }
    calls.push(args)
    if (args.requestId === "b") throw new Error("timeout")
    return { status: "reported", machineId: "host", sessionId: "worker" }
  }
  const result = await advance(invoke, "o")
  assert.deepEqual(calls, ["a", "b"].map(requestId => ({ action: "dispatch", objectiveId: "o", requestId })))
  assert.partialDeepStrictEqual(result.receipts, [{ status: "reported" }, { status: "unconfirmed" }])
  assert.doesNotMatch(JSON.stringify(result), /private/)
  const plan = { status: "awaiting_owner", revision: 3, commands: [] }
  assert.deepEqual(await advance(async (_, args) => {
    assert.equal(args.action, "advance")
    return plan
  }, "o"), plan)
})

test("schedule and work use the active sender, reject worker writes and preserve replay identity", async t => {
  const previous = process.env.DESKFLEET_SUPER_AGENT_SECRET
  process.env.DESKFLEET_SUPER_AGENT_SECRET = "test"
  t.after(() => {
    if (previous === undefined) delete process.env.DESKFLEET_SUPER_AGENT_SECRET
    else process.env.DESKFLEET_SUPER_AGENT_SECRET = previous
  })
  const person = caller()
  const session: ToolContext["session"] = person
  const ctx = { session, callId: "call", abortSignal: new AbortController().signal } as ToolContext
  const input = { ...assignment, time: "09:00", timeZone: "Asia/Shanghai", title: "Daily", baseBranch: "main", notifyOn: "exceptions_only" }
  const ids: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const principal = new Headers(init.headers).get("eve-forwarded-principal")!
    assert.deepEqual(JSON.parse(Buffer.from(principal, "base64url").toString()), { current: person.auth.current })
    const { method, params } = JSON.parse(String(init.body))
    if (method === "deskfleet/work") return Response.json({ result: { work: [{ status: "needs_you" }] } })
    assert.equal(params.name, "deskfleet_remote_schedule_create")
    const { operationId, schedule } = params.arguments
    ids.push(operationId)
    assert.deepEqual(schedule.target, { kind: "new", provider: "codex", context: "worktree", baseBranch: "main" })
    assert.deepEqual(schedule.trigger, { kind: "daily", time: input.time, timeZone: input.timeZone })
    assert.equal(schedule.notifyOn, "exceptions_only")
    const text = JSON.stringify({ ...schedule, id: "daily", enabled: ids.length === 1, reportsToChat: true })
    return Response.json({ result: { content: [{ type: "text", text }] } })
  })
  assert.deepEqual(await readWork(ctx), [{ status: "needs_you" }])
  const result = await schedule.execute(input, ctx)
  assert.partialDeepStrictEqual(result, { scheduleId: "daily", reportsToChat: true, notifyOn: "exceptions_only", target: { baseBranch: "main" } })
  assert.partialDeepStrictEqual(await schedule.execute(input, ctx), { enabled: false })
  person.auth.current.attributes.userRequestHash = ""
  await assert.rejects(async () => schedule.execute(input, ctx), /confirm/)
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1])
})
