import assert from "node:assert/strict"
import { test } from "node:test"
import type { MemoryTurnStartedContext } from "eve/memory"
import type { ToolContext } from "eve/tools"
import notes from "../agent/memory/notes.ts"

function session(principalId = "sender", teamId = "team", id = "session") {
  const current = {
    authenticator: "deskfleet", principalType: "user", principalId,
    attributes: { loginId: "login", teamId, sessionId: id, userRequestHash: "human" },
  }
  return { id, auth: { current, initiator: { ...current, principalId: "initiator" } }, turn: { id: "turn", sequence: 0 } }
}

function recall(caller: MemoryTurnStartedContext["session"]) {
  return notes.provider.recall["turn.started"]({
    session: caller, abortSignal: new AbortController().signal,
  } as MemoryTurnStartedContext)
}

function context(caller: ToolContext["session"], callId = "call") {
  return { session: caller, callId, abortSignal: new AbortController().signal } as ToolContext
}

test("notes follow the Team and active sender across conversations", () => {
  assert.deepEqual(notes.scope({ session: session() }), ["team", "sender"])
  assert.deepEqual(notes.scope({ session: session("sender", "team", "next") }), ["team", "sender"])
  assert.deepEqual(notes.scope({ session: session("other") }), ["team", "other"])
  assert.deepEqual(notes.scope({ session: session("sender", "other") }), ["other", "sender"])
})

test("worker, service and unrelated conversation contexts cannot use notes", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network call") })
  const worker = session()
  worker.auth.current.attributes.userRequestHash = ""
  const service = session()
  service.auth.current.principalType = "service"
  const unrelated = session()
  unrelated.id = "another"
  const { forget } = await notes.provider.tools()
  for (const caller of [worker, service, unrelated]) {
    assert.equal(notes.scope({ session: caller }), null)
    assert.equal(await recall(caller), null)
    await assert.rejects(async () => forget.execute({ key: "language" }, context(caller)), /separate memory request/)
  }
  const mixed = session()
  const steered = { ...mixed, auth: { ...mixed.auth, steeredBy: [mixed.auth.initiator] } }
  await assert.rejects(async () => forget.execute({ key: "language" }, context(steered)), /separate memory request/)
  assert.equal(request.mock.callCount(), 0)
})

test("recall replaces removed data and tools forward only the authenticated sender and edit", async t => {
  const caller = session()
  const original = process.env.DESKFLEET_SUPER_AGENT_SECRET
  process.env.DESKFLEET_SUPER_AGENT_SECRET = "fixture-secret"
  t.after(() => {
    if (original === undefined) delete process.env.DESKFLEET_SUPER_AGENT_SECRET
    else process.env.DESKFLEET_SUPER_AGENT_SECRET = original
  })
  const requests: unknown[] = []
  let saved = [{ key: "language", fact: "中文" }]
  let unavailable = false
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const forwarded = JSON.parse(Buffer.from(headers.get("eve-forwarded-principal")!, "base64url").toString())
    assert.match(url, /\/api\/super-agent\/memory$/)
    assert.equal(init.redirect, "error")
    assert.equal(headers.get("authorization"), "Bearer fixture-secret")
    assert.deepEqual(forwarded, { current: caller.auth.current })
    const body = JSON.parse(String(init.body))
    requests.push(body)
    if (unavailable) return new Response(null, { status: 503 })
    return Response.json(body.action === "list" ? { notes: saved } : { ok: true })
  })
  const old = (await recall(caller))!.messages[0]!
  assert.match(old.content, /中文/)
  saved = []
  const empty = (await recall(caller))!.messages[0]!
  assert.equal(old.id, empty.id)
  assert.doesNotMatch(empty.content, /中文/)
  unavailable = true
  const missing = (await recall(caller))!.messages[0]!
  assert.equal(old.id, missing.id)
  assert.match(missing.content, /unavailable/)
  unavailable = false
  const { remember, forget } = await notes.provider.tools()
  const attempt = { key: "language", fact: "日本語", teamId: "another", operationId: "forged", action: "forget" }
  await remember.execute(attempt, context(caller))
  await remember.execute(attempt, context(caller))
  await forget.execute(attempt, context(caller, "next"))
  const edit = { key: "language", fact: "日本語", action: "remember", operationId: '["turn","call"]' }
  const list = { action: "list" }
  assert.deepEqual(requests, [list, list, list, edit, edit, { action: "forget", key: "language", operationId: '["turn","next"]' }])
})
