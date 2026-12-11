import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AgentMcp } from "../agent/mcp.ts"
import { McpServers } from "./servers.ts"
import { mcpServerInput } from "./server-input.ts"
import type { McpDetectedHttpProtocol, McpServerInput } from "@deskfleet/protocol/mcp-servers"

const stdio: McpServerInput = { name: "filesystem", enabled: true, transport: "stdio", command: process.execPath, args: ["server.mjs"], env: { API_KEY: "private" } }

test("additional MCP servers persist independently and bundled AUV is built-in and toggleable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-settings-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const servers = new McpServers(directory, "/opt/auv/auv")
  await servers.init()
  const seeded = servers.snapshot().servers
  assert.equal(seeded.length, 1)
  assert.equal(seeded[0]?.name, "auv")
  assert.equal(seeded[0]?.builtIn, true)
  assert.equal(seeded[0]?.enabled, true)
  const resolvedAuv = servers.resolve()[0]
  assert.ok(resolvedAuv && !("type" in resolvedAuv))
  assert.ok(resolvedAuv.args.includes("--auv-mcp"))
  assert.deepEqual(resolvedAuv.env, [{ name: "DESKFLEET_AUV_PATH", value: "/opt/auv/auv" }])
  const first = await servers.create(stdio)
  const http = await servers.create({ name: "search", enabled: true, transport: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer private" } })
  await servers.create({ name: "legacy", enabled: false, transport: "http", protocol: "sse", url: "http://localhost:8123/sse", headers: {} })
  const { id: auvId, builtIn: _, ...auvInput } = seeded[0]!
  await servers.update(auvId, { ...auvInput, enabled: false })
  assert.deepEqual(servers.resolve(), [
    { name: "filesystem", command: process.execPath, args: ["server.mjs"], env: [{ name: "API_KEY", value: "private" }] },
    { name: "search", type: "http", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer private" }] },
  ])
  await servers.update(first.id, { ...stdio, enabled: false })
  assert.equal(servers.resolve().length, 1)
  await assert.rejects(servers.remove(auvId), /cannot be removed/)
  const reloaded = new McpServers(directory, "/opt/auv/auv")
  await reloaded.init()
  assert.deepEqual(reloaded.snapshot().servers, servers.snapshot().servers)
  await reloaded.remove(http.id)
  assert.deepEqual(reloaded.resolve(), [])
  const saved = JSON.parse(await readFile(join(directory, "mcp-servers.json"), "utf8")) as { servers: unknown[] }
  assert.equal(saved.servers.length, 3)
})

test("legacy persisted SSE entries migrate in place to HTTP with protocol override", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-migrate-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, "mcp-servers.json"), JSON.stringify({
    servers: [
      { id: "legacy-1", name: "Legacy SSE", enabled: true, transport: "sse", url: "https://legacy.example.test/sse", headers: { Authorization: "Bearer secret" } },
    ],
  }))
  const servers = new McpServers(directory)
  await servers.init()
  assert.deepEqual(servers.snapshot().servers, [{
    id: "legacy-1", name: "Legacy SSE", enabled: true, transport: "http", protocol: "sse", url: "https://legacy.example.test/sse", headers: { Authorization: "Bearer secret" },
  }])
  assert.deepEqual(servers.resolve(), [{
    name: "Legacy SSE", type: "sse", url: "https://legacy.example.test/sse", headers: [{ name: "Authorization", value: "Bearer secret" }],
  }])
  const persisted = JSON.parse(await readFile(join(directory, "mcp-servers.json"), "utf8")) as { servers: Record<string, unknown>[] }
  assert.equal(persisted.servers[0]?.transport, "http")
  assert.equal(persisted.servers[0]?.protocol, "sse")
})

test("auto HTTP servers probe on save and lazily on session resolve, cache without bumping revision, and tolerate offline targets", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-probe-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let probes = 0
  let online = true
  let nextProtocol: McpDetectedHttpProtocol = "sse"
  const servers = new McpServers(directory, undefined, async () => {
    probes++
    if (!online) throw new Error("ECONNREFUSED")
    return nextProtocol
  })
  await servers.init()

  const created = await servers.create({ name: "Auto SSE", enabled: true, transport: "http", url: "https://sse.example.test/mcp", headers: {} })
  assert.equal(probes, 1)
  assert.equal(created.transport, "http")
  assert.equal(created.detectedProtocol, "sse")
  assert.deepEqual(servers.resolve(), [{ name: "Auto SSE", type: "sse", url: "https://sse.example.test/mcp", headers: [] }])

  // Toggling or renaming reuses the cached protocol without re-probing.
  const disabled = await servers.update(created.id, { name: "Auto SSE", enabled: false, transport: "http", url: "https://sse.example.test/mcp", headers: {} })
  assert.equal(probes, 1)
  assert.equal(disabled.transport === "http" ? disabled.detectedProtocol : undefined, "sse")
  const renamed = await servers.update(created.id, { name: "Auto SSE renamed", enabled: true, transport: "http", url: "https://sse.example.test/mcp", headers: {} })
  assert.equal(probes, 1)
  assert.equal(renamed.transport === "http" ? renamed.detectedProtocol : undefined, "sse")

  // Explicit protocol override skips probing and clears detectedProtocol.
  const overridden = await servers.update(created.id, { name: "Auto SSE renamed", enabled: true, transport: "http", protocol: "streamable-http", url: "https://sse.example.test/mcp", headers: {} })
  assert.equal(probes, 1)
  assert.equal(overridden.transport === "http" ? overridden.detectedProtocol : undefined, undefined)
  assert.deepEqual(servers.resolve(), [{ name: "Auto SSE renamed", type: "http", url: "https://sse.example.test/mcp", headers: [] }])

  // Offline targets still save cleanly, then lazily probe on resolveAsync without bumping revision.
  online = false
  const offline = await servers.create({ name: "Offline auto", enabled: true, transport: "http", url: "https://lazy.example.test/mcp", headers: {} })
  assert.equal(probes, 2)
  assert.equal(offline.transport === "http" ? offline.detectedProtocol : undefined, undefined)
  // Offline fallback resolves to Streamable HTTP ("http") until reachable.
  const offlineResolved = servers.resolve().find(s => s.name === "Offline auto")
  assert.equal(offlineResolved && "type" in offlineResolved ? offlineResolved.type : undefined, "http")

  online = true
  nextProtocol = "sse"
  const revisionBefore = servers.snapshot().revision
  const [firstResolve, secondResolve] = await Promise.all([servers.resolveAsync(), servers.resolveAsync()])
  assert.equal(probes, 3, "concurrent resolveAsync calls deduplicate probes for the same target")
  assert.equal(servers.snapshot().revision, revisionBefore, "recording detectedProtocol does not bump settings revision")
  const firstEntry = firstResolve.find(s => s.name === "Offline auto")
  const secondEntry = secondResolve.find(s => s.name === "Offline auto")
  assert.equal(firstEntry && "type" in firstEntry ? firstEntry.type : undefined, "sse")
  assert.equal(secondEntry && "type" in secondEntry ? secondEntry.type : undefined, "sse")
})

test("aborting resolveAsync cancels the underlying probe only when no other waiter remains", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-abort-probe-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const probeSignals: AbortSignal[] = []
  let releaseSecond!: (protocol: McpDetectedHttpProtocol) => void
  const servers = new McpServers(directory, undefined, (_target, signal) => {
    probeSignals.push(signal)
    return new Promise<McpDetectedHttpProtocol>((resolve, reject) => {
      if (probeSignals.length === 2) releaseSecond = resolve
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }, 30_000)
  await servers.init()
  await servers.create({ name: "Slow auto", enabled: false, transport: "http", url: "https://slow.example.test/mcp", headers: {} })
  const created = servers.snapshot().servers[0]!
  await servers.update(created.id, { name: "Slow auto", enabled: false, transport: "http", url: "https://slow.example.test/mcp", headers: {} })
  // Enable via a second McpServers instance without probing on save so resolveAsync owns the probe.
  await writeFile(join(directory, "mcp-servers.json"), JSON.stringify({
    servers: [{ id: created.id, name: "Slow auto", enabled: true, transport: "http", url: "https://slow.example.test/mcp", headers: {} }],
  }))
  await servers.init()

  const sole = new AbortController()
  const firstCall = servers.resolveAsync(sole.signal)
  assert.equal(probeSignals.length, 1)
  sole.abort(new Error("stop startup"))
  await assert.rejects(firstCall, /stop startup/)
  assert.equal(probeSignals[0]?.aborted, true, "sole waiter abort cancels the underlying probe")

  const callerA = new AbortController()
  const callerB = new AbortController()
  const pendingA = servers.resolveAsync(callerA.signal)
  const pendingB = servers.resolveAsync(callerB.signal)
  assert.equal(probeSignals.length, 2, "concurrent callers share one probe")
  callerA.abort(new Error("caller A stopped"))
  await assert.rejects(pendingA, /caller A stopped/)
  assert.equal(probeSignals[1]?.aborted, false, "second active waiter keeps the shared probe alive")
  releaseSecond("sse")
  const resolved = await pendingB
  const entry = resolved.find(s => s.name === "Slow auto")
  assert.equal(entry && "type" in entry ? entry.type : undefined, "sse")
})

test("built-in deskfleet and auv MCP servers cannot be replaced by additional-server settings", async t => {
  for (const name of ["deskfleet", " Deskfleet ", "DESKFLEET", "auv", " AUV "]) {
    assert.throws(() => mcpServerInput({ ...stdio, name }), /always enabled|built-in/)
  }
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-built-in-"))
  const servers = new McpServers(directory)
  await servers.init()
  const extra = await servers.create({ ...stdio, enabled: false })
  const mcp = new AgentMcp({ servers: () => servers.resolve(), async authorize() {}, async dispatch() {} })
  await mcp.init()
  t.after(async () => { await mcp.close(); await rm(directory, { recursive: true, force: true }) })
  const actor = { kind: "user" as const, userId: "u1", deviceId: "login1" }
  const original = await mcp.lease("2", "3", actor)
  assert.deepEqual(original.servers.map(server => server.name), ["deskfleet"])
  await servers.update(extra.id, stdio)
  const changed = await mcp.lease("2", "3", actor)
  assert.deepEqual(changed.servers.map(server => server.name), ["deskfleet", "filesystem"])
  assert.deepEqual((await mcp.lease("2", "3", { kind: "local_token" })).servers.map(server => server.name), ["filesystem"])
  assert.deepEqual(original.servers.map(server => server.name), ["deskfleet"])
  assert.throws(() => servers.create({ ...stdio, name: "Deskfleet" }), /always enabled/)
  await assert.rejects(servers.create({ ...stdio, name: "FileSystem" }), /already exists/)
  original.close(); changed.close()
})

test("MCP settings reject malformed process arguments, credentials, URLs, and protocols", () => {
  assert.throws(() => mcpServerInput({ ...stdio, command: "relative-command" }), /absolute executable/)
  assert.throws(() => mcpServerInput({ ...stdio, args: ["bad\0argument"] }), /arguments/)
  assert.throws(() => mcpServerInput({ name: "web", enabled: true, transport: "http", url: "https://user:secret@example.com/mcp", headers: {} }), /credentials in headers/)
  assert.throws(() => mcpServerInput({ name: "web", enabled: true, transport: "http", url: "https://example.com/mcp", headers: { Authorization: "bad\nheader" } }), /setting value/)
  assert.throws(() => mcpServerInput({ name: "web", enabled: true, transport: "http", protocol: "websocket", url: "https://example.com/mcp", headers: {} }), /Unknown MCP HTTP protocol/)
  assert.throws(() => mcpServerInput({ name: "web", enabled: true, transport: "sse", url: "https://example.com/mcp", headers: {} }), /Unknown MCP transport/)
})
