import { afterEach, expect, test, vi, type Mock } from "vitest"
import { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } from "./app-foreground.ts"
import { HttpCentralClient, HttpError } from "./http-central.ts"
import { CentralRequestError, serializeCentralRequestError } from "./request-diagnostics.ts"
import type { DeskfleetDesktopApi } from "./desktop-api.ts"
import { remoteMachineClient } from "./remote.ts"
import { MUX_PROFILE } from "@deskfleet/protocol/mux"

const clients: HttpCentralClient[] = []
const requestBodies = new WeakMap<Request, Promise<string>>()
function captureBody(input: RequestInfo | URL): Request {
  const request = input as Request
  requestBodies.set(request, request.clone().text())
  return request
}
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })
function pageGlobals() {
  const windowTarget = new EventTarget()
  const documentTarget = Object.assign(new EventTarget(), { visibilityState: "visible" })
  vi.stubGlobal("window", windowTarget)
  vi.stubGlobal("document", documentTarget)
  return { windowTarget, documentTarget }
}
class Socket {
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onerror?: () => void
  onclose?: (event: { code: number }) => void
  readyState = 1
  send = vi.fn(() => {
    if (this.readyState !== 1) throw new DOMException("Sent before connected.", "InvalidStateError")
  })
  close = vi.fn()
}
function setup() {
  const responses: unknown[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    captureBody(input)
    return new Response(JSON.stringify(responses.shift() ?? {}), { status: 200, headers: { "Content-Type": "application/json" } })
  })
  const sockets: Socket[] = []
  const persist = vi.fn(async () => {})
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist, authorize: async () => {}, fetch, socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket } })
  clients.push(client)
  return { client, fetch, sockets, responses, persist }
}
async function expectRequest(fetch: Mock<typeof globalThis.fetch>, index: number, url: string, init: RequestInit = {}): Promise<Request> {
  const request = fetch.mock.calls[index - 1]![0] as Request
  expect(request).toBeInstanceOf(Request)
  expect(request.url).toBe(url)
  const { headers, body, ...properties } = init
  expect(request).toMatchObject(properties)
  new Headers(headers).forEach((value, name) => expect(request.headers.get(name)).toBe(value))
  if (body !== undefined) expect(await requestBodies.get(request)).toBe(body)
  return request
}

test("scopes watermark probes and preserves opaque feed epochs and decimal cursor precision", async () => {
  const f = setup()
  const epoch = "first:2/+&"
  const cursor = "9007199254740993"
  const result = { epoch, cursor, through: cursor, changes: [] }
  f.responses.push({ machines: [] }, result, result)
  expect(await f.client.syncWatermarks("team /1")).toEqual({ machines: [] })
  expect(await f.client.syncChanges("team /1", "3/4")).toEqual(result)
  expect(await f.client.syncChanges("team /1", "3/4", { epoch, after: cursor })).toEqual(result)
  const root = "https://fleet.example/api/teams/team%20%2F1"
  const feed = root + "/machines/3%2F4/sync/changes?limit=128"
  await expectRequest(f.fetch, 1, root + "/sync/watermarks", { method: "GET" })
  await expectRequest(f.fetch, 2, feed, { method: "GET" })
  await expectRequest(f.fetch, 3, feed + "&epoch=first%3A2%2F%2B%26&after=" + cursor)
})

test("gives sync watermark and change reads room for slow links and a full timeout retry", async () => {
  vi.useFakeTimers()
  const f = setup()
  const changePage = { epoch: "e1", cursor: "1", through: "1", changes: [] }
  const delayed = (body: unknown, delayMs: number): typeof globalThis.fetch => (input) => new Promise((resolve, reject) => {
    const { signal } = input as Request
    const timer = setTimeout(() => resolve(Response.json(body)), delayMs)
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  })
  const hang: typeof globalThis.fetch = (input) => new Promise((_resolve, reject) => {
    const { signal } = input as Request
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })

  // Slow first attempt succeeds without hitting the old 3s/4s watermark or 4s/6s change limits.
  f.fetch.mockImplementationOnce(delayed({ machines: [] }, 5_000))
  const watermarkSlow = f.client.syncWatermarks("team-1")
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await watermarkSlow).toEqual({ machines: [] })
  expect(f.fetch).toHaveBeenCalledTimes(1)

  f.fetch.mockImplementationOnce(delayed(changePage, 7_000))
  const changesSlow = f.client.syncChanges("team-1", "machine-1")
  await vi.advanceTimersByTimeAsync(7_000)
  expect(await changesSlow).toEqual(changePage)
  expect(f.fetch).toHaveBeenCalledTimes(2)

  // A timed-out first attempt still gets a full retry window before the total deadline.
  f.fetch.mockImplementationOnce(hang).mockImplementationOnce(delayed({ machines: [] }, 5_000))
  const watermarkRetry = f.client.syncWatermarks("team-1")
  await vi.advanceTimersByTimeAsync(14_000)
  expect(await watermarkRetry).toEqual({ machines: [] })
  expect(f.fetch).toHaveBeenCalledTimes(4)

  f.fetch.mockImplementationOnce(hang).mockImplementationOnce(delayed(changePage, 7_000))
  const changesRetry = f.client.syncChanges("team-1", "machine-1")
  await vi.advanceTimersByTimeAsync(18_000)
  expect(await changesRetry).toEqual(changePage)
  expect(f.fetch).toHaveBeenCalledTimes(6)

  // Persistent hangs stay bounded by each endpoint's total timeout.
  f.fetch.mockImplementation(hang)
  const watermarkFailure = f.client.syncWatermarks("team-1").catch(error => error)
  await vi.advanceTimersByTimeAsync(18_000)
  expect(await watermarkFailure).toMatchObject({ diagnostics: { kind: "timeout", route: "/api/teams/:teamId/sync/watermarks" } })

  const changesFailure = f.client.syncChanges("team-1", "machine-1").catch(error => error)
  await vi.advanceTimersByTimeAsync(22_000)
  expect(await changesFailure).toMatchObject({ diagnostics: { kind: "timeout", route: "/api/teams/:teamId/machines/:machineId/sync/changes" } })
})

test("exchanges the callback code with its client verifier and exposes account data without the token", async () => {
  const f = setup()
  f.responses.push({ authorizationUrl: "https://login.example", loginVerifier: "verifier" }, { token: "new-token", user: { id: "u1", name: "Ada" } }, { user: { id: "u1", name: "Ada" } })
  expect(await f.client.authorizationUrl("https://app.example/")).toEqual({ authorizationUrl: "https://login.example", loginVerifier: "verifier" })
  await f.client.exchange("callback-code", "verifier")
  const request = f.fetch.mock.calls[1]![0] as Request
  expect(JSON.parse((await requestBodies.get(request))!)).toEqual({ code: "callback-code", loginVerifier: "verifier" })
  expect(await f.client.status()).toEqual({ serverUrl: "https://fleet.example", siteAdmin: false, user: { id: "u1", name: "Ada" } })
  expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({ token: "new-token" }))
})

test("only explicit viewer requests ask for compact Session history", async () => {
  const f = setup()
  const path = "https://fleet.example/api/teams/team%2F1/machines/m%2F2/sessions/s%2F3"
  await f.client.session("team/1", "m/2", "s/3")
  await f.client.session("team/1", "m/2", "s/3", true)
  await expectRequest(f.fetch, 1, path, { method: "GET" })
  await expectRequest(f.fetch, 2, path + "?compact=true", { method: "GET" })
})

test("loads deployment STUN configuration without creating a peer and preserves URL order", async () => {
  const f = setup()
  const configuration = { stunUrls: ["stun:primary.example:3478", "stuns:secure.example:5349", "stun:secondary.example:3478"] }
  f.responses.push(configuration)
  expect(await f.client.networkConfiguration()).toEqual(configuration)
  expect(f.fetch).toHaveBeenCalledOnce()
  await expectRequest(f.fetch, 1, "https://fleet.example/api/network-configuration", {
    method: "GET", headers: { Accept: "application/json", Authorization: "Bearer application-token" }, signal: expect.any(AbortSignal),
  })
})

test("sends Team-scoped Super Agent operations and preserves caller-supplied retry IDs", async () => {
  const f = setup()
  const root = "https://fleet.example/api/teams/team%2F1/super-agent"
  const session = { sessionId: "session/1" }
  f.responses.push({ enabled: true }, [], { admitted: false }, session, { ...session, deliveryId: "d1" })
  expect(await f.client.superAgentAvailability("team/1")).toEqual({ enabled: true })
  expect(await f.client.superAgentSessions("team/1")).toEqual([])
  expect(await f.client.superAgentUsage("team/1")).toEqual({ admitted: false })
  expect(await f.client.createSuperAgentSession("team/1", "create-op")).toEqual(session)
  expect(await f.client.sendSuperAgentMessage("team/1", session.sessionId, "send-op", "hello")).toEqual({ ...session, deliveryId: "d1" })
  f.fetch.mockImplementationOnce(async input => {
    captureBody(input)
    return new Response(null, { status: 204 })
  })
  await f.client.cancelSuperAgentTurn("team/1", session.sessionId, "turn/1")
  await expectRequest(f.fetch, 1, root + "/availability", { method: "GET" })
  await expectRequest(f.fetch, 2, root + "/sessions", { method: "GET" })
  await expectRequest(f.fetch, 3, root + "/usage", { method: "GET" })
  await expectRequest(f.fetch, 4, root + "/sessions", { method: "POST", body: JSON.stringify({ operationId: "create-op" }) })
  await expectRequest(f.fetch, 5, root + "/sessions/session%2F1/messages", { method: "POST", body: JSON.stringify({ operationId: "send-op", message: "hello" }) })
  await expectRequest(f.fetch, 6, root + "/sessions/session%2F1/cancel", { method: "POST", body: JSON.stringify({ turnId: "turn/1" }) })
})

test("reads published conclusions from the addressed hosted or BYOA conversation", async () => {
  const f = setup()
  const url = "https://fleet.example/api/teams/team%2F1/super-agent/sessions/session%2F1/conclusions"
  const rows = [{ objectiveId: "objective", revision: 2, conclusion: "Verified", acceptedAt: 123, evidence: [] }]
  f.responses.push(rows, rows)
  expect(await f.client.superAgentConclusions("team/1", "session/1")).toEqual(rows)
  expect(await f.client.superAgentConclusions("team/1", "session/1", "machine/7")).toEqual(rows)
  await expectRequest(f.fetch, 1, url, { method: "GET" })
  await expectRequest(f.fetch, 2, url + "?machineId=machine%2F7", { method: "GET" })
})

test("reads work separately from the selected conversation's history", async () => {
  const f = setup()
  const url = "https://fleet.example/api/teams/team%2F1/super-agent/sessions/session%2F1/work"
  const rows = [{ title: "Check build", status: "working", updatedAt: 123, workers: [] }]
  f.responses.push(rows, rows)
  expect(await f.client.superAgentWork("team/1", "session/1")).toEqual(rows)
  expect(await f.client.superAgentWork("team/1", "session/1", "machine/7")).toEqual(rows)
  await expectRequest(f.fetch, 1, url, { method: "GET" })
  await expectRequest(f.fetch, 2, url + "?machineId=machine%2F7", { method: "GET" })
})

test("binds stop and stop recovery to the exact conversation and task", async () => {
  const f = setup()
  f.fetch.mockImplementation(async input => {
    captureBody(input)
    return new Response(null, { status: 204 })
  })
  const path = "https://fleet.example/api/teams/team%2F1/super-agent/sessions/session%2F1/work/stop"
  const assignment = { kind: "assignment", requestId: "worker-1" } as const
  const recovery = { kind: "objective", objectiveId: "goal-1", revision: 3, resumeOnly: true } as const
  await f.client.stopSuperAgentWork("team/1", "session/1", assignment)
  await f.client.stopSuperAgentWork("team/1", "session/1", recovery, "machine/7")
  await expectRequest(f.fetch, 1, path, { method: "POST", body: JSON.stringify(assignment) })
  await expectRequest(f.fetch, 2, path + "?machineId=machine%2F7", { method: "POST", body: JSON.stringify(recovery) })
})

test("edits personal memory with the revision read in the selected Team", async () => {
  const f = setup()
  const path = "https://fleet.example/api/teams/team%2F1/super-agent/memory"
  const note = { key: "language", fact: "Use Japanese", kind: "preference", revision: 2, updatedAt: 123 }
  const edit = { operationId: "op", action: "confirm", key: note.key, revision: note.revision } as const
  f.responses.push({ notes: [], history: [], suggestions: [note] }, { ok: true, status: "saved" })
  expect((await f.client.superAgentMemory("team/1")).suggestions).toEqual([note])
  expect(await f.client.editSuperAgentMemory("team/1", edit)).toEqual({ ok: true, status: "saved" })
  await expectRequest(f.fetch, 1, path, { method: "GET" })
  await expectRequest(f.fetch, 2, path, { method: "POST", body: JSON.stringify(edit) })
})

test("routes hosted lifecycle commands to the selected Team and Session", async () => {
  const f = setup()
  f.fetch.mockImplementation(async input => {
    captureBody(input)
    return new Response(null, { status: 204 })
  })
  const path = "https://fleet.example/api/teams/team%2F1/super-agent/sessions/session%2F1"
  await f.client.archiveSuperAgentSession("team/1", "session/1")
  await f.client.restoreSuperAgentSession("team/1", "session/1")
  await f.client.deleteSuperAgentSession("team/1", "session/1")
  await expectRequest(f.fetch, 1, path + "/archive", { method: "POST" })
  await expectRequest(f.fetch, 2, path + "/restore", { method: "POST" })
  await expectRequest(f.fetch, 3, path, { method: "DELETE" })
})

test("reads and updates Team Super Agent configuration and registers BYOA machine sessions", async () => {
  const f = setup()
  const root = "https://fleet.example/api/teams/team%2F1/super-agent"
  const config = {
    mode: "byoa" as const, hostedConfigured: true, canConfigure: true,
    byoa: { machineId: "m1", machineName: "Mac Studio", machineOnline: true, providerId: "claude-code", providerName: "Claude Code", yolo: true },
  }
  const registered = {
    sessionId: "42", title: "Release audit", lastActiveAt: 1700000000000, engine: "byoa" as const,
    machineId: "m1", machineName: "Mac Studio", providerId: "claude-code", providerName: "Claude Code",
  }
  f.responses.push(config, config, registered)
  expect(await f.client.superAgentConfig("team/1")).toEqual(config)
  expect(await f.client.updateSuperAgentConfig("team/1", { mode: "byoa", byoa: { machineId: "m1", providerId: "claude-code", providerName: "Claude Code", yolo: true } })).toEqual(config)
  expect(await f.client.registerSuperAgentMachineSession("team/1", { machineId: "m1", sessionId: "42", providerId: "claude-code", providerName: "Claude Code", title: "Release audit" })).toEqual(registered)
  await expectRequest(f.fetch, 1, root + "/config", { method: "GET" })
  await expectRequest(f.fetch, 2, root + "/config", { method: "PUT", body: JSON.stringify({ mode: "byoa", byoa: { machineId: "m1", providerId: "claude-code", providerName: "Claude Code", yolo: true } }) })
  await expectRequest(f.fetch, 3, root + "/machine-sessions", { method: "POST", body: JSON.stringify({ machineId: "m1", sessionId: "42", providerId: "claude-code", providerName: "Claude Code", title: "Release audit" }) })
})

test("sends ordered rich message parts when creating and continuing a Super Agent Session", async () => {
  const f = setup()
  const parts = [
    { type: "text", text: "Compare the screenshot and the report." },
    { type: "file", mediaType: "image/png", filename: "screen.png", data: "data:image/png;base64,iVBORw0KGgo=" },
    { type: "file", mediaType: "application/pdf", data: "https://assets.example/report.pdf" },
  ] as const
  const sessionId = "session"
  const root = "https://fleet.example/api/teams/team/super-agent/sessions"
  f.responses.push({ sessionId, deliveryId: "first" }, { sessionId, deliveryId: "next" })
  const created = await f.client.createSuperAgentSession("team", "create-op", parts)
  expect(created.deliveryId).toBe("first")
  expect(await f.client.sendSuperAgentMessage("team", created.sessionId, "follow-up", [parts[1]]))
    .toEqual({ sessionId, deliveryId: "next" })
  await expectRequest(f.fetch, 1, root, { method: "POST", body: JSON.stringify({ operationId: "create-op", message: parts }) })
  await expectRequest(f.fetch, 2, root + "/session/messages", { method: "POST", body: JSON.stringify({ operationId: "follow-up", message: [parts[1]] }) })
})

test("replays committed chat over the authenticated stream, advancing its durable cursor", async () => {
  const f = setup()
  const at = "2026-11-21T10:00:00Z"
  const body = [
    { $eve: "position", next: 3 }, { $eve: "heartbeat" },
    { at, facts: [{ type: "delivery.consumed", data: { deliveryId: "d1", parts: [{ kind: "text", text: "hello" }] } }] },
    { progress: { type: "content.delta", data: { partId: "p1", delta: "hel" } } },
    { at, facts: [
      { type: "content.completed", data: { partId: "hidden", phase: "reply", kind: "reasoning", value: "private" } },
      { type: "content.completed", data: { partId: "p1", phase: "reply", kind: "text", value: "hi" } },
      { type: "turn.settled", data: { outcome: "completed" } },
    ] },
  ].map(line => JSON.stringify(line)).join("\n") + "\n"
  const headers = { "Content-Type": "application/x-ndjson", "x-eve-stream-version": "27", "x-eve-stream-tail-index": "5" }
  f.fetch.mockResolvedValueOnce(new Response(body, { headers }))
  expect(await f.client.superAgentHistory("team/1", "s", 2)).toEqual({
    messages: [{ id: "d1", at, role: "user", text: "hello" }, { id: "p1", at, role: "assistant", text: "hi" }],
    status: "idle", nextIndex: 6,
  })
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team%2F1/super-agent/sessions/s/stream?startIndex=2", {
    method: "GET", headers: { Authorization: "Bearer application-token", Accept: "application/x-ndjson" },
  })
  f.fetch.mockResolvedValueOnce(new Response(null, { headers }))
  expect(await f.client.superAgentHistory("team/1", "s", 6)).toEqual({ messages: [], nextIndex: 6 })
  f.fetch.mockResolvedValueOnce(new Response(null, { headers }))
  await expect(f.client.superAgentHistory("team/1", "s", 5)).rejects.toThrow("Incomplete Super Agent history")
  for (const marker of ["stream.ended", "stream.lease-ended"]) {
    f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ $eve: marker }), { headers }))
    expect(await f.client.superAgentHistory("team/1", "s", 5)).toEqual({ messages: [], nextIndex: 5 })
  }
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ at, facts: [{ type: "delivery.settled", data: { deliveryId: "d2", outcome: "refused" } }] }), { headers: { ...headers, "x-eve-stream-tail-index": "6" } }))
  expect(await f.client.superAgentHistory("team/1", "s", 6)).toEqual({ messages: [], undeliveredIds: ["d2"], status: "failed", nextIndex: 7 })
  f.fetch.mockResolvedValueOnce(Response.json({ error: { code: "super_agent_disabled", message: "Super Agent is disabled" } }, { status: 404 }))
  await expect(f.client.superAgentHistory("team/1", "s", 6)).rejects.toMatchObject({ diagnostics: { status: 404, apiErrorCode: "super_agent_disabled" } })
})

test("joins sender principals to consumed messages across history reads", async () => {
  const f = setup()
  const at = "2026-11-21T10:00:00Z"
  const page = (tail: number, facts: unknown[]) => new Response(JSON.stringify({ at, facts }), {
    headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": String(tail) },
  })
  const admitted = (deliveryId: string, id: string, type = "user") => ({ type: "delivery.admitted", data: { deliveryId, principal: { id, type } } })
  const consumed = (deliveryId: string, text: string) => ({ type: "delivery.consumed", data: { deliveryId, parts: [{ kind: "text", text }] } })
  f.fetch.mockResolvedValueOnce(page(0, [admitted("a", "ada"), admitted("b", "bob"), admitted("rejected", "ada")]))
  const first = await f.client.superAgentHistory("team", "s", 0)
  expect(first).toEqual({
    nextIndex: 1, messages: [], status: "working", pendingSenders: [["a", "ada"], ["b", "bob"], ["rejected", "ada"]],
  })

  f.fetch.mockResolvedValueOnce(page(1, [
    { type: "delivery.settled", data: { deliveryId: "rejected", outcome: "refused" } },
    consumed("b", "Review the dates"),
    admitted("old", "deskfleet-server", "service"),
    consumed("old", "Update the plan"),
  ]))
  const second = await f.client.superAgentHistory("team", "s", first.nextIndex, first.pendingSenders)
  expect(second).toEqual({
    nextIndex: 2, status: "working", undeliveredIds: ["rejected"], pendingSenders: [["a", "ada"]],
    messages: [
      { id: "b", at, role: "user", text: "Review the dates", senderId: "bob" },
      { id: "old", at, role: "user", text: "Update the plan" },
    ],
  })
  f.fetch.mockResolvedValueOnce(page(2, [consumed("a", "Plan our release")]))
  expect(await f.client.superAgentHistory("team", "s", second.nextIndex, second.pendingSenders)).toEqual({
    nextIndex: 3, status: "working",
    messages: [{ id: "a", at, role: "user", text: "Plan our release", senderId: "ada" }],
  })
})

test("only a trusted worker issuer projects a result, including across page boundaries", async () => {
  const f = setup()
  const at = "2026-11-21T10:00:00Z"
  const page = (tail: number, facts: unknown[]) => new Response(JSON.stringify({ at, facts }), {
    headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": String(tail) },
  })
  const admitted = (deliveryId: string, issuer?: string) => ({ type: "delivery.admitted", data: { deliveryId, principal: { id: "ada", type: "user", issuer } } })
  const consumed = (deliveryId: string, text: string) => ({ type: "delivery.consumed", data: { deliveryId, parts: [{ kind: "text", text }] } })
  const text = JSON.stringify({ event: "worker_result", requestId: "request", turnState: "unverified", result: "Partial report" })
  f.fetch.mockResolvedValueOnce(page(0, [admitted("a", "deskfleet-worker"), admitted("b"), admitted("c", "deskfleet-worker")]))
  const first = await f.client.superAgentHistory("team", "s", 0)
  f.fetch.mockResolvedValueOnce(page(1, [consumed("a", text), consumed("b", text), consumed("c", "Which file?")]))
  const second = await f.client.superAgentHistory("team", "s", first.nextIndex, first.pendingSenders)
  expect(second.messages).toEqual([
    { id: "a", at, role: "user", text: "Partial report", worker: { turnState: "unverified" }, senderId: "ada" },
    { id: "b", at, role: "user", text, senderId: "ada" },
    { id: "c", at, role: "user", text: "Which file?", worker: {}, senderId: "ada" },
  ])
})

test("projects hosted turn lifecycles and ordered rich input across history pages", async () => {
  const f = setup()
  const start = "2026-11-21T10:00:00Z"
  const end = "2026-11-21T10:00:06Z"
  const turnId = "turn-1"
  const parts = [
    { kind: "text", text: "Inspect the design" },
    { kind: "file", filename: "design.png", mediaType: "image/png" },
    { kind: "text", text: "Focus on contrast" },
  ]
  const response = (tail: number, at: string, facts: unknown[]) => new Response(JSON.stringify({ at, facts }), {
    headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": String(tail) },
  })
  f.fetch.mockResolvedValueOnce(response(0, start, [
    { type: "turn.started", data: { turnId } },
    { type: "delivery.consumed", data: { deliveryId: "d1", turnId, parts } },
    { type: "content.completed", scope: { turnId }, data: { partId: "p1", kind: "text", phase: "narration", value: "Checking contrast." } },
  ]))
  expect(await f.client.superAgentHistory("team", "session", 0)).toEqual({
    nextIndex: 1, status: "working", turns: [{ id: turnId, state: "running", startedAt: start }],
    messages: [
      { id: "d1", at: start, role: "user", turnId, parts, text: "Inspect the design\nFocus on contrast" },
      { id: "p1", at: start, role: "assistant", turnId, text: "Checking contrast." },
    ],
  })
  f.fetch.mockResolvedValueOnce(response(1, end, [{ type: "turn.settled", data: { turnId, outcome: "cancelled" } }]))
  expect(await f.client.superAgentHistory("team", "session", 1)).toEqual({
    nextIndex: 2, status: "idle", messages: [], turns: [{ id: turnId, state: "cancelled", endedAt: end }],
  })
})

test("continues announced text previews across reads and replaces them with committed content", async () => {
  const f = setup()
  const turnId = "turn-1"
  const progress = (partId: string, delta: string, kind?: string) => ({
    progress: { type: "content.delta", scope: { turnId }, data: { partId, kind, delta } },
  })
  const response = (tail: number, records: unknown[]) => new Response(records.map(record => JSON.stringify(record)).join("\n"), {
    headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": String(tail) },
  })
  f.fetch.mockResolvedValueOnce(response(1, [progress("reply", "Read", "text"), progress("hidden", "Private", "reasoning")]))
  const first = await f.client.superAgentHistory("team", "session", 0)
  expect(first.previews).toEqual([{ id: "reply", text: "Read", turnId }])

  f.fetch.mockResolvedValueOnce(response(3, [progress("hidden", " reasoning"), progress("reply", "y")]))
  const second = await f.client.superAgentHistory("team", "session", first.nextIndex, undefined, first.previews)
  expect(second.previews).toEqual([{ id: "reply", text: "Ready", turnId }])

  const at = "2026-11-21T10:00:06Z"
  f.fetch.mockResolvedValueOnce(response(4, [{ at, facts: [
    { type: "content.completed", scope: { turnId }, data: { partId: "reply", kind: "text", phase: "reply", value: "Ready." } },
  ] }]))
  expect(await f.client.superAgentHistory("team", "session", second.nextIndex, undefined, second.previews)).toEqual({
    nextIndex: 5, messages: [{ id: "reply", role: "assistant", at, text: "Ready.", turnId }],
  })
})

test("does not treat a stale cancel receipt as an undelivered message", async () => {
  const f = setup()
  const at = "2026-11-21T10:00:06Z"
  const turnId = "turn-1"
  const cancel = (deliveryId: string, outcome: string) => [
    { type: "delivery.admitted", data: { deliveryId, source: { control: "cancel" } } },
    { type: "delivery.settled", data: { deliveryId, outcome } },
  ]
  const lines = [
    { at, facts: [
      ...cancel("actual", "applied"),
      { type: "turn.settled", data: { turnId, outcome: "cancelled" } },
    ] },
    { at, facts: cancel("stale", "ignored") },
  ]
  f.fetch.mockResolvedValueOnce(new Response(lines.map(line => JSON.stringify(line)).join("\n"), {
    headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": "1" },
  }))
  expect(await f.client.superAgentHistory("team", "session", 0)).toEqual({
    nextIndex: 2, status: "idle", messages: [], turns: [{ id: turnId, state: "cancelled", endedAt: at }],
  })
})

test("allows Super Agent history to finish within the gateway's replay deadline", async () => {
  vi.useFakeTimers()
  const f = setup()
  f.fetch.mockImplementation(input => new Promise((resolve, reject) => {
    const { signal } = input as Request
    const timer = setTimeout(() => resolve(new Response(null, { headers: { "x-eve-stream-version": "27", "x-eve-stream-tail-index": "-1" } })), 119_000)
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  }))
  const history = f.client.superAgentHistory("team", "session", 0)
  await vi.advanceTimersByTimeAsync(119_000)
  expect(await history).toEqual({ messages: [], nextIndex: 0 })
  expect(f.fetch).toHaveBeenCalledOnce()
})

test("loads installation usage trends through the authenticated admin endpoint", async () => {
  const f = setup()
  const usage = { period: "30d", timeZone: "UTC", totals: { users: 12, teams: 3, machines: 5, sessions: 42 }, buckets: [] }
  f.responses.push(usage)
  expect(await f.client.usageTrends("30d")).toEqual(usage)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/usage-trends?period=30d", {
    method: "GET", headers: { Authorization: "Bearer application-token" },
  })
})

test("recovers from transient configuration route 404s and refreshes configuration on the next probe", async () => {
  const f = setup()
  const configuration = { stunUrls: ["stun:primary.example:3478"] }
  const updated = { stunUrls: ["stun:updated.example:3479"] }
  f.fetch
    .mockResolvedValueOnce(new Response(null, { status: 404, statusText: "Not Found" }))
    .mockResolvedValueOnce(new Response(null, { status: 404, statusText: "Not Found" }))
  f.responses.push(configuration, updated)
  expect(await f.client.networkConfiguration()).toEqual(configuration)
  expect(f.fetch).toHaveBeenCalledTimes(3)
  expect(await f.client.networkConfiguration()).toEqual(updated)
  expect(f.fetch).toHaveBeenCalledTimes(4)
  for (let index = 1; index <= f.fetch.mock.calls.length; index++) {
    await expectRequest(f.fetch, index, "https://fleet.example/api/network-configuration", {
      method: "GET", headers: { Accept: "application/json", Authorization: "Bearer application-token" },
    })
  }
})

test("stops after three configuration route 404s without inventing STUN configuration", async () => {
  const f = setup()
  f.fetch.mockImplementation(async () => new Response(null, { status: 404, statusText: "Not Found" }))
  await expect(f.client.networkConfiguration()).rejects.toMatchObject({ status: 404, message: "Not Found" })
  expect(f.fetch).toHaveBeenCalledTimes(3)
})

test.each([401, 403])("does not retry configuration HTTP %s failures", async (status) => {
  const f = setup()
  f.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { code: "failure", message: "Configuration unavailable" } }), { status }))
  await expect(f.client.networkConfiguration()).rejects.toMatchObject({ status, message: "Configuration unavailable" })
  expect(f.fetch).toHaveBeenCalledOnce()
})

test("allows a slow configuration read to finish without retrying", async () => {
  vi.useFakeTimers()
  const f = setup()
  const configuration = { stunUrls: ["stun:primary.example:3478"] }
  f.fetch.mockImplementation(input => new Promise((resolve, reject) => {
    const { signal } = input as Request
    const timer = setTimeout(() => resolve(Response.json(configuration)), 4_000)
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
  }))
  const result = f.client.networkConfiguration()
  await vi.advanceTimersByTimeAsync(4_000)
  expect(await result).toEqual(configuration)
  expect(f.fetch).toHaveBeenCalledOnce()
})

test("bounds configuration reads to fifteen seconds including timeout retries", async () => {
  vi.useFakeTimers()
  const fetch = vi.fn<typeof globalThis.fetch>((input) => new Promise((_resolve, reject) => {
    const { signal } = input as Request
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  }))
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist: async () => {}, authorize: async () => {}, fetch })
  clients.push(client)
  const failure = client.networkConfiguration().catch(error => error)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await failure).toMatchObject({ diagnostics: { kind: "timeout", route: "/api/network-configuration" } })
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(fetch.mock.calls.every(([input]) => (input as Request).signal.aborted)).toBe(true)
})

test("authenticates the WebSocket in its first message and reports signaling loss without fabricating peer revocation", async () => {
  vi.useFakeTimers()
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  f.sockets[0]!.onopen!()
  expect(f.sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "authenticate", token: "application-token" }))
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  f.sockets[0]!.onclose!({ code: 1006 })
  expect(events.mock.calls.map(([event]) => event)).toEqual([{ type: "connection", connected: true }, { type: "connection", connected: false }])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(f.sockets).toHaveLength(2)
})

test("collects Session summary pages without merging equal IDs from another machine", async () => {
  const f = setup()
  f.responses.push({ sessions: [{ session: { id: "1" } }], nextCursor: "1" }, { sessions: [{ session: { id: "3" } }] })
  expect(await f.client.sessions("team", "remote7")).toEqual([{ session: { id: "1" } }, { session: { id: "3" } }])
  await expectRequest(f.fetch, 2, "https://fleet.example/api/teams/team/machines/remote7/sessions?after=1&limit=200&sidebar=true")
})

test.each([null, undefined])("opens a machine before capabilities are reported and adopts later reports: %j", async capabilities => {
  const f = setup()
  const machine = { id: "remote7", teamId: "team", name: "Remote", originId: "origin", localMachineId: "1", capabilities, online: true, lastSeenAt: null }
  const reported = { ...machine, capabilities: { mux: MUX_PROFILE, muxServer: MUX_PROFILE, desktop: true, platform: "linux" } }
  f.responses.push([machine], [machine], [reported], [reported], [machine])
  const [initial] = await f.client.machines("team")
  expect(initial).toEqual({ ...machine, capabilities: {} })
  const remote = remoteMachineClient({ platform: "web" } as DeskfleetDesktopApi, f.client, initial!)
  try {
    expect(remote.api.agent.connectChannel).toBeUndefined()
    expect(remote.api.terminal.multiplexed).toBe(false)
    expect(await remote.api.desktop.target()).toEqual({ id: machine.id, name: machine.name, online: true, desktop: false })

    const [updated] = await f.client.machines("team")
    expect(updated).toEqual(reported)
    remote.updateMachine(updated!)
    expect(remote.api.agent.connectChannel).toBeTypeOf("function")
    expect(remote.api.terminal.multiplexed).toBe(true)
    expect(await remote.api.desktop.target()).toEqual({ id: machine.id, name: machine.name, online: true, desktop: true, platform: "linux" })

    const [unreported] = await f.client.machines("team")
    remote.updateMachine(unreported!)
    expect(remote.api.agent.connectChannel).toBeUndefined()
    expect(remote.api.terminal.multiplexed).toBe(false)
  } finally { remote.dispose() }
})

test.each([null, { desktop: true, platform: "linux" }])("normalizes enrollment and rename responses without losing machine data: %j", async capabilities => {
  const f = setup()
  const machine = { id: "remote7", teamId: "team", name: "Remote", originId: "origin", localMachineId: "1", capabilities, online: false, lastSeenAt: null }
  const renamed = { ...machine, name: "Renamed" }
  f.responses.push({ machine, token: "machine-token" }, renamed)
  expect(await f.client.enrollHeadless("team", { name: machine.name, originId: machine.originId, localMachineId: machine.localMachineId, identityToken: "identity-token" })).toEqual({
    machine: { ...machine, capabilities: capabilities ?? {} }, token: "machine-token",
  })
  expect(await f.client.renameMachine("team", machine.id, renamed.name)).toEqual({ ...renamed, capabilities: capabilities ?? {} })
})

test("deletes a Team through its encoded identifier", async () => {
  const f = setup()
  f.responses.push({})
  await f.client.deleteTeam("team/1")
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team%2F1", { method: "DELETE" })
})

test("loads team AI usage and day details with explicit timezone and encoded team identity", async () => {
  const f = setup()
  const summary = { period: "30d", timeZone: "Asia/Shanghai", totals: { totalTokens: 123 } }
  const details = { date: "2026-10-28", timeZone: "Asia/Shanghai", sessions: [], truncated: false }
  f.responses.push(summary, details)
  expect(await f.client.aiUsage("team/1", { period: "30d", timeZone: "Asia/Shanghai" })).toEqual(summary)
  expect(await f.client.aiUsageSessions("team/1", { date: "2026-10-28", timeZone: "Asia/Shanghai" })).toEqual(details)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team%2F1/ai-usage?period=30d&timeZone=Asia%2FShanghai", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/teams/team%2F1/ai-usage/sessions?date=2026-10-28&timeZone=Asia%2FShanghai", { method: "GET" })
})

test("loads a targeted Session summary using the indexed collection filter", async () => {
  const f = setup()
  const summary = { session: { id: "7", title: "Task" }, turns: [], permissions: [], elicitations: [] }
  f.responses.push({ sessions: [summary] })
  expect(await f.client.sessions("team", "remote/7", "7")).toEqual([summary])
  expect(f.fetch).toHaveBeenCalledOnce()
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team/machines/remote%2F7/sessions?after=0&limit=200&sidebar=true&sessionId=7")
})

test("offline viewers distinguish checkpoint tails, body pages and unprojected journal reads", async () => {
  const f = setup()
  const reply = { events: [], lastEventSeq: "90" }
  f.responses.push(reply, reply, reply)
  const base = "https://fleet.example/api/teams/team/machines/remote/sessions/7/events?"
  await f.client.events("team", "remote", "7", "2", 88, false, 0, true)
  await f.client.events("team", "remote", "7", "89", 1, false, 3)
  await f.client.events("team", "remote", "7", "2", 88)
  await expectRequest(f.fetch, 1, base + "after=2&limit=88&contentPage=0&tail=true")
  await expectRequest(f.fetch, 2, base + "after=89&limit=1&contentPage=3")
  await expectRequest(f.fetch, 3, base + "after=2&limit=88")
})

test("searches a Team with encoded literal text and retains paging and Machine scope", async () => {
  const f = setup()
  const page = { results: [{ kind: "chat", machineId: "2", resourceId: "1", entryId: "message-3" }], nextCursor: "next/+" }
  f.responses.push(page, { tasks: [], lastObservedAt: null })
  expect(await f.client.search("team/1", { q: "中文 foo_%", kind: "chat", cursor: "next/+", limit: 20 })).toEqual(page)
  expect(await f.client.scheduleSnapshot("team", "machine/2")).toEqual({ tasks: [], lastObservedAt: null })
  await expectRequest(f.fetch, 1,
    "https://fleet.example/api/teams/team%2F1/search?q=%E4%B8%AD%E6%96%87+foo_%25&kind=chat&cursor=next%2F%2B&limit=20",
    { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/teams/team/machines/machine%2F2/schedules", { method: "GET" })
})

test("search failure diagnostics omit query text and resource identities", async () => {
  const f = setup()
  f.fetch.mockRejectedValue(new TypeError("fetch failed"))
  const error = await f.client.search("private-team", { q: "private conversation" }).catch(error => error)
  const serialized = serializeCentralRequestError(error)
  expect(serialized?.diagnostics.route).toBe("/api/teams/:teamId/search")
  expect(JSON.stringify(serialized)).not.toContain("private conversation")
  expect(JSON.stringify(serialized)).not.toContain("private-team")
  expect(f.fetch).toHaveBeenCalledTimes(3)
})

test("ordinary reads retry transient network and server failures through the shared transport", async () => {
  const f = setup()
  const teams = [{ id: "team", name: "Team" }]
  f.fetch.mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
  f.responses.push(teams)
  expect(await f.client.teams()).toEqual(teams)
  expect(f.fetch).toHaveBeenCalledTimes(3)
  for (let index = 1; index <= 3; index++) await expectRequest(f.fetch, index, "https://fleet.example/api/teams", { method: "GET" })
})

test("requests one administration Team page with its search filter and cursor", async () => {
  const f = setup()
  const page = { teams: [{ id: "first", name: "Design team", owner: { id: "ada", name: "Ada", email: "ada@example.test" } }], nextCursor: "team/a?b" }
  f.responses.push(page)
  expect(await f.client.billingTeams({ cursor: "team/prev", limit: 20, search: " design team " })).toEqual(page)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/teams?limit=20&search=design+team&cursor=team%2Fprev")
})

test("creates an account through the administration route", async () => {
  const f = setup()
  const account = { id: "user-new", name: "New User", email: "newuser@example.test", disabled: false }
  f.responses.push(account)
  expect(await f.client.createUser({ name: "New User", email: "newuser@example.test", password: "a-very-long-test-password" })).toEqual(account)
  const request = await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/users", { method: "POST" })
  expect(JSON.parse((await requestBodies.get(request))!)).toEqual({ name: "New User", email: "newuser@example.test", password: "a-very-long-test-password" })
})

test("lists and reviews account deletion requests", async () => {
  const f = setup()
  const page = { requests: [{ id: "10", reason: "Moving on", status: "pending", requestedAt: "2026-11-08T00:00:00.000Z", user: { id: "user-2", name: "Grace", email: "grace@example.test" } }], nextCursor: "10" }
  f.responses.push(page, {})
  expect(await f.client.deletionRequests({ limit: 20, cursor: "9" })).toEqual(page)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/account-deletion-requests?limit=20&cursor=9")
  await f.client.reviewDeletionRequest("10", true, "Account verified")
  const request = await expectRequest(f.fetch, 2, "https://fleet.example/api/admin/account-deletion-requests/10/review", { method: "POST" })
  expect(JSON.parse((await requestBodies.get(request))!)).toEqual({ approve: true, note: "Account verified" })
})

test("reports API errors and falls back to HTTP status for non-JSON failures", async () => {
  const f = setup()
  f.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { code: "machine_offline", message: "target machine is unavailable" } }), { status: 503 }))
  await expect(f.client.catalog("team", "remote7")).rejects.toMatchObject({ status: 503, message: "target machine is unavailable", diagnostics: { apiErrorCode: "machine_offline" } })
  f.fetch.mockImplementation(async () => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }))
  await expect(f.client.catalog("team", "remote7")).rejects.toMatchObject({ status: 502, message: "Bad Gateway" })
})

test("HTTP response codes are allowlisted before crossing the diagnostic boundary", async () => {
  const f = setup()
  for (const code of ["machine_busy", "daemon_timeout", "daemon_error", "turn_service_unavailable", "invalid_credentials", "private-token"] as const) {
    f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code, message: "request failed" } }), { status: 503 }))
    const failure = await f.client.rpc("team", "machine", "terminalList", {}).catch(error => error)
    if (!(failure instanceof HttpError)) throw failure
    expect(failure.code).toBe(code)
    expect(serializeCentralRequestError(failure)?.diagnostics.apiErrorCode).toBe(code === "private-token" ? undefined : code)
    expect(JSON.stringify(serializeCentralRequestError(failure))).not.toContain("private-token")
  }
})

test("fetch failures retain request context and a caller stack before Electron serialization", async () => {
  const f = setup()
  const cause = new TypeError("fetch failed", { cause: Object.assign(new Error("private backend refused"), { code: "ECONNREFUSED" }) })
  cause.stack = "TypeError: fetch failed"
  f.fetch.mockRejectedValueOnce(cause)
  const failure = await f.client.rpc("team", "private-machine", "_deskfleet/agent/configuration", { provider: "private-provider", model: "private-model" }).catch(error => error)
  expect(failure).toBeInstanceOf(CentralRequestError)
  if (!(failure instanceof CentralRequestError)) throw failure
  expect(failure).toMatchObject({ name: "TypeError", message: "fetch failed", cause })
  expect(failure.stack).toContain("http-central.ts")
  expect(failure.stack).toContain("rpc")
  expect(failure.diagnostics).toEqual({
    method: "POST", route: "/api/teams/:teamId/machines/:machineId/rpc", rpcMethod: "_deskfleet/agent/configuration", elapsedMs: expect.any(Number),
    causes: [{ name: "TypeError" }, { name: "Error", code: "ECONNREFUSED" }],
    kind: "network", transport: "node_fetch", phase: "fetch",
  })
  const serialized = JSON.stringify(serializeCentralRequestError(failure))
  for (const secret of ["private-machine", "private-provider", "private-model", "application-token", "fleet.example", "private backend"]) expect(serialized).not.toContain(secret)
  expect(f.fetch).toHaveBeenCalledOnce()
})

test("HTTP errors keep their status and code instead of becoming fetch failures", async () => {
  const f = setup()
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "operation_failed", message: "fetch failed" } }), { status: 502 }))
  const failure = await f.client.rpc("team", "machine", "_deskfleet/agent/configuration", { provider: "fixture" }).catch(error => error)
  expect(failure).toBeInstanceOf(HttpError)
  expect(failure).toMatchObject({ name: "Error", message: "fetch failed", status: 502, code: "operation_failed" })
  expect(serializeCentralRequestError(failure)).toMatchObject({ diagnostics: {
    kind: "http", phase: "response_body", status: 502, route: "/api/teams/:teamId/machines/:machineId/rpc", rpcMethod: "_deskfleet/agent/configuration",
  } })
})

test("response decoding and interrupted bodies retain the request and response status", async () => {
  const f = setup()
  f.fetch.mockResolvedValueOnce(new Response("<html>private upstream error</html>"))
  const decoded = await f.client.teams().catch(error => error)
  expect(decoded.diagnostics).toMatchObject({ kind: "decode", phase: "response_body", status: 200, route: "/api/teams", causes: [{ name: "SyntaxError" }] })
  const cause = Object.assign(new Error("private connection closed"), { code: "UND_ERR_SOCKET" })
  f.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(cause) } })))
  const interrupted = await f.client.teams().catch(error => error)
  expect(interrupted.diagnostics).toMatchObject({ kind: "network", phase: "response_body", status: 200, causes: [{ code: "UND_ERR_SOCKET" }] })
  expect(interrupted.cause).toBe(cause)
  expect(f.fetch).toHaveBeenCalledTimes(2)
})

test.each([['AbortError', 'cancelled'], ['TimeoutError', 'timeout']] as const)("distinguishes caller %s from transport failures", async (name, kind) => {
  const f = setup()
  const stop = new AbortController()
  stop.abort(new DOMException("private cancellation reason", name))
  f.fetch.mockRejectedValueOnce(stop.signal.reason)
  const error = await f.client.request("GET", "/api/me", undefined, stop.signal).catch(error => error)
  if (!(error instanceof CentralRequestError)) throw error
  expect(error.diagnostics).toMatchObject({ kind, phase: "fetch", route: "/api/me" })
})

test("HTTP errors preserve supported desktop recovery reasons", async () => {
  const f = setup()
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "daemon_error", message: "desktop control needs Accessibility permission on the remote Mac", reason: "accessibility" } }), { status: 422 }))
  await expect(f.client.startPeer("peer", { displayId: 0, control: true })).rejects.toMatchObject({ status: 422, reason: "accessibility" })
})

test("transfers Team ownership with the encoded Team ID and selected member", async () => {
  const f = setup()
  await f.client.transferOwnership("team/1", "member-2")
  expect(f.fetch).toHaveBeenCalledOnce()
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team%2F1/ownership", { method: "POST", body: JSON.stringify({ userId: "member-2" }) })
})

test("signing out notifies account-owned connections and retains the configured backend", async () => {
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  await f.client.logout()
  expect(await f.client.status()).toEqual({ serverUrl: "https://fleet.example", siteAdmin: false, user: undefined })
  expect(f.sockets[0]!.close).toHaveBeenCalledOnce()
  expect(events).toHaveBeenCalledExactlyOnceWith({ type: "accountChanged" })
  expect(f.persist).toHaveBeenCalledExactlyOnceWith({ serverUrl: "https://fleet.example" })
})

test("subscribeAccount adopts external sign-in and sign-out across sibling WebViews without re-persisting", async () => {
  let emitAccount: ((account: { serverUrl: string; token?: string; user?: { id: string; name: string } }) => void) | undefined
  const unsubscribe = vi.fn()
  const sockets: Socket[] = []
  const persist = vi.fn(async () => {})
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    captureBody(input)
    return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  })
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example" },
    cookieAuth: false,
    persist,
    authorize: async () => {},
    subscribeAccount: listener => { emitAccount = listener; return unsubscribe },
    fetch,
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket },
  })
  clients.push(client)
  const events = vi.fn()
  client.onEvent(events)

  emitAccount!({ serverUrl: "https://fleet.example", token: "sibling-token", user: { id: "u1", name: "Ada" } })
  await Promise.resolve()
  expect(events).toHaveBeenCalledExactlyOnceWith({ type: "accountChanged" })
  expect(sockets).toHaveLength(1)
  expect(persist).not.toHaveBeenCalled()
  await client.status()
  await expectRequest(fetch, 1, "https://fleet.example/api/me", { headers: { Authorization: "Bearer sibling-token" } })

  emitAccount!({ serverUrl: "https://fleet.example" })
  await Promise.resolve()
  expect(sockets[0]!.close).toHaveBeenCalledOnce()
  expect(events).toHaveBeenCalledTimes(2)
  expect(await client.status()).toEqual({ serverUrl: "https://fleet.example", siteAdmin: false, user: undefined })

  await client.dispose()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("a status response from before logout cannot restore the account or site administrator flag", async () => {
  const f = setup()
  const delayed = Promise.withResolvers<Response>()
  f.fetch.mockReturnValueOnce(delayed.promise)
  const previous = f.client.status()
  await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledOnce())
  await f.client.logout()
  delayed.resolve(Response.json({ user: { id: "old", name: "Former account" }, siteAdmin: true }))
  expect(await previous).toEqual({ serverUrl: "https://fleet.example", user: undefined, siteAdmin: false })
  expect(f.persist).toHaveBeenCalledExactlyOnceWith({ serverUrl: "https://fleet.example" })
  expect(f.sockets).toHaveLength(0)
  expect(await f.client.status()).toEqual({ serverUrl: "https://fleet.example", user: undefined, siteAdmin: false })
})

test("a late unauthorized status and open callback cannot affect the replacement login", async () => {
  const f = setup()
  f.client.onEvent(() => {})
  const oldSocket = f.sockets[0]!
  const delayed = Promise.withResolvers<Response>()
  f.fetch.mockReturnValueOnce(delayed.promise)
  const previous = f.client.status()
  await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledOnce())
  const user = { id: "new", name: "New account" }
  f.responses.push({ token: "replacement", user })
  const stored = Promise.withResolvers<void>()
  f.persist.mockReturnValueOnce(stored.promise)
  const replacement = f.client.exchange("code", "verifier")
  await vi.waitFor(() => expect(f.persist).toHaveBeenCalledOnce())
  delayed.resolve(new Response("{}", { status: 401 }))
  // Let the expired read settle while the replacement credential is still being stored.
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(f.persist).toHaveBeenCalledTimes(1)
  stored.resolve()
  await replacement
  oldSocket.onopen?.()
  expect(oldSocket.send).not.toHaveBeenCalled()
  expect((await previous).user).toEqual(user)
  expect(f.sockets[1]!.close).not.toHaveBeenCalled()
  expect(f.persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ token: "replacement" }))
  f.responses.push([])
  await f.client.teams()
  await expectRequest(f.fetch, 3, "https://fleet.example/api/teams", { headers: { Authorization: "Bearer replacement" } })
})

test.each(["logout", "expired status"] as const)("a new exchange persists after an older %s has started clearing credentials", async action => {
  const f = setup()
  const stored = Promise.withResolvers<void>()
  f.persist.mockReturnValueOnce(stored.promise)
  f.fetch.mockResolvedValueOnce(action === "logout" ? new Response(null, { status: 204 }) : new Response("{}", { status: 401 }))
  const clearing = action === "logout" ? f.client.logout() : f.client.status()
  await vi.waitFor(() => expect(f.persist).toHaveBeenCalledWith({ serverUrl: "https://fleet.example" }))

  const response = Promise.withResolvers<Response>()
  f.fetch.mockReturnValueOnce(response.promise)
  const replacement = f.client.exchange("code", "verifier")
  stored.resolve()
  await clearing
  const user = { id: "new", name: "New account" }
  response.resolve(Response.json({ token: "replacement", user }))
  await replacement

  expect(f.persist).toHaveBeenLastCalledWith({ serverUrl: "https://fleet.example", token: "replacement", user })
  f.responses.push([])
  await f.client.teams()
  await expectRequest(f.fetch, 3, "https://fleet.example/api/teams", { headers: { Authorization: "Bearer replacement" } })
})

test("an exchange superseded by a later logout rejects and leaves the client signed out", async () => {
  const f = setup()
  const response = Promise.withResolvers<Response>()
  f.fetch.mockReturnValueOnce(response.promise)
  const replacement = f.client.exchange("code", "verifier")
  await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledOnce())
  await f.client.logout()
  response.resolve(Response.json({ token: "replacement", user: { id: "new", name: "New account" } }))
  await expect(replacement).rejects.toThrow()
  expect(f.persist).toHaveBeenCalledExactlyOnceWith({ serverUrl: "https://fleet.example" })
  expect((await f.client.status()).user).toBeUndefined()
})

test.each(["active", "disposed"] as const)("logout during a replacement credential write revokes the newly persisted bearer when %s", async lifetime => {
  const f = setup()
  const events = vi.fn()
  f.client.onEvent(events)
  const user = { id: "new", name: "New account" }
  const stored = Promise.withResolvers<void>()
  f.persist.mockReturnValueOnce(stored.promise)
  f.responses.push({ token: "replacement", user })
  const replacement = f.client.exchange("code", "verifier")
  await vi.waitFor(() => expect(f.persist).toHaveBeenCalledWith({ serverUrl: "https://fleet.example", token: "replacement", user }))

  const logout = f.client.logout()
  const results = Promise.allSettled([replacement, logout])
  if (lifetime === "disposed") {
    const cleared = Promise.withResolvers<void>()
    f.persist.mockReturnValueOnce(cleared.promise)
    const onDisposed = vi.fn()
    const disposal = f.client.dispose().then(onDisposed)
    stored.resolve()
    try {
      await vi.waitFor(() => expect(f.persist).toHaveBeenLastCalledWith({ serverUrl: "https://fleet.example" }))
      expect(onDisposed).not.toHaveBeenCalled()
    } finally {
      cleared.resolve()
    }
    await disposal
    expect(onDisposed).toHaveBeenCalledOnce()
  } else {
    stored.resolve()
  }
  const [exchangeResult, logoutResult] = await results
  expect.soft(f.persist).toHaveBeenLastCalledWith({ serverUrl: "https://fleet.example" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/auth/logout", { method: "POST", headers: { Authorization: "Bearer replacement" } })
  expect(logoutResult.status).toBe("fulfilled")
  expect(exchangeResult).toMatchObject({ status: "rejected", reason: { name: "AbortError" } })
  if (lifetime === "disposed") {
    expect(f.sockets).toHaveLength(1)
    expect(f.sockets[0]!.close).toHaveBeenCalledOnce()
    expect(events).not.toHaveBeenCalled()
  } else {
    expect((await f.client.status()).user).toBeUndefined()
  }
})

test("an expired account notifies connections after clearing saved credentials", async () => {
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  f.fetch.mockResolvedValueOnce(new Response("{}", { status: 401 }))
  expect(await f.client.status()).toEqual({ serverUrl: "https://fleet.example", siteAdmin: false, user: undefined })
  expect(f.persist).toHaveBeenCalledWith({ serverUrl: "https://fleet.example" })
  expect(f.sockets[0]!.close).toHaveBeenCalledOnce()
  expect(events).toHaveBeenCalledExactlyOnceWith({ type: "accountChanged" })
})

test("site administrator capabilities are refreshed from the server without persisting them", async () => {
  const f = setup()
  f.responses.push({ user: { id: "u1", name: "Ada" }, siteAdmin: true }, { user: { id: "u1", name: "Ada" }, siteAdmin: false })
  expect((await f.client.status()).siteAdmin).toBe(true)
  expect((await f.client.status()).siteAdmin).toBe(false)
  expect(f.persist).not.toHaveBeenCalled()
})

test("loads public settings and saves site settings through the admin endpoint", async () => {
  const f = setup()
  const settings = { siteName: "Studio fleet", announcement: "News", allowTeamCreation: false, termsOfServiceUrl: "https://example.test/terms", privacyTermsUrl: "https://example.test/privacy", telemetryEnabled: false }
  f.responses.push(settings, settings, settings, {})
  expect(await f.client.site()).toEqual(settings)
  expect(await f.client.siteSettings()).toEqual(settings)
  expect(await f.client.updateSiteSettings(settings)).toEqual(settings)
  await f.client.updateTelemetryConsent({ consented: true, attribution: { gclid: "gclid-1", gaClientId: "cid-1" } })
  await expectRequest(f.fetch, 1, "https://fleet.example/api/site", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/admin/site-settings", { method: "GET" })
  await expectRequest(f.fetch, 3, "https://fleet.example/api/admin/site-settings", { method: "PATCH", body: JSON.stringify(settings) })
  await expectRequest(f.fetch, 4, "https://fleet.example/api/me/telemetry-consent", { method: "PUT", body: JSON.stringify({ consented: true, attribution: { gclid: "gclid-1", gaClientId: "cid-1" } }) })
})


test("loads, replaces, and clears the ordered TURN URL list through its admin endpoint", async () => {
  const f = setup()
  const settings = { urls: ["turn:second.example:3478?transport=udp", "turns:first.example:5349?transport=tcp"], allowTeamServers: true }
  const cleared = { urls: [], allowTeamServers: false }
  f.responses.push(settings, settings, cleared)
  expect(await f.client.turnSettings()).toEqual(settings)
  expect(await f.client.updateTurnSettings(settings)).toEqual(settings)
  expect(await f.client.updateTurnSettings(cleared)).toEqual(cleared)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/turn-settings", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/admin/turn-settings", { method: "PATCH", body: JSON.stringify(settings) })
  await expectRequest(f.fetch, 3, "https://fleet.example/api/admin/turn-settings", { method: "PATCH", body: JSON.stringify(cleared) })
})

test("reads and writes a Team's TURN server through its Team endpoint", async () => {
  const f = setup()
  const settings = { availability: "available" as const, urls: ["turn:relay.example:3478"], secretConfigured: true }
  f.responses.push(settings, settings)
  expect(await f.client.teamTurnSettings("team/1")).toEqual(settings)
  expect(await f.client.updateTeamTurnSettings("team/1", { urls: settings.urls, secret: "north-secret" })).toEqual(settings)
  await expectRequest(f.fetch, 1, "https://fleet.example/api/teams/team%2F1/turn-settings", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/teams/team%2F1/turn-settings", { method: "PATCH", body: JSON.stringify({ urls: settings.urls, secret: "north-secret" }) })
})

test("manages Cloudflare TURN through its private endpoint without sending preserved tokens", async () => {
  const f = setup()
  const settings = { enabled: true, accountId: "account", keyId: "turn-key", apiTokenConfigured: true, analyticsTokenConfigured: true }
  const update = { enabled: true, accountId: "account", keyId: "turn-key", apiToken: "turn-token", analyticsToken: "analytics-token" }
  const disabled = { enabled: false, accountId: "account", keyId: "turn-key" }
  f.responses.push(settings, settings, { ...settings, enabled: false })
  expect(await f.client.cloudflareTurnSettings()).toEqual(settings)
  expect(await f.client.updateCloudflareTurnSettings(update)).toEqual(settings)
  expect(await f.client.updateCloudflareTurnSettings(disabled)).toEqual({ ...settings, enabled: false })
  await expectRequest(f.fetch, 1, "https://fleet.example/api/admin/cloudflare-turn-settings", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/admin/cloudflare-turn-settings", { method: "PATCH", body: JSON.stringify(update) })
  await expectRequest(f.fetch, 3, "https://fleet.example/api/admin/cloudflare-turn-settings", { method: "PATCH", body: JSON.stringify(disabled) })
})

test("browser requests use cookie authentication and CSRF, with no bearer WebSocket frame", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, csrfToken: "csrf-token", siteAdmin: false }), { status: 200 }))
  const socket = new Socket()
  const persist = vi.fn(async () => {})
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example" }, cookieAuth: true, persist, authorize: async () => {}, fetch: fetch as typeof globalThis.fetch, socket: () => socket as unknown as WebSocket })
  clients.push(client)
  const listener = vi.fn()
  client.onEvent(listener)
  await client.status()
  expect(listener).not.toHaveBeenCalledWith({ type: "accountChanged" })
  socket.onopen!()
  expect(socket.send).not.toHaveBeenCalled()
  await client.createTeam("Team")
  await expectRequest(fetch, fetch.mock.calls.length, "https://fleet.example/api/teams", { credentials: "include", headers: { Accept: "application/json", "X-CSRF-Token": "csrf-token", "Content-Type": "application/json" } })
  expect(persist).not.toHaveBeenCalled()
})

test("browser public mutations obtain a CSRF token before posting", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ csrfToken: "first-csrf" }), { status: 200 }))
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example" }, cookieAuth: true, persist: async () => {}, authorize: async () => {}, fetch: fetch as typeof globalThis.fetch })
  clients.push(client)
  await client.request("POST", "/api/auth/register", { email: "ada@example.test" })
  expect(fetch.mock.calls.map(([input]) => (input as Request).url)).toEqual(["https://fleet.example/api/auth/config", "https://fleet.example/api/auth/register"])
  expect((fetch.mock.calls[1]![0] as Request).headers.get("X-CSRF-Token")).toBe("first-csrf")
})

test("failed browser logout keeps the authenticated connection until its cookie is revoked", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, csrfToken: "csrf" }), { status: 200 }))
  const socket = new Socket()
  const persist = vi.fn(async () => {})
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example" }, cookieAuth: true, persist, authorize: async () => {}, fetch, socket: () => socket as unknown as WebSocket })
  clients.push(client)
  const events = vi.fn(); client.onEvent(events)
  await client.status()
  fetch.mockRejectedValueOnce(new Error("Network unavailable"))
  await expect(client.logout()).rejects.toThrow("Network unavailable")
  expect(persist).not.toHaveBeenCalled()
  expect(socket.close).not.toHaveBeenCalled()
  expect(events).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
  await client.logout()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(events).toHaveBeenCalledExactlyOnceWith({ type: "accountChanged" })
})

test("GitHub App settings use account-owned routes and authorize through the browser account confirmation", async () => {
  const settings = { configured: true, manageUrl: "https://github.com/apps/deskfleet/installations/new", authorized: false, login: null, actAsYou: false }
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const { url } = captureBody(input)
    const body = url.endsWith("/api/auth/config") ? { webUrl: "https://app.example" }
      : url.endsWith("/api/me") ? { user: { id: "user/1", name: "Ada" } } : settings
    return new Response(JSON.stringify(body), { status: 200 })
  })
  const openExternal = vi.fn(async () => {})
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "secret" }, persist: async () => {}, authorize: async () => {}, fetch: fetch as typeof globalThis.fetch, openExternal, socket: () => new Socket() as unknown as WebSocket })
  clients.push(client)
  expect(await client.githubSettings()).toEqual(settings)
  await client.manageGithub()
  expect(openExternal).toHaveBeenLastCalledWith(settings.manageUrl)
  await client.authorizeGithubApp()
  expect(openExternal).toHaveBeenLastCalledWith("https://app.example/auth/github-app?user=user%2F1")
  await client.setGithubActAsYou(true)
  await expectRequest(fetch, fetch.mock.calls.length, "https://fleet.example/api/integrations/github", { method: "PATCH", body: JSON.stringify({ actAsYou: true }) })
  expect(fetch.mock.calls.some(([input]) => (input as Request).url.includes("authorization/start"))).toBe(false)
})

test("reads and replaces the signed-in user's prompt snippets", async () => {
  const snippets = [{ id: "one", command: "review", description: "Review", content: "Review the change." }]
  const snapshot = { snippets, revision: 2, updatedAt: "2026-12-19T00:00:00.000Z" }
  const f = setup()
  f.responses.push(snapshot, { ...snapshot, revision: 3 })
  expect(await f.client.promptSnippets()).toEqual(snapshot)
  expect(await f.client.updatePromptSnippets(snippets, 2)).toEqual({ ...snapshot, revision: 3 })
  await expectRequest(f.fetch, 1, "https://fleet.example/api/me/prompt-snippets", { method: "GET" })
  await expectRequest(f.fetch, 2, "https://fleet.example/api/me/prompt-snippets", { method: "PUT", body: JSON.stringify({ snippets, expectedRevision: 2 }) })
})

test("GitHub pull-request lookup keeps fork identity and branch punctuation in query values", async () => {
  const pullRequest = { number: 78, title: "Show PR status", url: "https://github.com/upstream/deskfleet/pull/78", state: "open" }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ pullRequest })))
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "secret" }, persist: async () => {}, authorize: async () => {}, fetch })
  clients.push(client)
  expect(await client.githubPullRequest({ owner: "upstream", repo: "deskfleet", headOwner: "contributor", branch: "feat/status&checks#78" })).toEqual({ pullRequest })
  await expectRequest(fetch, 1, "https://fleet.example/api/integrations/github/pull-request?owner=upstream&repo=deskfleet&branch=feat%2Fstatus%26checks%2378&headOwner=contributor", { method: "GET", headers: { Accept: "application/json", Authorization: "Bearer secret" } })
})

test("replaces a silent signaling socket instead of waiting for a close event", async () => {
  vi.useFakeTimers()
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  expect(events.mock.calls.map(([event]) => event)).toEqual([{ type: "connection", connected: true }])
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  // Liveness traffic is not a client event, and it clears the heartbeat probe.
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  expect(events).toHaveBeenCalledTimes(1)
  // The next heartbeat ping that goes unanswered replaces the socket after the probe budget.
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(events.mock.calls.map(([event]) => event)).toEqual([
    { type: "connection", connected: true }, { type: "connection", connected: false },
  ])
  // A missed probe replaces immediately; the next timer tick opens the replacement.
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets).toHaveLength(2)
})

test("a delayed heartbeat pong within the probe budget keeps the socket", async () => {
  vi.useFakeTimers()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(9_000)
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  expect(f.sockets).toHaveLength(1)
})

test("a half-open fault just before a heartbeat tick replaces after the probe budget", async () => {
  vi.useFakeTimers()
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  f.sockets[0]!.send.mockClear()
  // Silence begins just before the first heartbeat; the ping itself never returns.
  await vi.advanceTimersByTimeAsync(19_999)
  expect(f.sockets[0]!.send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(events).toHaveBeenLastCalledWith({ type: "connection", connected: false })
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets).toHaveLength(2)
})

test("a half-open fault just after a heartbeat tick waits for the next probe", async () => {
  vi.useFakeTimers()
  const f = setup(); const events = vi.fn()
  f.client.onEvent(events)
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  // Silence begins immediately after a successful round trip.
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(9_999)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(events).toHaveBeenLastCalledWith({ type: "connection", connected: false })
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets).toHaveLength(2)
})

test("a backgrounded native WebView does not replace a socket from a heartbeat probe", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  page.documentTarget.visibilityState = "visible"
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  page.windowTarget.dispatchEvent(new Event(APP_BACKGROUND_EVENT))
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  expect(f.sockets).toHaveLength(1)
})

test("an unfocused desktop host still replaces a silent signaling socket", async () => {
  vi.useFakeTimers()
  vi.unstubAllGlobals()
  const sockets: Socket[] = []
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "desktop-token" },
    isForeground: () => false,
    persist: async () => {},
    authorize: async () => {},
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket },
  })
  clients.push(client)
  client.onEvent(vi.fn())
  sockets[0]!.onopen!()
  sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(10)
  expect(sockets).toHaveLength(2)
})

test("a suspended desktop host does not replace a socket from a heartbeat probe", async () => {
  vi.useFakeTimers()
  vi.unstubAllGlobals()
  let suspended = false
  const sockets: Socket[] = []
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "desktop-token" },
    isForeground: () => !suspended,
    isSuspended: () => suspended,
    persist: async () => {},
    authorize: async () => {},
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket },
  })
  clients.push(client)
  client.onEvent(vi.fn())
  sockets[0]!.onopen!()
  sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  suspended = true
  await vi.advanceTimersByTimeAsync(20_000)
  expect(sockets[0]!.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(sockets[0]!.close).not.toHaveBeenCalled()
  expect(sockets).toHaveLength(1)
})

test("a probe started before suspend does not replace the socket while suspended", async () => {
  vi.useFakeTimers()
  vi.unstubAllGlobals()
  let suspended = false
  const sockets: Socket[] = []
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "desktop-token" },
    isForeground: () => !suspended,
    isSuspended: () => suspended,
    persist: async () => {},
    authorize: async () => {},
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket },
  })
  clients.push(client)
  client.onEvent(vi.fn())
  sockets[0]!.onopen!()
  sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  suspended = true
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets[0]!.close).not.toHaveBeenCalled()
  expect(sockets).toHaveLength(1)
  suspended = false
  client.wake()
  expect(sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(sockets[0]!.close).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(10)
  expect(sockets).toHaveLength(2)
})

test("wake restarts a fresh probe budget over an in-flight heartbeat probe", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  f.sockets[0]!.send.mockClear()
  // Nine seconds into the heartbeat probe, resume must not inherit the remaining 1s.
  await vi.advanceTimersByTimeAsync(9_000)
  page.windowTarget.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(5_001)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets).toHaveLength(2)
})

test("heartbeat never sends while the upgrade is still connecting", async () => {
  vi.useFakeTimers()
  const f = setup()
  f.client.onEvent(vi.fn())
  // A hung upgrade: send() would throw InvalidStateError on every heartbeat tick.
  f.sockets[0]!.readyState = 0
  await vi.advanceTimersByTimeAsync(80_000)
  expect(f.sockets[0]!.send).not.toHaveBeenCalled()
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
})

test("an online event reconnects without waiting for the backoff delay", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onclose!({ code: 1006 })
  page.windowTarget.dispatchEvent(new Event("online"))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.sockets).toHaveLength(2)
})

test("a recovered network keeps an open socket that answers its probe", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  page.windowTarget.dispatchEvent(new Event("online"))
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  await vi.advanceTimersByTimeAsync(8_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  expect(f.sockets).toHaveLength(1)
})

test("a recovered network replaces an open socket that misses its probe", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  page.windowTarget.dispatchEvent(new Event("online"))
  await vi.advanceTimersByTimeAsync(10_001)
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(f.sockets).toHaveLength(2)
})

test("returning to a suspended page replaces a silent signaling socket immediately", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  page.documentTarget.visibilityState = "hidden"
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(120_000)
  // Hidden pages skip liveness traffic instead of tearing down a live upgrade.
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()

  page.documentTarget.visibilityState = "visible"
  page.documentTarget.dispatchEvent(new Event("visibilitychange"))
  await vi.advanceTimersByTimeAsync(1)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(f.sockets).toHaveLength(2)
})

test("a native foreground event probes an open socket while the page stays visible", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  page.documentTarget.visibilityState = "visible"
  page.windowTarget.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
  expect(f.sockets[0]!.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10_001)
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(f.sockets).toHaveLength(2)
})

test("a native foreground event replaces an idle socket without a visibility event", async () => {
  vi.useFakeTimers()
  const page = pageGlobals()
  page.documentTarget.visibilityState = "hidden"
  const f = setup()
  f.client.onEvent(vi.fn())
  f.sockets[0]!.onopen!()
  f.sockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  await vi.advanceTimersByTimeAsync(120_000)
  expect(f.sockets[0]!.close).not.toHaveBeenCalled()

  page.windowTarget.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
  await vi.advanceTimersByTimeAsync(1)
  expect(f.sockets[0]!.close).toHaveBeenCalledTimes(1)
  expect(f.sockets).toHaveLength(2)
})

test("proactively renews an aged session via POST /api/auth/sessions/renew while visible and avoids redundant calls", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"))
  const page = pageGlobals()
  const dayMs = 24 * 60 * 60 * 1000
  const agedExpiry = new Date(Date.now() + 28 * dayMs).toISOString()
  const renewedExpiry = new Date(Date.now() + 30 * dayMs).toISOString()

  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const req = captureBody(input)
    if (req.url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false, csrfToken: "csrf-token", expiresAt: agedExpiry }), { status: 200 })
    }
    if (req.url.endsWith("/api/auth/sessions/renew")) {
      return new Response(JSON.stringify({ sessionId: "s1", expiresAt: renewedExpiry, csrfToken: "csrf-renewed" }), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  })
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example" },
    cookieAuth: true,
    persist: async () => {},
    authorize: async () => {},
    fetch,
    socket: () => new Socket() as unknown as WebSocket,
  })
  clients.push(client)

  // Hidden tabs do not silently renew.
  page.documentTarget.visibilityState = "hidden"
  await client.status()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch.mock.calls.map(([input]) => (input as Request).url)).toEqual(["https://fleet.example/api/me"])

  // Returning to foreground triggers a single explicit renewal with CSRF.
  page.documentTarget.visibilityState = "visible"
  page.documentTarget.dispatchEvent(new Event("visibilitychange"))
  await vi.advanceTimersByTimeAsync(0)
  const renewCalls = fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))
  expect(renewCalls).toHaveLength(1)
  const renewReq = renewCalls[0]![0] as Request
  expect(renewReq.method).toBe("POST")
  expect(renewReq.credentials).toBe("include")
  expect(renewReq.headers.get("X-CSRF-Token")).toBe("csrf-token")

  // Subsequent activity uses the refreshed expiry and CSRF without repeating renewal.
  await client.teams()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)

  // Advancing 24+ hours makes the next active request trigger a fresh renewal.
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  await client.teams()
  await vi.advanceTimersByTimeAsync(0)
  const secondRenewCalls = fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))
  expect(secondRenewCalls).toHaveLength(2)
  expect((secondRenewCalls[1]![0] as Request).headers.get("X-CSRF-Token")).toBe("csrf-renewed")

  // Fresh sessions returned by /api/me do not trigger renewal.
  const f = setup()
  const freshExpiry = new Date(Date.now() + 30 * dayMs).toISOString()
  f.responses.push({ user: { id: "u2", name: "Grace" }, siteAdmin: false, expiresAt: freshExpiry })
  await f.client.status()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(0)
})

test("backs off transient renewal failures and signs out when renewal returns 401", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"))
  const dayMs = 24 * 60 * 60 * 1000
  const agedExpiry = new Date(Date.now() + 20 * dayMs).toISOString()

  let renewStatus = 500
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const req = captureBody(input)
    if (req.url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false, expiresAt: agedExpiry }), { status: 200 })
    }
    if (req.url.endsWith("/api/auth/sessions/renew")) {
      return new Response(JSON.stringify({ error: { code: "error", message: "failed" } }), { status: renewStatus })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  })
  const persist = vi.fn(async () => {})
  const socket = new Socket()
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "bearer-token" },
    persist,
    authorize: async () => {},
    fetch,
    socket: () => socket as unknown as WebSocket,
  })
  clients.push(client)
  const events = vi.fn()
  client.onEvent(events)

  await client.status()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)

  // Within the 5-minute backoff window, normal requests do not retry renewal.
  await client.teams()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)
  expect(persist).not.toHaveBeenCalled()

  // After backoff expires, a 401 from renewal clears the local session and emits accountChanged.
  renewStatus = 401
  vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1)
  await client.teams()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(2)
  expect(socket.close).toHaveBeenCalled()
  expect(persist).toHaveBeenCalledWith({ serverUrl: "https://fleet.example" })
  expect(events).toHaveBeenCalledWith({ type: "accountChanged" })
})

test("a visible connected socket renews an aged session on its heartbeat without HTTP activity", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"))
  const page = pageGlobals()
  const dayMs = 24 * 60 * 60 * 1000
  const initialExpiry = new Date(Date.now() + 30 * dayMs).toISOString()

  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const req = captureBody(input)
    if (req.url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false, csrfToken: "csrf-token", expiresAt: initialExpiry }), { status: 200 })
    }
    if (req.url.endsWith("/api/auth/sessions/renew")) {
      return new Response(JSON.stringify({ sessionId: "s1", expiresAt: new Date(Date.now() + 30 * dayMs).toISOString(), csrfToken: "csrf-next" }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
  const sockets: Socket[] = []
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example" },
    cookieAuth: true,
    persist: async () => {},
    authorize: async () => {},
    fetch,
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket },
  })
  clients.push(client)

  await client.status()
  const socket = sockets[0]!
  socket.onopen!()
  socket.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(0)

  // Move wall clock past 24 hours while keeping the socket alive via pong traffic.
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  socket.onmessage!({ data: JSON.stringify({ type: "pong" }) })

  // A hidden tab does not renew on the heartbeat interval.
  page.documentTarget.visibilityState = "hidden"
  await vi.advanceTimersByTimeAsync(20_000)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(0)

  // Once visible, the next heartbeat renews the session via POST /api/auth/sessions/renew.
  page.documentTarget.visibilityState = "visible"
  socket.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  const renewCalls = fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))
  expect(renewCalls).toHaveLength(1)
  expect((renewCalls[0]![0] as Request).method).toBe("POST")
  expect((renewCalls[0]![0] as Request).headers.get("X-CSRF-Token")).toBe("csrf-token")

  // Subsequent heartbeats do not repeat renewal within the next 24 hours.
  socket.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(fetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)
})

test("backgrounded native WebViews and non-foreground hosts skip heartbeat session renewal", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"))
  const dayMs = 24 * 60 * 60 * 1000
  const initialExpiry = new Date(Date.now() + 30 * dayMs).toISOString()

  // Native WebView: document stays visible after process switch, but APP_BACKGROUND_EVENT suppresses renewal.
  const page = pageGlobals()
  page.documentTarget.visibilityState = "visible"
  const webViewFetch = vi.fn<typeof globalThis.fetch>(async input => {
    const req = captureBody(input)
    if (req.url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false, expiresAt: initialExpiry }), { status: 200 })
    }
    return new Response(JSON.stringify({ sessionId: "s1", expiresAt: new Date(Date.now() + 30 * dayMs).toISOString() }), { status: 200 })
  })
  const webViewSockets: Socket[] = []
  const webViewClient = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "mobile-token" },
    persist: async () => {},
    authorize: async () => {},
    fetch: webViewFetch,
    socket: () => { const s = new Socket(); webViewSockets.push(s); return s as unknown as WebSocket },
  })
  clients.push(webViewClient)

  await webViewClient.status()
  webViewSockets[0]!.onopen!()
  webViewSockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })
  page.windowTarget.dispatchEvent(new Event(APP_BACKGROUND_EVENT))

  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  webViewSockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(webViewFetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(0)

  page.windowTarget.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
  await vi.advanceTimersByTimeAsync(0)
  expect(webViewFetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)

  // Host without document (Electron main process): isForeground gates heartbeat renewal.
  vi.unstubAllGlobals()
  let foreground = false
  const hostFetch = vi.fn<typeof globalThis.fetch>(async input => {
    const req = captureBody(input)
    if (req.url.endsWith("/api/me")) {
      return new Response(JSON.stringify({ user: { id: "u1", name: "Ada" }, siteAdmin: false, expiresAt: new Date(Date.now() + 30 * dayMs).toISOString() }), { status: 200 })
    }
    return new Response(JSON.stringify({ sessionId: "s1", expiresAt: new Date(Date.now() + 30 * dayMs).toISOString() }), { status: 200 })
  })
  const hostSockets: Socket[] = []
  const hostClient = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", token: "desktop-token" },
    isForeground: () => foreground,
    persist: async () => {},
    authorize: async () => {},
    fetch: hostFetch,
    socket: () => { const s = new Socket(); hostSockets.push(s); return s as unknown as WebSocket },
  })
  clients.push(hostClient)

  await hostClient.status()
  hostSockets[0]!.onopen!()
  hostSockets[0]!.onmessage!({ data: JSON.stringify({ type: "ready" }) })

  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  hostSockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(hostFetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(0)

  foreground = true
  hostSockets[0]!.onmessage!({ data: JSON.stringify({ type: "pong" }) })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(hostFetch.mock.calls.filter(([input]) => (input as Request).url.endsWith("/api/auth/sessions/renew"))).toHaveLength(1)
})

test("a cookie-authenticated mutation stays bound to the account that began its CSRF preflight", async () => {
  const stale = Promise.withResolvers<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const { pathname } = new URL((input as Request).url)
    if (pathname === "/api/me") return Response.json({ user: { id: "replacement", name: "Replacement" }, csrfToken: "replacement-csrf" })
    if (pathname === "/api/auth/config") return Response.json({ csrfToken: "replacement-csrf" })
    return Response.json({ id: "team", name: "Current", role: "admin" })
  }).mockReturnValueOnce(stale.promise)
  const client = new HttpCentralClient({
    account: { serverUrl: "https://fleet.example", user: { id: "previous", name: "Previous" } },
    cookieAuth: true, persist: async () => {}, authorize: async () => {}, fetch, socket: () => new Socket() as unknown as WebSocket,
  })
  clients.push(client)
  const listener = vi.fn()
  client.onEvent(listener)
  const creating = client.createTeam("Previous")
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(new URL((fetch.mock.calls[0]![0] as Request).url).pathname).toBe("/api/auth/config")
  expect((await client.status()).user?.id).toBe("replacement")
  expect(listener).toHaveBeenCalledWith({ type: "accountChanged" })
  stale.resolve(Response.json({ csrfToken: "previous-csrf" }))
  await expect(creating).rejects.toThrow()
  expect(fetch.mock.calls.some(([input]) => (input as Request).method === "POST")).toBe(false)

  await client.createTeam("Current")
  const writes = fetch.mock.calls.map(([input]) => input as Request).filter(request => request.method === "POST")
  expect(writes).toHaveLength(1)
  expect(writes[0]!.headers.get("X-CSRF-Token")).toBe("replacement-csrf")
})
