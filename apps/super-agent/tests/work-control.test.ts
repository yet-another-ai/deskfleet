import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { ToolContext } from "eve/tools"
import { operationId } from "../agent/lib/coordinator.ts"
import follow from "../agent/tools/continue_work.ts"
import delegate from "../agent/tools/delegate.ts"
import recover from "../agent/tools/recover_work.ts"
import stop from "../agent/tools/stop_work.ts"

const requestId = "606475f2-6362-4bb9-8687-9c75b305932f"
const objective = { objectiveId: "762748b4-a354-40fa-8eee-2ce728f324e5", revision: 3 }
const branch = { ...objective, assignmentKey: "review" }
const prompt = "Keep the original scope. Add the regression test."
const target = { machineId: "studio", sessionId: "42", inputId: "88" }

function fixture(t: TestContext) {
  const previous = process.env.DESKFLEET_SUPER_AGENT_SECRET
  process.env.DESKFLEET_SUPER_AGENT_SECRET = "fixture"
  t.after(() => {
    if (previous === undefined) delete process.env.DESKFLEET_SUPER_AGENT_SECRET
    else process.env.DESKFLEET_SUPER_AGENT_SECRET = previous
  })
  const attributes = { loginId: "login", teamId: "team", sessionId: "conversation", userRequestHash: "proof", userRequestKey: "delivery" }
  const current = { authenticator: "deskfleet", principalType: "user", principalId: "sender", attributes }
  const session = { id: attributes.sessionId, turn: { id: "turn", sequence: 2 }, auth: { initiator: null, current } }
  const caller: ToolContext["session"] = session
  const ctx = { session: caller, callId: "call", abortSignal: new AbortController().signal } as ToolContext
  const sent: unknown[] = []
  const replies: unknown[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith("/api/super-agent/mcp"))
    assert.equal(init.signal, ctx.abortSignal)
    const principal = new Headers(init.headers).get("eve-forwarded-principal")!
    assert.deepEqual(JSON.parse(Buffer.from(principal, "base64url").toString()), { current })
    const rpc = JSON.parse(String(init.body))
    assert.equal(rpc.method, "deskfleet/work/control")
    sent.push(rpc.params)
    assert.ok(replies.length, "No automatic retry or fallback")
    const reply = replies.shift()
    if (reply instanceof Error) return Response.json({ error: { message: reply.message } })
    return Response.json({ result: reply })
  })
  return { ctx, attributes, session, sent, replies }
}

test("a new instruction references the old assignment but replays with one new delivery identity", async t => {
  const { ctx, session, sent, replies } = fixture(t)
  const next = operationId(session, session.turn.id, "delegate")
  const receipt = { requestId: next, status: "submitted", ...target }
  replies.push({ ...receipt, transcript: "private" }, { requestId: next, status: "reported" })
  assert.deepEqual(await follow.execute({ requestId, prompt }, ctx), receipt)
  session.turn.id = "replayed"
  assert.deepEqual(await follow.execute({ requestId, prompt }, { ...ctx, callId: "retry" }), { requestId: next, status: "reported" })
  const params = { action: "continue", requestId, operationId: next, prompt }
  assert.deepEqual(sent, [params, params])
})

test("recovery sends only the original request ID and surfaces uncertainty without resubmission", async t => {
  const { ctx, sent, replies } = fixture(t)
  for (const status of ["unconfirmed", "reported", "submitted"]) {
    replies.push({ status, requestId, ...target, prompt: "private" })
    assert.deepEqual(await recover.execute({ requestId: requestId.toUpperCase() }, ctx), {
      status, requestId, ...(status === "submitted" && target),
    })
    assert.deepEqual(sent.at(-1), { action: "recover", requestId })
  }
  assert.equal(sent.length, 3)
})

test("standalone, objective and branch stops retain the exact requested scope and confirmation state", async t => {
  const { ctx, sent, replies } = fixture(t)
  for (const scope of [{ requestId }, objective, branch]) {
    for (const status of ["stopping", "stopped"]) {
      replies.push({ ...scope, status, otherWorkers: ["private"] })
      assert.deepEqual(await stop.execute(scope, ctx), { ...scope, status })
      assert.deepEqual(sent.at(-1), { action: "stop", ...scope })
    }
  }
  assert.equal(sent.length, 6)
})

test("worker notifications and steered turns cannot submit, follow, recover or stop work", async t => {
  const { ctx, attributes, session, sent } = fixture(t)
  const attempts = [
    async () => delegate.execute({ machineId: "studio", sessionId: "42", prompt }, ctx),
    async () => delegate.execute({ machineId: "studio", workspaceId: "1", provider: "codex", prompt }, ctx),
    async () => follow.execute({ requestId, prompt }, ctx),
    async () => recover.execute({ requestId }, ctx),
    async () => stop.execute(branch, ctx),
  ]
  attributes.userRequestHash = ""
  for (const attempt of attempts) await assert.rejects(attempt, /separate message/)
  attributes.userRequestHash = "proof"
  Object.assign(session.auth, { steeredBy: [session.auth.current] })
  for (const attempt of attempts) await assert.rejects(attempt, /separate message/)
  assert.deepEqual(sent, [])
})

test("malformed or conflicting references never broaden the action or choose a destination", async t => {
  const { ctx, sent } = fixture(t)
  for (const input of [{}, { requestId: "guessed" }, { ...objective, requestId }, { requestId, assignmentKey: "review" },
    { ...objective, revision: 0 }, { ...objective, revision: 2.5 }, { ...objective, assignmentKey: "  " },
    { ...objective, assignmentKey: null }, { ...branch, resumeOnly: true }]) {
    await assert.rejects(async () => stop.execute(input, ctx), /work_status/)
  }
  await assert.rejects(async () => follow.execute({ requestId, prompt: " " }, ctx), /follow-up/)
  await assert.rejects(async () => follow.execute({ requestId, prompt, operationId: requestId }, ctx), /work_status/)
  await assert.rejects(async () => recover.execute({ requestId, prompt }, ctx), /work_status/)
  await assert.rejects(async () => recover.execute({ requestId, ...target }, ctx), /work_status/)
  assert.deepEqual(sent, [])
})

test("rejects stale, incomplete or mismatched receipts and propagates denial without fallback", async t => {
  const { ctx, sent, replies } = fixture(t)
  for (const result of [{ ...objective, status: "stopped" }, { ...branch, revision: 4, status: "stopping" },
    { ...branch, status: "reported" }, { ...branch, assignmentKey: "build", status: "stopped" }]) {
    replies.push(result)
    await assert.rejects(async () => stop.execute(branch, ctx), /work_status/)
  }
  replies.push({ requestId, status: "submitted", ...target }, { requestId, status: "submitted" }, new Error("Permission denied"))
  await assert.rejects(async () => follow.execute({ requestId, prompt }, ctx), /work_status/)
  await assert.rejects(async () => recover.execute({ requestId }, ctx), /work_status/)
  await assert.rejects(async () => stop.execute({ requestId }, ctx), /Permission denied/)
  assert.equal(sent.length, 7)
})
