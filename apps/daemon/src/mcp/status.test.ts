import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { McpServers } from "./servers.ts"
import { McpServerInspector } from "./status.ts"
import type { McpServerInput } from "@deskfleet/protocol/mcp-servers"

const fixture: McpServerInput = {
  name: "fixture",
  enabled: true,
  transport: "stdio",
  command: process.execPath,
  args: [fileURLToPath(new URL("../../../../packages/mcp/src/fixtures/remote-server.ts", import.meta.url))],
  env: {},
}

async function setup(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "df-mcp-status-"))
  const servers = new McpServers(directory)
  await servers.init()
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, servers }
}

test("status connects with saved settings, paginates tools, and reports a disabled server without launching it", async t => {
  const { directory, servers } = await setup(t)
  const fixtureServer = await servers.create(fixture)
  const disabled = await servers.create({ ...fixture, name: "disabled", enabled: false, command: join(directory, "missing-mcp") })
  const inspector = new McpServerInspector(servers, directory)
  t.after(() => inspector.close())

  assert.deepEqual(await inspector.inspect(fixtureServer.id), {
    status: "connected",
    tools: [
      { name: "record", title: "Record", description: "Fixture tool" },
      { name: "second", title: "Second tool", description: "Second fixture tool" },
    ],
  })
  assert.deepEqual(await inspector.inspect(disabled.id), { status: "disconnected", tools: [] })
  await assert.rejects(inspector.inspect("missing-server"), /not found/u)
  await assert.rejects(inspector.inspect("../invalid"), /Invalid MCP server ID/u)
})

test("status reports connection failures as disconnected with the reason", async t => {
  const { directory, servers } = await setup(t)
  const failing = await servers.create({ ...fixture, name: "failing", command: process.execPath, args: ["-e", "process.exit(1)"], env: {} })
  const inspector = new McpServerInspector(servers, directory)
  t.after(() => inspector.close())
  const result = await inspector.inspect(failing.id)
  assert.equal(result.status, "disconnected")
  assert.deepEqual(result.tools, [])
  assert.ok(result.error && result.error.length > 0)
})

test("status rejects a check whose server settings changed while connecting", async t => {
  const { directory, servers } = await setup(t)
  const created = await servers.create(fixture)
  let release!: () => void
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const inspector = new McpServerInspector(servers, directory, {
    list: async (_connection, _signal, authorize) => {
      await authorize()
      entered()
      await new Promise<void>(resolve => { release = resolve })
      return [{ name: "stale-tool" }]
    },
  })
  t.after(() => inspector.close())
  const pending = inspector.inspect(created.id)
  await waiting
  const { id: _id, ...input } = created
  await servers.update(created.id, { ...input, name: "renamed" })
  release()
  const result = await pending
  assert.equal(result.status, "disconnected")
  assert.deepEqual(result.tools, [])
  assert.match(result.error ?? "", /settings changed/u)
})

test("status stops in-flight checks when the inspector closes", async t => {
  const { directory, servers } = await setup(t)
  const created = await servers.create(fixture)
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const inspector = new McpServerInspector(servers, directory, {
    list: (_connection, signal, authorize) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      void authorize().then(() => entered())
    }),
  })
  const pending = inspector.inspect(created.id)
  await waiting
  inspector.close()
  await assert.rejects(pending, /stopping/u)
})

test("status inspection invalidates session availability cache and still reports real disconnect reasons", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-mcp-status-cache-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(console, "warn", () => {})
  let online = false
  let probes = 0
  const servers = new McpServers(directory, undefined, async () => {
    probes++
    if (!online) throw new Error("mDNS lookup timed out")
    return "streamable-http"
  }, 1_000, { availabilityTtlMs: 60_000 })
  await servers.init()
  const httpServer = await servers.create({
    name: "HomeAssistant",
    enabled: true,
    transport: "http",
    protocol: "streamable-http",
    url: "http://homeassistant.local:8123/api/mcp",
    headers: {},
  })

  // First session resolve filters it out and populates the unavailable cache.
  assert.deepEqual(await servers.resolveAsync(), [])
  assert.equal(probes, 1)
  assert.deepEqual(await servers.resolveAsync(), [])
  assert.equal(probes, 1, "cached unavailable state avoids immediate re-probe")

  // Settings inspector still reports disconnected with the real failure reason.
  const inspector = new McpServerInspector(servers, directory, {
    list: async () => {
      if (!online) throw new Error("getaddrinfo ENOTFOUND homeassistant.local")
      return [{ name: "ha_turn_on" }]
    },
  })
  t.after(() => inspector.close())
  assert.deepEqual(await inspector.inspect(httpServer.id), {
    status: "disconnected",
    tools: [],
    error: "getaddrinfo ENOTFOUND homeassistant.local",
  })

  // Once the server recovers and status is refreshed, the session availability cache is invalidated immediately.
  online = true
  assert.deepEqual(await inspector.inspect(httpServer.id), {
    status: "connected",
    tools: [{ name: "ha_turn_on" }],
  })
  const resolved = await servers.resolveAsync()
  assert.equal(probes, 2, "inspect invalidated cached unavailability before TTL elapsed")
  assert.deepEqual(resolved.map(server => server.name), ["HomeAssistant"])
})
