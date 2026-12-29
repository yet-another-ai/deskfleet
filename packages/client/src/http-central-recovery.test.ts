import { afterEach, expect, test, vi } from "vitest"
import { quintTraces } from "../../../scripts/quint-traces.ts"
import { APP_FOREGROUND_EVENT } from "./app-foreground.ts"
import { HttpCentralClient } from "./http-central.ts"
import { CentralRequestError } from "./request-diagnostics.ts"

class Socket {
  readyState = 1
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  send = vi.fn()
  close = vi.fn()
  message(type: string) { this.onmessage?.({ data: JSON.stringify({ type }) }) }
}
const clients: HttpCentralClient[] = []
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
function setup(cookieAuth = false, signalingReady = true) {
  const window = new EventTarget()
  vi.stubGlobal("window", window)
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }))
  const sockets: Socket[] = []
  const requests: Request[] = []
  const pending: { request: Request; resolve: (response: Response) => void }[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(input => {
    const request = input as Request
    requests.push(request)
    if (request.url.endsWith("/machines")) return new Promise(resolve => pending.push({ request, resolve }))
    return Promise.resolve(Response.json(request.url.endsWith("/exchange") ? { token: "replacement", user: { id: "other", name: "Other" } } : {}))
  })
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "fixture", user: { id: "user", name: "User" } }, cookieAuth, persist: async () => {}, authorize: async () => {}, fetch,
    socket: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket } })
  clients.push(client)
  const events = vi.fn()
  client.onEvent(events)
  const socket = sockets[0]!
  if (signalingReady) socket.message("ready")
  const resume = () => window.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
  const readyRoster = async (online = true, index = 0) => {
    await vi.waitFor(() => expect(pending[index]).toBeDefined())
    pending[index]!.resolve(Response.json([{ id: "machine", online, capabilities: {} }]))
  }
  return { client, socket, sockets, requests, pending, resume, readyRoster, events, fetch }
}
function operations(client: HttpCentralClient, team = "team") {
  return [
    client.createPeer(team, "machine", "mux"),
    client.rpc(team, "machine", "_deskfleet/session/create", { operationId: "op", provider: "provider", context: "directory" }),
    client.rpc(team, "machine", "systemStatus", {}),
  ].map(result => result.catch(error => error))
}

const createParams = { operationId: "74ee05a8-ca91-4783-913d-ec09fdc5c879", provider: "provider", context: "directory", deferStartup: true } as const
const offline = () => Response.json({ error: { code: "machine_offline", message: "target machine is unavailable" } }, { status: 503 })

test("a replaced route during Session creation retries the same operation on the same registration", async () => {
  vi.useFakeTimers()
  const f = setup()
  const bodies: unknown[] = []
  f.fetch.mockImplementation(async request => {
    bodies.push(await (request as Request).json())
    return bodies.length === 1 ? offline() : Response.json({ session: { id: "42" } })
  })
  const result = f.client.rpc("team", "machine", "_deskfleet/session/create", createParams).catch(error => error)
  await vi.advanceTimersByTimeAsync(500)
  expect(f.fetch).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(500)
  expect(await result).toEqual({ session: { id: "42" } })
  expect(f.fetch).toHaveBeenCalledTimes(2)
  const payload = { method: "_deskfleet/session/create", params: createParams }
  expect(bodies).toEqual([payload, payload])
  for (const [request] of f.fetch.mock.calls) {
    expect(request).toMatchObject({ method: "POST", url: "https://fleet.example/api/teams/team/machines/machine/rpc" })
  }
})

test("a local Agent grant rejected by an offline route gets one fresh attempt", async () => {
  vi.useFakeTimers()
  const f = setup()
  const bodies: unknown[] = []
  f.fetch.mockImplementation(async request => {
    bodies.push(await (request as Request).json())
    return offline()
  })
  const result = f.client.createLocalPeer("team", "machine", "agent").catch(error => error)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await result).toMatchObject({ status: 503, code: "machine_offline" })
  expect(f.fetch).toHaveBeenCalledTimes(2)
  const payload = { teamId: "team", machineId: "machine", purpose: "agent" }
  expect(bodies).toEqual([payload, payload])
  for (const [request] of f.fetch.mock.calls) {
    expect(request).toMatchObject({ method: "POST", url: "https://fleet.example/api/peers/local" })
  }
})

test.each(["dispose", "resume", "exchange"] as const)("a pending Session creation retry cannot cross %s", async action => {
  vi.useFakeTimers()
  const f = setup()
  f.fetch.mockResolvedValueOnce(offline())
  const result = f.client.rpc("team", "machine", "_deskfleet/session/create", createParams).catch(error => error)
  await vi.advanceTimersByTimeAsync(500)
  if (action === "dispose") await f.client.dispose()
  else if (action === "resume") f.resume()
  else await f.client.exchange("code", "verifier")
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await result).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.fetch.mock.calls.filter(([request]) => (request as Request).url.endsWith("/rpc"))).toHaveLength(1)
})

test("unrelated RPCs, ambiguous failures and busy routes do not replay writes", async () => {
  const f = setup()
  f.fetch.mockResolvedValueOnce(offline())
    .mockResolvedValueOnce(Response.json({ error: { code: "machine_busy" } }, { status: 503 }))
    .mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
  await expect(f.client.rpc("team", "machine", "workspaceDelete", { workspaceId: "w" })).rejects.toMatchObject({ code: "machine_offline" })
  await expect(f.client.rpc("team", "machine", "_deskfleet/session/create", createParams)).rejects.toMatchObject({ code: "machine_busy" })
  await expect(f.client.createLocalPeer("team", "machine", "agent")).rejects.toThrow("fetch failed")
  await expect(f.client.rpc("team", "machine", "_deskfleet/session/create", createParams)).rejects.toMatchObject({ status: 503 })
  expect(f.fetch).toHaveBeenCalledTimes(4)
})

test.each([false, true])("initial pageshow preserves startup admission when signaling ready is %s", async signalingReady => {
  const f = setup(false, signalingReady)
  f.events.mockClear()
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }))
  expect(f.events).not.toHaveBeenCalled()
  expect(f.socket.send).not.toHaveBeenCalled()
  await expect(f.client.rpc("team", "machine", "systemStatus", {})).resolves.toEqual({})
  expect(f.pending).toHaveLength(0)
  expect(f.requests).toHaveLength(1)
})

test("persisted pageshow awaits the probe and current roster before new work", async () => {
  const f = setup()
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
  // Recovery fences new work; it does not claim the signaling link is down.
  expect(f.events.mock.calls.map(([event]) => event)).toEqual([{ type: "connection", connected: true }])
  expect(f.socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "ping" }))
  const creating = f.client.createPeer("team", "machine", "mux")
  const pending = creating.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  await Promise.resolve()
  expect(f.requests).toHaveLength(0)
  expect(await Promise.race([pending, Promise.resolve("waiting")])).toBe("waiting")
  f.socket.message("pong")
  await f.readyRoster()
  await expect(creating).resolves.toEqual({})
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("native foreground while visible awaits probe and current roster before new operations", async () => {
  const f = setup()
  f.resume()
  const admitted = operations(f.client)
  await Promise.resolve()
  expect(f.requests).toHaveLength(0)
  expect(f.events.mock.calls.map(([event]) => event)).toEqual([{ type: "connection", connected: true }])
  f.socket.message("pong")
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  expect(f.requests.every(request => request.method === "GET")).toBe(true)
  await f.readyRoster()
  expect(await Promise.all(admitted)).toEqual([{}, {}, {}])
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(3)
  await f.client.rpc("team", "machine", "systemStatus", {})
  expect(f.pending).toHaveLength(1)
})

test("a resume on a live link probes without reporting a disconnect", async () => {
  const f = setup()
  f.events.mockClear()
  f.resume()
  expect(f.socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ping" }))
  expect(f.events).not.toHaveBeenCalled()
  f.socket.message("pong")
  const creating = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster()
  await expect(creating).resolves.toEqual({})
  // A focus change keeps the same socket, so it must not flash a notice.
  expect(f.events).not.toHaveBeenCalled()
})

test("a resume after the idle deadline reports the link down before replacing it", async () => {
  vi.useFakeTimers()
  const f = setup()
  // The stubbed document is the object the client reads for heartbeat gating.
  Object.assign(document, { visibilityState: "hidden" })
  f.events.mockClear()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(f.socket.close).not.toHaveBeenCalled()
  f.resume()
  expect(f.events).toHaveBeenLastCalledWith({ type: "connection", connected: false })
  expect(f.socket.close).toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10)
  expect(f.sockets).toHaveLength(2)
})

test("admission waiting on a live probe times out instead of hanging", async () => {
  vi.useFakeTimers()
  const f = setup()
  f.resume()
  const result = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await result).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.requests).toHaveLength(0)
})

test("a down link still rejects admission immediately", async () => {
  vi.useFakeTimers()
  const f = setup()
  Object.assign(document, { visibilityState: "hidden" })
  await vi.advanceTimersByTimeAsync(120_000)
  f.resume()
  await expect(f.client.createPeer("team", "machine", "mux")).rejects.toThrow(/recovering/)
  expect(f.requests).toHaveLength(0)
})

test("pong with an offline roster does not send createPeer, session create, or systemStatus", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const results = operations(f.client)
  await f.readyRoster(false)
  const errors = await Promise.all(results)
  expect(errors.every(error => error instanceof Error && /offline/.test(error.message))).toBe(true)
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(0)
})

test("an earlier roster response cannot admit work after another resume", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const obsolete = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.resume()
  expect(await obsolete).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.pending[0]!.request.signal.aborted).toBe(true)
  f.socket.message("pong")
  const current = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await f.readyRoster(true, 0)
  await f.readyRoster(false, 1)
  expect(await current).toMatchObject({ message: expect.stringMatching(/offline/) })
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(0)
})

test.each(["resume", "disconnect"])("%s fences work started by a roster abort listener", async action => {
  vi.useFakeTimers()
  const f = setup()
  f.resume(); f.socket.message("pong")
  const first = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster(); await first
  f.socket.onmessage?.({ data: JSON.stringify({ type: "machinesChanged", teamId: "team" }) })
  const replaced = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(2))
  let reentrant: Promise<unknown> | undefined
  f.pending[1]!.request.signal.addEventListener("abort", () => {
    reentrant = f.client.createPeer("team", "machine", "mux").catch(error => error)
  })
  if (action === "resume") f.resume()
  else f.socket.onclose!({ code: 1006 })
  await vi.advanceTimersByTimeAsync(0)
  expect(await replaced).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.pending).toHaveLength(2)
  if (action === "resume") {
    f.socket.message("pong")
    await f.readyRoster(true, 2)
    expect(await reentrant).toEqual({})
  } else expect(await reentrant).toMatchObject({ message: expect.stringMatching(/recovering/) })
})

test.each(["dispose", "logout", "exchange"] as const)("%s cancels an admission read before a late roster can dispatch", async action => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const operation = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  if (action === "exchange") await f.client.exchange("code", "verifier")
  else await f.client[action]()
  expect(await operation).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.pending[0]!.request.signal.aborted).toBe(true)
  await f.readyRoster()
  expect(f.requests.some(request => request.url.endsWith("/api/peers"))).toBe(false)
})

test("recovery leaves catalog/auth reads and already authorized peer signaling available", async () => {
  const f = setup()
  f.resume()
  await f.client.teams()
  await f.client.catalog("team", "machine")
  await f.client.offerPeer("existing", "sdp")
  await f.client.closePeer("existing")
  expect(f.requests.map(request => request.method)).toEqual(["GET", "GET", "POST", "DELETE"])
})

test("recovered rosters remain Team scoped", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const first = f.client.rpc("first", "machine", "systemStatus", {})
  await f.readyRoster()
  await first
  const second = f.client.createPeer("second", "machine", "mux").catch(error => error)
  await f.readyRoster(false, 1)
  expect(await second).toMatchObject({ message: expect.stringMatching(/offline/) })
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("a wake inside the HTTP transport preparation still fences the actual fetch", async () => {
  const f = setup()
  const result = f.client.rpc("team", "machine", "_deskfleet/session/create", { operationId: "op", provider: "provider", context: "directory" }).catch(error => error)
  queueMicrotask(f.resume)
  const error = await result
  expect(error).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(error).not.toBeInstanceOf(CentralRequestError)
  expect(f.requests).toHaveLength(0)
})

test("a wake while acquiring CSRF does not dispatch the pending write", async () => {
  const f = setup(true)
  const csrf = Promise.withResolvers<Response>()
  f.fetch.mockImplementationOnce(input => { f.requests.push(input as Request); return csrf.promise })
  const result = f.client.rpc("team", "machine", "_deskfleet/session/create", { operationId: "op", provider: "provider", context: "directory" }).catch(error => error)
  await vi.waitFor(() => expect(f.requests).toHaveLength(1))
  f.resume()
  csrf.resolve(Response.json({ csrfToken: "fixture-csrf" }))
  const error = await result
  expect(error).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(error).not.toBeInstanceOf(CentralRequestError)
  expect(f.requests.every(request => request.method === "GET")).toBe(true)
})

test("new local grants await recovery admission too", async () => {
  const f = setup()
  f.resume()
  const result = f.client.createLocalPeer("team", "machine", "terminal")
  const pending = result.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  await Promise.resolve()
  expect(f.requests).toHaveLength(0)
  expect(await Promise.race([pending, Promise.resolve("waiting")])).toBe("waiting")
  f.socket.message("pong")
  await f.readyRoster()
  await result
  expect(f.requests.at(-1)).toMatchObject({ url: "https://fleet.example/api/peers/local", method: "POST" })
})

test("a failed roster preserves the API error and permits a later read without replaying writes", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  f.fetch.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "Access denied" } }, { status: 403 }))
  await expect(f.client.createPeer("team", "machine", "mux")).rejects.toMatchObject({ status: 403, code: "forbidden", message: "Access denied" })
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(0)
  const result = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster()
  await result
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("presence updates a trusted roster in place before another operation", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const first = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster(); await first
  f.socket.onmessage?.({ data: JSON.stringify({ type: "presence", teamId: "team", machineId: "machine", online: false }) })
  await expect(f.client.rpc("team", "machine", "systemStatus", {})).rejects.toThrow(/offline/)
  expect(f.pending).toHaveLength(1)
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("sibling presence during admission does not abort a healthy machine operation", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const creating = f.client.createPeer("team", "machine", "mux")
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "presence", teamId: "team", machineId: "sibling", online: false }) })
  expect(f.pending[0]!.request.signal.aborted).toBe(false)
  f.pending[0]!.resolve(Response.json([
    { id: "machine", online: true, capabilities: {} },
    { id: "sibling", online: false, capabilities: {} },
  ]))
  await expect(creating).resolves.toEqual({})
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("machinesChanged marks the cache stale without aborting an in-flight admission", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const creating = f.client.createPeer("team", "machine", "mux")
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "machinesChanged", teamId: "team" }) })
  expect(f.pending[0]!.request.signal.aborted).toBe(false)
  await f.readyRoster()
  await expect(creating).resolves.toEqual({})
  const next = f.client.rpc("team", "machine", "systemStatus", {})
  await f.readyRoster(true, 1)
  await expect(next).resolves.toEqual({})
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(2)
})

test("presence during an in-flight roster read still fences the admitted machine", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const creating = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "presence", teamId: "team", machineId: "machine", online: false }) })
  expect(f.pending[0]!.request.signal.aborted).toBe(false)
  f.pending[0]!.resolve(Response.json([{ id: "machine", online: true, capabilities: {} }]))
  expect(await creating).toMatchObject({ message: expect.stringMatching(/offline/) })
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(0)
})

test("presence cannot admit a Machine absent from the Team roster", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const first = f.client.createPeer("team", "machine", "mux")
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "presence", teamId: "team", machineId: "machine", online: true }) })
  f.pending[0]!.resolve(Response.json([]))
  await expect(first).rejects.toThrow(/offline/)
  const next = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster(true, 1)
  await expect(next).resolves.toEqual({})
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(1)
})

test("replacing a stale roster fences a late beforeFetch from the previous snapshot", async () => {
  const f = setup(true)
  f.resume(); f.socket.message("pong")
  const warmed = f.client.createPeer("team", "machine", "mux")
  await f.readyRoster(); await warmed
  const csrf = Promise.withResolvers<Response>()
  f.fetch.mockImplementation(input => {
    const request = input as Request
    f.requests.push(request)
    if (request.url.endsWith("/api/auth/config")) return csrf.promise
    if (request.url.endsWith("/machines")) return new Promise(resolve => f.pending.push({ request, resolve }))
    return Promise.resolve(Response.json({}))
  })
  const late = f.client.rpc("team", "machine", "systemStatus", {}).catch(error => error)
  await vi.waitFor(() => expect(f.requests.some(request => request.url.endsWith("/api/auth/config"))).toBe(true))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "machinesChanged", teamId: "team" }) })
  // A concurrent admit replaces the stale snapshot.
  const next = f.client.createLocalPeer("team", "machine", "terminal").catch(error => error)
  await vi.waitFor(() => expect(f.pending.length).toBeGreaterThan(1))
  csrf.resolve(Response.json({ csrfToken: "fixture-csrf" }))
  expect(await late).toMatchObject({ message: expect.stringMatching(/recovering/) })
  await f.readyRoster(true, 1)
  await expect(next).resolves.toEqual({})
  expect(f.requests.some(request => request.method === "POST" && request.url.includes("/rpc"))).toBe(false)
})

test("a later resume still cancels a stale in-flight roster read", async () => {
  const f = setup()
  f.resume(); f.socket.message("pong")
  const first = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.socket.onmessage?.({ data: JSON.stringify({ type: "machinesChanged", teamId: "team" }) })
  expect(f.pending[0]!.request.signal.aborted).toBe(false)
  f.resume()
  expect(await first).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.pending[0]!.request.signal.aborted).toBe(true)
})

test("recovery roster reads use a short timeout budget", async () => {
  vi.useFakeTimers()
  const f = setup()
  f.resume(); f.socket.message("pong")
  const result = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  // Default API reads allow 45s. Recovery admission must fail well before that.
  await vi.advanceTimersByTimeAsync(10_000)
  const error = await result
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toMatch(/timed out|Timeout|aborted|network|fetch/i)
  expect(f.requests.filter(request => request.method === "POST")).toHaveLength(0)
})

test("status detecting a cookie-account change cancels the previous account's admission", async () => {
  const f = setup(true)
  f.resume(); f.socket.message("pong")
  const previous = f.client.createPeer("team", "machine", "mux").catch(error => error)
  await vi.waitFor(() => expect(f.pending).toHaveLength(1))
  f.fetch.mockResolvedValueOnce(Response.json({ user: { id: "replacement", name: "Replacement" }, siteAdmin: false }))
  expect((await f.client.status()).user?.id).toBe("replacement")
  expect(await previous).toMatchObject({ message: expect.stringMatching(/recovering/) })
  expect(f.pending[0]!.request.signal.aborted).toBe(true)
  await f.readyRoster()
  expect(f.requests.some(request => request.url.endsWith("/api/peers"))).toBe(false)
})

type AdmissionState = {
  machine: string
  pending: "" | "queued" | "reading" | "preparing" | "canceled"
  reads: number
  late: number
  sent: number
  rejected: number
}
type AdmissionStep = {
  op: string
  actor: "left" | "right"
  target: "a" | "b"
  left: AdmissionState
  right: AdmissionState
}

function admissionClient(routes: Record<"a" | "b", boolean>) {
  const f = setup(true)
  const reads: { request: Request; snapshot: Response; resolve: (value: Response) => void }[] = []
  const writes: Request[] = []
  let csrf: PromiseWithResolvers<Response> | undefined
  let totalReads = 0
  let checkedWrites = 0
  let resolved = 0
  const rejected: unknown[] = []
  // Always return a tokenless config so every POST crosses an observable
  // await before the production beforeFetch hook runs.
  f.fetch.mockImplementation(input => {
    const request = input as Request
    if (request.url.endsWith("/api/auth/config")) {
      csrf = Promise.withResolvers<Response>()
      return csrf.promise
    }
    if (request.url.endsWith("/machines")) {
      totalReads++
      const snapshot = Response.json(Object.entries(routes).map(([id, online]) => ({ id, online, capabilities: {} })))
      return new Promise(resolve => reads.push({ request, snapshot, resolve }))
    }
    writes.push(request)
    return Promise.resolve(Response.json({}))
  })
  return {
    async act({ op, target }: AdmissionStep) {
      const socket = f.sockets.at(-1)!
      switch (op) {
        case "resume": f.client.wake(); break
        case "dispose": await f.client.dispose(); break
        case "request":
          void f.client.rpc("team", target, "systemStatus", {}).then(() => { resolved++ }, error => rejected.push(error))
          break
        case "probe_ok": socket.message("pong"); break
        case "probe_miss":
          socket.onclose!({ code: 1006 })
          // Allow the production retry timer to open a replacement socket.
          await vi.advanceTimersByTimeAsync(1_000)
          expect(f.sockets.at(-1)).not.toBe(socket)
          break
        case "reconnect": socket.message("ready"); break
        case "presence":
          socket.onmessage!({ data: JSON.stringify({ type: "presence", teamId: "team", machineId: target, online: routes[target] }) })
          break
        case "machines_changed":
          socket.onmessage!({ data: JSON.stringify({ type: "machinesChanged", teamId: "team" }) })
          break
        case "roster_failed":
        case "roster_finish":
        case "late_roster_finish": {
          const index = reads.findIndex(read => read.request.signal.aborted === (op === "late_roster_finish"))
          expect(index).toBeGreaterThanOrEqual(0)
          const read = reads.splice(index, 1)[0]!
          read.resolve(op === "roster_failed"
            ? Response.json({ error: { code: "forbidden", message: "Access denied" } }, { status: 403 })
            : read.snapshot)
          break
        }
        case "before_fetch":
          csrf!.resolve(Response.json({}))
          csrf = undefined
          break
        default: throw new Error(`Unknown recovery step ${op}`)
      }
    },
    check(state: AdmissionState, label: string) {
      expect(totalReads, label).toBe(state.reads)
      expect(reads.filter(read => read.request.signal.aborted), label).toHaveLength(state.late)
      expect(reads.filter(read => !read.request.signal.aborted), label).toHaveLength(Number(state.pending === "reading"))
      expect(Boolean(csrf), label).toBe(["preparing", "canceled"].includes(state.pending))
      expect(rejected, label).toHaveLength(state.rejected)
      expect(writes, label).toHaveLength(state.sent)
      expect(resolved, label).toBe(state.sent)
      if (writes.length > checkedWrites) {
        checkedWrites = writes.length
        expect(writes.at(-1)).toMatchObject({ method: "POST", url: `https://fleet.example/api/teams/team/machines/${state.machine}/rpc` })
      }
    },
  }
}

for (const { file, steps } of quintTraces<AdmissionStep>("recovery_admission")) {
  test(`Quint recovery admission ${file}`, async () => {
    vi.useFakeTimers()
    const routes = { a: true, b: true }
    const pair = { left: admissionClient(routes), right: admissionClient(routes) }
    for (const step of steps) {
      if (step.op === "route_change") routes[step.target] = !routes[step.target]
      else await pair[step.actor].act(step)
      await vi.advanceTimersByTimeAsync(0)
      pair.left.check(step.left, step.op)
      pair.right.check(step.right, step.op)
    }
  })
}
