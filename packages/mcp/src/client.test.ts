import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import test, { type TestContext } from "node:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { invokeMcp, listMcpTools, probeMcpHttpProtocol, type McpDetectedHttpProtocol } from "./client.ts"

async function startNetworkFixture(t: TestContext, kind: "http" | "sse", options: { rejectPostStatus?: number } = {}) {
  const transports = new Map<string, SSEServerTransport | StreamableHTTPServerTransport>()
  const servers: Server[] = []
  const credentials: string[] = []
  const requests: { method: string; url: string }[] = []
  const deletedSessions: string[] = []
  let calls = 0
  const attach = async (transport: SSEServerTransport | StreamableHTTPServerTransport) => {
    const server = new Server({ name: "network-fixture", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }))
    server.setRequestHandler(CallToolRequestSchema, async request => {
      calls++
      return { content: [{ type: "text", text: JSON.stringify(request.params.arguments) }] }
    })
    servers.push(server)
    await server.connect(transport)
  }
  const http = createServer((req, res) => {
    void (async () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "" })
      credentials.push(req.headers.authorization ?? "")
      if (req.headers.authorization !== "Bearer saved-secret") { res.writeHead(401).end(); return }
      if (kind === "sse") {
        if (req.method === "GET") {
          const transport = new SSEServerTransport("/messages", res)
          transports.set(transport.sessionId, transport)
          await attach(transport)
          return
        }
        const id = new URL(req.url!, "http://localhost").searchParams.get("sessionId")
        const transport = id ? transports.get(id) : undefined
        if (!transport || !(transport instanceof SSEServerTransport)) {
          res.writeHead(options.rejectPostStatus ?? 405).end("Method Not Allowed")
          return
        }
        await transport.handlePostMessage(req, res)
        return
      }
      if (req.method === "DELETE") {
        const sid = req.headers["mcp-session-id"]
        if (typeof sid === "string") deletedSessions.push(sid)
      }
      const id = req.headers["mcp-session-id"] as string | undefined
      let transport = id ? transports.get(id) : undefined
      if (!transport) {
        if (req.method !== "POST") { res.writeHead(405).end("Method Not Allowed"); return }
        const created = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: sessionId => { transports.set(sessionId, created) } })
        transport = created
        await attach(transport)
      }
      if (transport instanceof StreamableHTTPServerTransport) await transport.handleRequest(req, res)
      else res.writeHead(404).end()
    })().catch(error => { res.writeHead(500).end(String(error)) })
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  t.after(async () => {
    for (const server of servers) await server.close()
    http.closeAllConnections()
    await http[Symbol.asyncDispose]()
  })
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    credentials,
    requests,
    deletedSessions,
    calls: () => calls,
  }
}

for (const kind of ["http", "sse"] as const) test(`remote ${kind} uses saved headers for discovery and calls, then closes its connection`, async t => {
  const f = await startNetworkFixture(t, kind)
  const connection = {
    transport: "http" as const,
    protocol: kind === "sse" ? "sse" as const : "streamable-http" as const,
    url: f.url,
    headers: { Authorization: "Bearer saved-secret" },
  }
  let checks = 0
  const authorize = async () => { checks++ }
  const listed = await invokeMcp(connection, { kind: "list" }, AbortSignal.timeout(5_000), authorize) as { tools: { name: string }[] }
  assert.equal(listed.tools[0]?.name, "echo")
  const result = await invokeMcp(connection, { kind: "call", name: "echo", arguments: { message: "hello" } }, AbortSignal.timeout(5_000), authorize)
  assert.deepEqual(result, { content: [{ type: "text", text: '{"message":"hello"}' }] })
  assert.equal(f.calls(), 1)
  assert.equal(checks, 4, "consent is checked both before and after each connection initializes")
  assert.ok(f.credentials.length >= 6)
  assert.ok(f.credentials.every(header => header === "Bearer saved-secret"))
})

test("listing all tools follows pagination and returns only tool metadata", async t => {
  const f = await startNetworkFixture(t, "http")
  const tools = await listMcpTools(
    { transport: "http", protocol: "streamable-http", url: f.url, headers: { Authorization: "Bearer saved-secret" } },
    AbortSignal.timeout(5_000),
    async () => {},
  )
  assert.deepEqual(tools, [{ name: "echo" }])
  assert.ok(f.deletedSessions.length >= 1, "listed tools close their temporary Streamable HTTP session")
})

test("auto HTTP mode probes Streamable HTTP and terminates its temporary session", async t => {
  const f = await startNetworkFixture(t, "http")
  const detected = await probeMcpHttpProtocol({ url: f.url, headers: { Authorization: "Bearer saved-secret" } }, AbortSignal.timeout(5_000))
  assert.equal(detected, "streamable-http")
  assert.equal(f.deletedSessions.length, 1, "probing terminates the temporary Streamable HTTP session")

  const reported: McpDetectedHttpProtocol[] = []
  const listed = await invokeMcp(
    { transport: "http", url: f.url, headers: { Authorization: "Bearer saved-secret" } },
    { kind: "list" },
    AbortSignal.timeout(5_000),
    async () => {},
    protocol => { reported.push(protocol) },
  ) as { tools: { name: string }[] }
  assert.equal(listed.tools[0]?.name, "echo")
  assert.deepEqual(reported, ["streamable-http"])
})

test("auto HTTP mode falls back to legacy SSE on 405/404 and notifies detected protocol", async t => {
  for (const status of [405, 404] as const) {
    const f = await startNetworkFixture(t, "sse", { rejectPostStatus: status })
    const probed = await probeMcpHttpProtocol({ url: f.url, headers: { Authorization: "Bearer saved-secret" } }, AbortSignal.timeout(5_000))
    assert.equal(probed, "sse")

    const reported: McpDetectedHttpProtocol[] = []
    let checks = 0
    const listed = await invokeMcp(
      { transport: "http", url: f.url, headers: { Authorization: "Bearer saved-secret" } },
      { kind: "list" },
      AbortSignal.timeout(5_000),
      async () => { checks++ },
      protocol => { reported.push(protocol) },
    ) as { tools: { name: string }[] }
    assert.equal(listed.tools[0]?.name, "echo")
    assert.equal(checks, 2, "fallback happens before the post-connect authorization check")
    assert.deepEqual(reported, ["sse"])
  }
})

test("auto HTTP mode uses cached SSE hint directly and falls back to Streamable HTTP if the server upgraded", async t => {
  const sseFixture = await startNetworkFixture(t, "sse")
  const sseReported: McpDetectedHttpProtocol[] = []
  await invokeMcp(
    { transport: "http", url: sseFixture.url, headers: { Authorization: "Bearer saved-secret" }, detectedProtocol: "sse" },
    { kind: "list" },
    AbortSignal.timeout(5_000),
    async () => {},
    protocol => { sseReported.push(protocol) },
  )
  assert.equal(sseFixture.requests[0]?.method, "GET", "uses cached SSE hint without an extra POST probe")
  assert.deepEqual(sseReported, [])

  const upgradedFixture = await startNetworkFixture(t, "http")
  const upgradedReported: McpDetectedHttpProtocol[] = []
  const listed = await invokeMcp(
    { transport: "http", url: upgradedFixture.url, headers: { Authorization: "Bearer saved-secret" }, detectedProtocol: "sse" },
    { kind: "list" },
    AbortSignal.timeout(5_000),
    async () => {},
    protocol => { upgradedReported.push(protocol) },
  ) as { tools: { name: string }[] }
  assert.equal(listed.tools[0]?.name, "echo")
  assert.equal(upgradedFixture.requests[0]?.method, "GET")
  assert.equal(upgradedFixture.requests[1]?.method, "POST")
  assert.deepEqual(upgradedReported, ["streamable-http"])
})

test("auto HTTP mode does not fall back to SSE on 401/403 auth failures and reports combined errors when both fail", async t => {
  const methods: string[] = []
  let status = 401
  const http = createServer((req, res) => {
    methods.push(req.method ?? "")
    res.writeHead(status).end("Denied")
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  t.after(async () => { http.closeAllConnections(); await http[Symbol.asyncDispose]() })
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`

  await assert.rejects(probeMcpHttpProtocol({ url, headers: {} }, AbortSignal.timeout(5_000)), /401|POSTing/u)
  assert.deepEqual(methods, ["POST"], "401 must not fall back to GET SSE")

  methods.length = 0
  status = 403
  await assert.rejects(probeMcpHttpProtocol({ url, headers: {} }, AbortSignal.timeout(5_000)), /403|POSTing/u)
  assert.deepEqual(methods, ["POST"], "403 must not fall back to GET SSE")

  methods.length = 0
  status = 404
  await assert.rejects(probeMcpHttpProtocol({ url, headers: {} }, AbortSignal.timeout(5_000)), /Streamable HTTP.*SSE/u)
  assert.deepEqual(methods, ["POST", "GET"])
})

test("probe cleanup stays within the probe timeout budget when DELETE hangs", async t => {
  const sessionId = randomUUID()
  let deleteSawRequest = false
  const cleanupErrors = t.mock.method(console, "error", () => {})
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId })
  const server = new Server({ name: "hung-delete-probe-fixture", version: "1" }, { capabilities: { tools: {} } })
  await server.connect(transport)
  const http = createServer((req, res) => {
    if (req.method === "DELETE") { deleteSawRequest = true; return }
    void transport.handleRequest(req, res).catch(error => res.writeHead(500).end(String(error)))
  })
  http.listen(0, "127.0.0.1"); await once(http, "listening")
  t.after(async () => {
    await server.close()
    http.closeAllConnections()
    await http[Symbol.asyncDispose]()
  })
  const started = Date.now()
  const detected = await probeMcpHttpProtocol(
    { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, headers: {} },
    AbortSignal.timeout(400),
    400,
  )
  const elapsed = Date.now() - started
  assert.equal(detected, "streamable-http")
  assert.equal(deleteSawRequest, true)
  assert.ok(elapsed < 1_500, `expected hung DELETE to abort within probe budget, took ${elapsed}ms`)
  assert.equal(cleanupErrors.mock.callCount(), 1)
})

for (const cleanup of ["acknowledge", "hang"] as const) test(`aborted HTTP calls delete their session with bounded cleanup (${cleanup})`, { timeout: 15_000 }, async t => {
  const controller = new AbortController()
  let markInvoked!: () => void
  const invoked = new Promise<void>(resolve => { markInvoked = resolve })
  const sessionId = randomUUID()
  const deleted: { sessionId: string | string[] | undefined; authorization: string | undefined }[] = []
  const cleanupErrors = t.mock.method(console, "error", () => {})
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId })
  const server = new Server({ name: "abort-fixture", version: "1" }, { capabilities: { tools: {} } })
  server.setRequestHandler(CallToolRequestSchema, async (_request, { signal }) => {
    markInvoked()
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    return { content: [] }
  })
  await server.connect(transport)
  const http = createServer((req, res) => {
    if (req.method === "DELETE") {
      deleted.push({ sessionId: req.headers["mcp-session-id"], authorization: req.headers.authorization })
      if (cleanup === "hang") return
    }
    void transport.handleRequest(req, res).catch(error => res.writeHead(500).end(String(error)))
  })
  http.listen(0, "127.0.0.1"); await once(http, "listening")
  t.after(async () => {
    await server.close()
    http.closeAllConnections()
    await http[Symbol.asyncDispose]()
  })
  const invocation = invokeMcp({
    transport: "http", protocol: "streamable-http", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, headers: { Authorization: "Bearer saved-secret" },
  }, { kind: "call", name: "pending", arguments: {} }, controller.signal, async () => {})
  const rejected = assert.rejects(invocation, /daemon is stopping/)
  await invoked
  controller.abort(new Error("daemon is stopping"))
  // A non-responsive DELETE must still let the original call settle and close locally.
  await rejected
  assert.deepEqual(deleted, [{ sessionId, authorization: "Bearer saved-secret" }])
  assert.equal(cleanupErrors.mock.callCount(), cleanup === "hang" ? 1 : 0)
})

test("probeMcpHttpProtocol respects explicit protocol overrides and cached detectedProtocol hints", async t => {
  const httpFixture = await startNetworkFixture(t, "http")
  const sseFixture = await startNetworkFixture(t, "sse")

  assert.equal(
    await probeMcpHttpProtocol(
      { url: httpFixture.url, headers: { Authorization: "Bearer saved-secret" }, protocol: "streamable-http" },
      AbortSignal.timeout(5_000),
    ),
    "streamable-http",
  )
  await assert.rejects(
    probeMcpHttpProtocol(
      { url: sseFixture.url, headers: { Authorization: "Bearer saved-secret" }, protocol: "streamable-http" },
      AbortSignal.timeout(5_000),
    ),
  )

  assert.equal(
    await probeMcpHttpProtocol(
      { url: sseFixture.url, headers: { Authorization: "Bearer saved-secret" }, protocol: "sse" },
      AbortSignal.timeout(5_000),
    ),
    "sse",
  )
  await assert.rejects(
    probeMcpHttpProtocol(
      { url: httpFixture.url, headers: { Authorization: "Bearer saved-secret" }, protocol: "sse" },
      AbortSignal.timeout(5_000),
    ),
  )

  // Auto mode with a stale SSE hint tries GET first and upgrades to Streamable HTTP.
  httpFixture.requests.length = 0
  assert.equal(
    await probeMcpHttpProtocol(
      { url: httpFixture.url, headers: { Authorization: "Bearer saved-secret" }, detectedProtocol: "sse" },
      AbortSignal.timeout(5_000),
    ),
    "streamable-http",
  )
  assert.equal(httpFixture.requests[0]?.method, "GET")
  assert.equal(httpFixture.requests[1]?.method, "POST")
})
