import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { type TestContext } from "node:test"
import type { AgentActor } from "@deskfleet/protocol/agent"
import { AgentSessionNotFoundError } from "../agent/store.ts"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"
import { McpServers } from "./servers.ts"
import { RemoteMcp } from "./remote.ts"
import { readRemoteAgentSettings, writeRemoteAgentSettings } from "../machine/host-settings.ts"

const target = { teamId: "team", machineId: "target" }
const source = { teamId: "team", machineId: "source", sessionId: "source-session" }
const actor = { kind: "user" as const, userId: "user", deviceId: "login", sourceMachine: { id: "source", originId: "origin" } }
const noAccess = { allowPortForwarding: false, allowRead: false, allowOperate: false, allowSessions: false, allowWorkspaces: false }
const fullAccess = { allowPortForwarding: false, allowRead: true, allowOperate: true, allowSessions: true, allowWorkspaces: true }

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "df-remote-mcp-"))
  const servers = new McpServers(directory)
  await servers.init()
  const output = join(directory, "result.json")
  const config = await servers.create({ name: "fixture", enabled: true, transport: "stdio", command: process.execPath,
    args: [fileURLToPath(new URL("../../../../packages/mcp/src/fixtures/remote-server.ts", import.meta.url))], env: { DESKFLEET_TEST_OUTPUT: output, PRIVATE_SECRET: "never-disclose" } })
  const calls: unknown[] = []
  const sessions = [
    makeTestSessionRecord("session", { workspaceId: "workspace" }),
    makeTestSessionRecord("standalone"),
  ]
  const snapshots = new Map(sessions.map(s => [s.id, makeTestSnapshot(s)]))
  const operations = makeTestOperations({
    mcpServers: servers,
    catalog: {
      native: { snapshot: async () => ({ machineId: "local-target", workspaces: [{ id: "workspace", worktrees: [] }], sessions: [] }) },
      handle: async (request: unknown) => {
        calls.push(["catalog", request])
        return { id: "created-workspace", ...(request as { params: Record<string, unknown> }).params }
      },
    },
    providers: { metadata: () => ({ providers: [{ id: "agent", name: "Agent" }] }) },
    agents: {
      journal: {
        command: async () => null,
        list: async () => sessions,
        read: async (id: string) => {
          const snap = snapshots.get(id)
          if (!snap) throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
          return snap
        },
      },
      handle: async (method: string, params: Record<string, unknown>, ...args: unknown[]) => {
        calls.push([method, params, ...args])
        if (method === "_deskfleet/agent/configuration") {
          return {
            provider: { id: params.provider, name: "Agent" },
            models: { id: "model", currentValue: (params.model as string | undefined) ?? "m1", options: [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }] },
            reasoningEfforts: null,
            modes: null,
            configOptions: [{ id: "model", category: "model", name: "Model", type: "select", currentValue: "m1", options: [] }],
            matrix: { configurations: [], transitions: [], complete: true },
          }
        }
        if (method === "_deskfleet/session/create") {
          const rec = makeTestSessionRecord("created-session", { workspaceId: params.workspaceId as string | undefined })
          const snap = makeTestSnapshot(rec)
          snapshots.set(rec.id, snap)
          return snap
        }
        if (method === "_deskfleet/session/switch-agent") return makeTestSnapshot(makeTestSessionRecord(String(params.sessionId), { provider: String(params.provider) }))
        if (method === "_deskfleet/session/configure") return { provider: { id: "agent", name: "Agent" }, models: null, reasoningEfforts: null, modes: null }
        if (method === "_deskfleet/input/submit") return { operationId: params.operationId, commandId: "cmd-1", sessionId: params.sessionId, inputId: "in-1" }
        return { conversation: "hello" }
      },
    },
  })
  const service = new RemoteMcp(directory, operations)
  t.after(async () => { service.close(); await rm(directory, { recursive: true, force: true }) })
  const call = (operation: string, args: Record<string, unknown> = {}) => service.handle("remoteMcp", { source, operation, arguments: args }, actor, target)
  return { directory, output, service, operations, servers, config, calls, call }
}

test("remote access defaults off, persists across readers, and disabling immediately blocks requests", async t => {
  const f = await fixture(t)
  assert.deepEqual(await readRemoteAgentSettings(f.directory), { ...noAccess, allowSuperAgent: false, allowLocalCrossWorkspace: false })
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", source, actor, target), noAccess)
  for (const method of ["machine", "providerConfiguration", "sessions", "session", "history", "sessionCreate", "sessionSend", "workspaceCreate", "mcpServers", "mcpTools", "mcpCall", "filesRead", "filesWrite"]) await assert.rejects(f.call(method), /does not allow/)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: false })
  await assert.rejects(f.call("sessionCreate", { requestId: randomUUID(), provider: "agent" }), /start or message Sessions/)
  await assert.rejects(f.call("sessionSend", { requestId: randomUUID(), sessionId: "session", prompt: "hello" }), /start or message Sessions/)
  await assert.rejects(f.call("workspaceCreate", { name: "Repo", directories: [{ path: "/srv/repo" }] }), /create Workspaces/)
  assert.deepEqual(await f.call("providerConfiguration", { provider: "agent", configuration: { model: "m2" } }), {
    provider: { id: "agent", name: "Agent" },
    models: { id: "model", currentValue: "m2", options: [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }] },
    reasoningEfforts: null,
    modes: null,
  })
  assert.partialDeepStrictEqual(await f.call("sessions", { workspaceId: "workspace" }), [
    { id: "session", workspaceId: "workspace", runtime: { runState: "idle", busy: false } },
  ])
  assert.deepEqual(await f.call("session", { sessionId: "session" }), { conversation: "hello" })
  await f.call("history", { sessionId: "session", afterSeq: "17", limit: 10 })
  assert.deepEqual(f.calls[2], ["_deskfleet/session/history", { sessionId: "session", afterSeq: "17", limit: 10 }, actor])
  assert.deepEqual(await f.call("mcpServers"), [{ id: f.config.id, name: "fixture", transport: "stdio" }])
  assert.doesNotMatch(JSON.stringify(await f.call("machine")), /never-disclose|PRIVATE_SECRET/)
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: false })
  await assert.rejects(f.call("sessions"), /does not allow/)
  await writeFile(join(f.directory, "config.json"), '{"remoteAgents":{"allowRead":"true","allowOperate":false}}')
  await assert.rejects(f.call("sessions"), /boolean/)
})

test("real MCP discovery paginates; even a read-only tool needs operate permission; results preserve errors", async t => {
  const f = await fixture(t)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: false })
  const page = await f.call("mcpTools", { serverId: f.config.id }) as { tools: { name: string }[]; nextCursor: string }
  assert.equal(page.tools[0]?.name, "record")
  const next = await f.call("mcpTools", { serverId: f.config.id, cursor: page.nextCursor }) as { tools: { name: string }[] }
  assert.equal(next.tools[0]?.name, "second")
  await assert.rejects(f.call("mcpCall", { serverId: f.config.id, name: "record", arguments: {} }), /operate/)
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: true })
  await assert.rejects(f.call("sessions"), /read it/)
  await assert.rejects(f.call("sessionCreate", { requestId: randomUUID(), provider: "agent" }), /start or message Sessions/)
  assert.deepEqual(await f.call("mcpCall", { serverId: f.config.id, name: "record", arguments: { text: "from source" } }), {
    content: [{ type: "text", text: "recorded" }], structuredContent: { recorded: true },
  })
  const recorded = JSON.parse(await readFile(f.output, "utf8"))
  assert.deepEqual(recorded.arguments, { text: "from source" })
  // Windows may report the inherited temporary directory using its short path.
  assert.equal(await realpath(recorded.cwd), await realpath(f.directory))
  assert.equal((await f.call("mcpCall", { serverId: f.config.id, name: "fail", arguments: {} }) as { isError: boolean }).isError, true)
  const autoHttp = await f.servers.create({ name: "remote-http", enabled: true, transport: "http", url: "https://auto.example.test/mcp", headers: {} })
  const autoService = new RemoteMcp(f.directory, f.operations, async (connection, _request, _signal, authorize, onDetectedProtocol) => {
    assert.equal(connection.transport, "http")
    await authorize()
    await onDetectedProtocol?.("sse")
    await authorize()
    return { tools: [{ name: "auto-tool" }] }
  })
  const autoTools = await autoService.handle("remoteMcp", { source, operation: "mcpTools", arguments: { serverId: autoHttp.id } }, actor, target) as { tools: { name: string }[] }
  assert.equal(autoTools.tools[0]?.name, "auto-tool")
  const updatedAuto = f.servers.snapshot().servers.find(server => server.id === autoHttp.id)
  assert.equal(updatedAuto?.transport === "http" ? updatedAuto.detectedProtocol : undefined, "sse")
  autoService.close()
  await f.servers.remove(autoHttp.id)
  const { id, ...input } = f.config
  await f.servers.update(id, { ...input, enabled: false })
  await assert.rejects(f.call("mcpTools", { serverId: id }), /not found/)
  await f.servers.remove(f.config.id)
  await assert.rejects(f.call("mcpTools", { serverId: f.config.id }), /not found/)
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: false, allowSessions: true })
  assert.partialDeepStrictEqual(await f.call("sessionCreate", { requestId: randomUUID(), workspaceId: "workspace", provider: "agent", context: "worktree", title: "Remote task", prompt: "Build and test" }), { conversation: "hello" })
  assert.deepEqual({ ...(f.calls[0] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    workspaceId: "workspace", operationId: "op", title: "Remote task", provider: "agent", context: "worktree", yolo: false,
    origin: { kind: "delegated", sessionId: "source-session", machineId: "source" },
  })
  assert.partialDeepStrictEqual({ ...(f.calls[1] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "created-session", operationId: "op", content: [{ type: "text", text: "Build and test" }], delivery: "backlog",
  })
  assert.deepEqual(f.calls[2], ["_deskfleet/session/subscribe", { sessionId: "created-session" }, actor])
  await f.call("sessionCreate", { requestId: randomUUID(), provider: "agent" })
  assert.deepEqual({ ...(f.calls[3] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    operationId: "op", provider: "agent", context: "directory", yolo: false,
    origin: { kind: "delegated", sessionId: "source-session", machineId: "source" },
  })
  await f.call("sessionCreate", { requestId: randomUUID(), provider: "agent", yolo: true })
  assert.deepEqual({ ...(f.calls[4] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    operationId: "op", provider: "agent", context: "directory", yolo: true,
    origin: { kind: "delegated", sessionId: "source-session", machineId: "source" },
  })
  const sent = await f.call("sessionSend", { requestId: randomUUID(), sessionId: "created-session", prompt: "Continue" }) as { sessionId: string; inputId: string }
  assert.equal(sent.sessionId, "created-session")
  assert.equal(sent.inputId, "in-1")
  // Session permission also permits inspecting provider configuration and configuring/switching on send.
  assert.deepEqual(await f.call("providerConfiguration", { provider: "agent", workspaceId: "workspace" }), {
    provider: { id: "agent", name: "Agent" },
    models: { id: "model", currentValue: "m1", options: [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }] },
    reasoningEfforts: null,
    modes: null,
  })
  const configuredSendIndex = f.calls.length
  await f.call("sessionSend", {
    requestId: randomUUID(),
    sessionId: "created-session",
    prompt: "Use new model",
    provider: "claude-code",
    configuration: { model: "m2", configValues: { fast: true } },
  })
  assert.equal((f.calls[configuredSendIndex] as unknown[])[0], "_deskfleet/session/switch-agent")
  assert.equal((f.calls[configuredSendIndex + 1] as unknown[])[0], "_deskfleet/session/configure")
  assert.equal((f.calls[configuredSendIndex + 2] as unknown[])[0], "_deskfleet/input/submit")
  await assert.rejects(f.call("sessionCreate", { requestId: randomUUID(), provider: "agent", context: "worktree" }), /home directory/)
  await assert.rejects(f.call("sessionSend", { requestId: randomUUID(), sessionId: "created-session", prompt: "Steer", turnId: "t1" }), /steer/)
  await assert.rejects(f.call("workspaceCreate", { name: "Repo", directories: [{ path: "/srv/repo" }] }), /create Workspaces/)

  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: false, allowSessions: false, allowWorkspaces: true })
  await assert.rejects(f.call("providerConfiguration", { provider: "agent" }), /does not allow/)
  assert.deepEqual(await f.call("machine"), {
    catalog: { machineId: "local-target", workspaces: [{ id: "workspace", worktrees: [] }], sessions: [] },
    providers: { providers: [{ id: "agent", name: "Agent" }] },
    access: { ...noAccess, allowWorkspaces: true },
  })
  await assert.rejects(f.call("sessions"), /read it/)
  await assert.rejects(f.call("sessionCreate", { requestId: randomUUID(), provider: "agent" }), /start or message Sessions/)
  const workspaceCallIndex = f.calls.length
  assert.deepEqual(await f.call("workspaceCreate", { name: "Remote repo", directories: [{ path: "/srv/repo" }] }), {
    id: "created-workspace", name: "Remote repo", directories: [{ path: "/srv/repo" }],
  })
  assert.deepEqual(f.calls[workspaceCallIndex], ["catalog", { method: "workspaceCreate", params: { name: "Remote repo", directories: [{ path: "/srv/repo" }] } }])
  await assert.rejects(f.call("workspaceCreate", { name: "Dupes", directories: [{ path: "/srv/repo" }, { path: "/srv/repo" }] }), /unique/)
})

test("only an explicit machine port opt-in allows delegated peers, without disclosing other machine data", async t => {
  const f = await fixture(t)
  const byoa = { ...source, kind: "superAgent" }
  const authorize = (from: object, who: AgentActor = actor) =>
    f.service.handle("remoteMcp", { source: from, operation: "portForward", arguments: {} }, who, target)
  await writeRemoteAgentSettings(f.directory, { ...fullAccess, allowSuperAgent: true })
  await assert.rejects(f.call("portForward"), /forward TCP ports/)
  await assert.rejects(authorize(byoa), /forward TCP ports/)
  const portsOnly = { ...noAccess, allowPortForwarding: true }
  await writeRemoteAgentSettings(f.directory, portsOnly)
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", source, actor, target), portsOnly)
  assert.deepEqual(await authorize(source), { allowed: true })
  await assert.rejects(f.call("portForward", { action: "create" }), /Unrecognized key/)
  await assert.rejects(f.call("machine"), /does not allow/)
  await assert.rejects(authorize({ teamId: "team", sessionId: "hosted", kind: "superAgent" },
    { kind: "user", userId: "user", deviceId: "login" }), /source machine/)
  await writeRemoteAgentSettings(f.directory, noAccess)
  await assert.rejects(authorize(source), /forward TCP ports/)
})

test("file peer consent follows read and operate access without moving list payloads onto WebRTC", async t => {
  const f = await fixture(t)
  const consent = (args: Record<string, unknown> = {}) =>
    f.service.handle("remoteMcp", { source, operation: "filePeer", arguments: args }, actor, target)
  await assert.rejects(consent(), /does not allow/)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: false })
  assert.deepEqual(await consent({ access: "read" }), { allowed: true, allowRead: true, allowOperate: false })
  await assert.rejects(consent({ access: "write" }), /operate/)
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: true })
  assert.deepEqual(await consent({ access: "write" }), { allowed: true, allowRead: true, allowOperate: true })
  // allowSuperAgent alone does not authorize an ordinary machine peer.
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  await assert.rejects(consent({ access: "read" }), /does not allow/)
  const byoa = { ...source, kind: "superAgent" as const }
  assert.deepEqual(await f.service.handle("remoteMcp", {
    source: byoa, operation: "filePeer", arguments: { access: "write" },
  }, actor, target), { allowed: true, allowRead: true, allowOperate: true })
  await assert.rejects(f.service.handle("remoteMcp", {
    source: { teamId: "team", sessionId: "hosted", kind: "superAgent" }, operation: "filePeer", arguments: {},
  }, { kind: "user", userId: "user", deviceId: "login" }, target), /source machine/)
})

test("a permission change during MCP startup prevents tool dispatch", async t => {
  const f = await fixture(t)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: true })
  const service = new RemoteMcp(f.directory, f.operations, async (_connection, _request, _signal, authorize) => {
    await authorize()
    await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: false })
    await authorize()
    assert.fail("revoked tool must not execute")
  })
  await assert.rejects(service.handle("remoteMcp", { source, operation: "mcpCall", arguments: { serverId: f.config.id, name: "record" } }, actor, target), /operate/)
})

test("a hosted Super Agent dispatches Sessions under the initiating user and live target consent", async t => {
  const f = await fixture(t)
  const hosted = { kind: "superAgent", teamId: target.teamId, sessionId: "cloud-session" }
  const user = { kind: "user" as const, userId: "bob", deviceId: "login-bob" }
  const call = (operation: string, args: Record<string, unknown> = {}) =>
    f.service.handle("remoteMcp", { source: hosted, operation, arguments: args }, user, target)
  const create = () => call("sessionCreate", { requestId: randomUUID(), provider: "agent", prompt: "Run the checks" })
  const settingsPath = join(f.directory, "remote-agent-settings.json")
  await rm(join(f.directory, "config.json"), { force: true })
  await writeFile(settingsPath, JSON.stringify(fullAccess))
  assert.deepEqual(await readRemoteAgentSettings(f.directory), { ...fullAccess, allowSuperAgent: false, allowLocalCrossWorkspace: false })
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", hosted, user, target), noAccess)
  await assert.rejects(create(), /start or message Sessions/)
  await writeFile(settingsPath, '{"allowSuperAgent":true}')
  assert.deepEqual(await readRemoteAgentSettings(f.directory), { ...noAccess, allowSuperAgent: true, allowLocalCrossWorkspace: false })
  await writeFile(settingsPath, '{"allowLocalCrossWorkspace":true}')
  assert.deepEqual(await readRemoteAgentSettings(f.directory), { ...noAccess, allowSuperAgent: false, allowLocalCrossWorkspace: true })
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", source, actor, target), noAccess)
  await writeFile(settingsPath, '{"allowSuperAgent":true}')
  assert.partialDeepStrictEqual(await f.service.handle("remoteMcpDiscover", hosted, user, target), fullAccess)
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", source, actor, target), noAccess)
  await assert.rejects(f.call("sessionCreate", { requestId: randomUUID(), provider: "agent" }), /start or message Sessions/)
  assert.deepEqual((await call("machine") as { access: unknown }).access, fullAccess)
  assert.partialDeepStrictEqual(await call("sessions", { workspaceId: "workspace" }), [
    { id: "session", workspaceId: "workspace", runtime: { runState: "idle", busy: false } },
  ])
  await create()
  const [method, params, author] = f.calls[1] as [string, Record<string, unknown>, unknown]
  assert.equal(method, "_deskfleet/input/submit")
  assert.equal(params.sessionId, "created-session")
  assert.partialDeepStrictEqual(params.content, [{ type: "text", text: "Run the checks", _meta: { "deskfleet/delegation": { source: hosted } } }])
  const hostedSender = { ...user, via: "super_agent_mcp" }
  assert.deepEqual(author, hostedSender)
  await call("sessionSend", { requestId: randomUUID(), sessionId: "created-session", prompt: "Check again" })
  assert.deepEqual((f.calls.at(-1) as unknown[])[2], hostedSender)

  assert.deepEqual(await call("workspaceCreate", { name: "Hosted repo", directories: [{ path: "/srv/repo" }] }), {
    id: "created-workspace", name: "Hosted repo", directories: [{ path: "/srv/repo" }],
  })
  assert.equal((await call("mcpCall", { serverId: f.config.id, name: "record", arguments: {} }) as { structuredContent: { recorded: boolean } }).structuredContent.recorded, true)
  await writeRemoteAgentSettings(f.directory, { ...fullAccess, allowSuperAgent: false })
  assert.deepEqual(await readRemoteAgentSettings(f.directory), { ...fullAccess, allowSuperAgent: false, allowLocalCrossWorkspace: false })
  await assert.rejects(create(), /start or message Sessions/)
  await assert.rejects(f.service.handle("remoteMcpDiscover", hosted, actor, target), /delegated user/)
  await assert.rejects(f.service.handle("remoteMcpDiscover", { ...hosted, teamId: "other" }, user, target), /delegated user/)
  await assert.rejects(f.service.handle("remoteMcpDiscover", { ...hosted, machineId: "forged" }, user, target), /delegated user/)
  await assert.rejects(f.service.handle("remoteMcpDiscover", source, user, target), /delegated user/)

  const byoa = { ...source, kind: "superAgent" as const }
  await writeRemoteAgentSettings(f.directory, { ...noAccess, allowSuperAgent: true })
  assert.partialDeepStrictEqual(await f.service.handle("remoteMcpDiscover", byoa, actor, target), fullAccess)
  await f.service.handle("remoteMcp", { source: byoa, operation: "sessionSend", arguments: { requestId: randomUUID(), sessionId: "session", prompt: "Run checks" } }, actor, target)
  assert.deepEqual((f.calls.at(-1) as unknown[])[2], { ...actor, via: "super_agent_mcp" })
  assert.deepEqual(await f.service.handle("remoteMcpDiscover", source, actor, target), noAccess)
  await writeRemoteAgentSettings(f.directory, { ...noAccess, allowRead: true, allowSuperAgent: false })
  assert.partialDeepStrictEqual(await f.service.handle("remoteMcpDiscover", byoa, actor, target), { ...noAccess, allowRead: true })
  await assert.rejects(f.service.handle("remoteMcpDiscover", byoa, user, target), /delegated user/)
})

test("remote requests cannot cross Teams, impersonate the source, or tunnel Agent messaging", async t => {
  const f = await fixture(t)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: true })
  for (const changed of [{ ...source, teamId: "other" }, { ...source, machineId: "target" }, { ...source, machineId: "forged" }]) {
    await assert.rejects(f.service.handle("remoteMcpDiscover", changed, actor, target), /delegated user/)
  }
  await assert.rejects(f.service.handle("remoteMcpDiscover", source, undefined, target), /delegated user/)
  for (const method of ["_deskfleet/input/submit", "providerRemove", "remoteMcp/mcpCall"]) await assert.rejects(f.call(method), /Unsupported/)
  await assert.rejects(f.call("mcpCall", { serverId: "deskfleet", name: "deskfleet_schedule_run", arguments: {} }), /not found/)
  await assert.rejects(f.call("history", { sessionId: "s", afterSeq: "0", limit: 201 }), /limit/)
  await assert.rejects(f.call("history", { sessionId: "s", afterSeq: "-1" }), /afterSeq/)
  await assert.rejects(f.call("sessions", { userId: "forged" }), /Unrecognized key/i)
  f.service.close()
  await assert.rejects(f.call("sessions"), /stopping/)
})

test("delegated file handles retain their owner's cleanup rights when access changes", async t => {
  const f = await fixture(t)
  await writeRemoteAgentSettings(f.directory, { allowRead: true, allowOperate: true })
  const path = join(f.directory, "notes.txt")
  await writeFile(path, "notes")
  const call = (sessionId: string, operation: "filesRead" | "filesWrite", method: string, params: Record<string, unknown>) =>
    f.service.handle("remoteMcp", { source: { ...source, sessionId }, operation, arguments: { method, params } }, actor, target)
  const { value: { readId } } = await call("reader", "filesRead", "openRead", { path }) as { value: { readId: string } }
  const { value: { transferId } } = await call("writer", "filesWrite", "begin", {
    directory: f.directory, name: "pending.txt", kind: "file", conflict: "ask",
  }) as { value: { transferId: string } }
  await writeRemoteAgentSettings(f.directory, { allowRead: false, allowOperate: false })
  await assert.rejects(call("writer", "filesRead", "closeRead", { readId }), /does not allow/)
  await assert.rejects(call("reader", "filesWrite", "abort", { transferId }), /does not allow/)
  assert.deepEqual(await call("reader", "filesRead", "closeRead", { readId }), { value: null })
  assert.deepEqual(await call("writer", "filesWrite", "abort", { transferId }), { value: null })
})
