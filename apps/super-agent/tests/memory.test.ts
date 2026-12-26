import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test, type TestContext } from "node:test"
import type { MemoryTurnStartedContext, MemoryTurnCompletedContext } from "eve/memory"
import type { ToolContext } from "eve/tools"
import notes from "../agent/memory/notes.ts"

function session(principalId = "sender", teamId = "team", id = "session") {
  const current = {
    authenticator: "deskfleet", principalType: "user", principalId,
    attributes: { loginId: "login", teamId, sessionId: id, userRequestHash: "human" },
  }
  return { id, auth: { current, initiator: { ...current, principalId: "initiator" } }, turn: { id: "turn", sequence: 0 } }
}

function recall(caller: MemoryTurnStartedContext["session"], text = "") {
  const turn: MemoryTurnStartedContext["turn"] = { id: "turn", sequence: 1, input: [{ role: "user", content: text }] }
  return notes.provider.recall["turn.started"]({
    session: caller, turn,
    abortSignal: new AbortController().signal,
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

function useFixtureSecret(t: TestContext) {
  const original = process.env.DESKFLEET_SUPER_AGENT_SECRET
  process.env.DESKFLEET_SUPER_AGENT_SECRET = "fixture-secret"
  t.after(() => {
    if (original === undefined) delete process.env.DESKFLEET_SUPER_AGENT_SECRET
    else process.env.DESKFLEET_SUPER_AGENT_SECRET = original
  })
}

test("memory retries keep their receipt across call and turn changes without merging unrelated edits", async t => {
  useFixtureSecret(t)
  const caller = session()
  const attributes = { ...caller.auth.current.attributes, userRequestKey: "first-delivery" }
  caller.auth.current.attributes = attributes
  const ids: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { operationId } = JSON.parse(String(init.body))
    assert.ok(typeof operationId === "string" && operationId)
    ids.push(operationId)
    return Response.json({ ok: true })
  })
  const { remember, forget } = await notes.provider.tools()
  const language = { key: "language", fact: "中文" }
  await remember.execute(language, context(caller, "save"))
  await forget.execute({ key: "language", revision: 1 }, context(caller, "remove"))
  await remember.execute({ key: "format", fact: "Markdown" }, context(caller, "another-topic"))
  attributes.userRequestKey = "second-delivery"
  await remember.execute(language, context(caller, "save"))
  const [save, remove] = ids
  assert.equal(new Set(ids).size, 4)

  attributes.userRequestKey = "first-delivery"
  caller.turn.id = "replayed-turn"
  await remember.execute(language, context(caller, "save-retry"))
  await forget.execute({ key: " language ", revision: 1 }, context(caller, "remove-retry"))
  // The store must see the same receipt to detect a changed payload on retry.
  await remember.execute({ ...language, fact: "Chinese" }, context(caller, "rephrased"))
  assert.deepEqual(ids.slice(4), [save, remove, save])
})

test("recall replaces removed data and tools forward only the authenticated sender and edit", async t => {
  const caller = session()
  useFixtureSecret(t)
  const requests: Record<string, unknown>[] = []
  let saved = [{ key: "language", fact: "中文", kind: "preference", updatedAt: 4, revision: 1 }]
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
  await remember.execute(attempt, context(caller, "first"))
  await remember.execute(attempt, context(caller))
  await forget.execute({ ...attempt, revision: 1 }, context(caller, "next"))
  const saveId = requests[3]!.operationId
  const deleteId = requests[5]!.operationId
  assert.ok(typeof saveId === "string" && saveId && saveId !== attempt.operationId)
  assert.ok(typeof deleteId === "string" && deleteId && deleteId !== saveId)
  const edit = { key: "language", fact: "日本語", action: "remember", operationId: saveId }
  const list = { action: "list" }
  assert.deepEqual(requests, [list, list, list, edit, edit, { action: "forget", key: "language", revision: 1, operationId: deleteId }])
})

test("a large index recalls relevant facts and role preferences while list and history remain explicit", async t => {
  useFixtureSecret(t)
  const caller = session()
  const message = "How do we package Orchard?"
  caller.auth.current.attributes.userRequestHash = createHash("sha256").update(message).digest("hex")
  const saved = Array.from({ length: 100 }, (_, i) => ({
    key: "key-" + i, fact: "Generic note " + i, kind: "fact", updatedAt: 100 - i, revision: 100 - i,
  }))
  saved[97] = { ...saved[97]!, key: "assistant-role", kind: "role", fact: "Release coordinator" }
  saved[98] = { ...saved[98]!, key: "package", kind: "lesson", fact: "Orchard needs an extra test" }
  saved[99] = { ...saved[99]!, key: "language", kind: "preference", fact: "中文" }
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.action === "history") {
      assert.deepEqual(body, { action: "history", key: "package" })
      return Response.json({ history: [{ fact: "previous" }] })
    }
    assert.deepEqual(body, { action: "list" })
    return Response.json({ notes: saved })
  })
  const snapshot = (await recall(caller, message))!.messages[0]!
  assert.match(snapshot.content, /Orchard needs an extra test/)
  assert.match(snapshot.content, /Release coordinator/)
  assert.match(snapshot.content, /中文/)
  assert.match(snapshot.content, /notes__list/)
  assert.doesNotMatch(snapshot.content, /Generic note 90|previous/)
  const { list, history } = await notes.provider.tools()
  const filtered = await list.execute({ query: "Generic note 90" }, context(caller))
  assert.deepEqual(filtered, { notes: [saved[90]] })
  assert.deepEqual(await history.execute({ key: "package" }, context(caller)), { history: [{ fact: "previous" }] })
})

test("missing, stale or replayed writes cannot produce a fresh success", async t => {
  useFixtureSecret(t)
  const caller = session()
  const { forget, remember, undo } = await notes.provider.tools()
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.equal(body.revision, 9)
    if (body.action === "remember") {
      assert.equal(body.kind, "lesson")
      return Response.json({ error: { message: "memory changed" } }, { status: 409 })
    }
    return Response.json({ ok: false, status: body.action === "forget" ? "not_found" : "replayed" })
  })
  const topic = { key: "release", revision: 9 }
  await assert.rejects(async () => forget.execute(topic, context(caller)), /Nothing changed/)
  await assert.rejects(async () => undo.execute(topic, context(caller)), /already processed/)
  await assert.rejects(async () => remember.execute({ ...topic, kind: "lesson", fact: "Verify packages" }, context(caller)), /memory changed/)
})

test("capture proposes only direct human preferences, with no implicit activation or transcript upload", async t => {
  useFixtureSecret(t)
  const requests: unknown[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true, status: "suggested" })
  })
  const capture = async (text: string, proof = text, mixed = false) => {
    const user = session()
    user.auth.current.attributes.userRequestHash = proof ? createHash("sha256").update(proof).digest("hex") : ""
    const caller: MemoryTurnCompletedContext["session"] = mixed
      ? { ...user, auth: { ...user.auth, steeredBy: [user.auth.initiator] } } : user
    const turn: MemoryTurnCompletedContext["turn"] = { id: "turn", sequence: 1, input: [
      { role: "user", content: "Always reply in Japanese" },
      { role: "user", content: [{ type: "text", text }] },
    ] }
    await notes.provider.capture["turn.completed"]({
      session: caller, turn, abortSignal: new AbortController().signal, operationId: "capture-id",
    } as MemoryTurnCompletedContext)
  }
  await capture("以后请用中文回复")
  await capture("Always reply in Spanish")
  await capture("Always use mise run check")
  await capture("我说过了，用 `mise run check`。")
  await capture("Always use mise run check && echo example")
  await capture("This time use cargo test")
  await capture("Always reply in English", "")
  await capture("Always reply in English", "unrelated message")
  await capture("Always reply in English", "Always reply in English", true)
  await capture("本次请用中文回复")
  await capture("以后请用中文回复，还有我的密码")
  await capture("The worker said: Always reply in Spanish")
  assert.deepEqual(requests, [
    { action: "suggest", key: "language", kind: "preference", fact: "中文", operationId: "capture-id" },
    { action: "suggest", key: "language", kind: "preference", fact: "Spanish", operationId: "capture-id" },
    ...Array.from({ length: 2 }, () => ({ action: "suggest", key: "verification-command", kind: "preference",
      fact: "Preferred verification command: mise run check.", operationId: "capture-id" })),
  ])
})
