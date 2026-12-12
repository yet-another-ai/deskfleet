import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { openInMemoryCatalog } from "@deskfleet/native"
import { gatewayInvoker } from "@deskfleet/mcp"
import { AgentMcp, type AgentMcpLease } from "./mcp.ts"
import { AgentSessions } from "./sessions.ts"
import type { AgentActor, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ComposerReferenceResult } from "@deskfleet/protocol/composer-reference"
import type { AgentClient, AgentConnection, AgentProvider } from "../acp/connection.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { dispatchMcp } from "../mcp/dispatch.ts"
import { isCurrentMcpAssignment } from "../mcp/delegation.ts"
import type { MachineOperations } from "../machine/operations.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { RemoteMcp } from "../mcp/remote.ts"
import { SessionResultDelivery } from "../mcp/results.ts"
import { AgentProviders } from "../providers/providers.ts"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"

const actor: AgentActor = { kind: "user", userId: "u1", deviceId: "login1" }
function credentials(lease: AgentMcpLease) {
  const server = lease.servers[0]!
  assert.ok("env" in server)
  const env = Object.fromEntries(server.env.map(value => [value.name, value.value]))
  return { endpoint: env.DESKFLEET_MCP_ENDPOINT!, token: env.DESKFLEET_MCP_TOKEN! }
}
function invoke(lease: AgentMcpLease) {
  const { endpoint, token } = credentials(lease)
  return gatewayInvoker(endpoint, token)
}

test("delegation is reauthorized per call, bound to its originating scope and revoked with the lease", async t => {
  const accepted: unknown[] = []
  let authorized = true
  let checks = 0
  const gateway = new AgentMcp({
    async authorize(requestActor, scope) { checks++; assert.deepEqual(requestActor, actor); assert.deepEqual(scope, { sessionId: "2", workspaceId: "3" }); if (!authorized) throw new Error("Membership revoked") },
    async dispatch(method, params, requestActor, scope) { accepted.push({ method, params, actor: requestActor, scope }); return "ok" },
  })
  await gateway.init()
  t.after(() => gateway.close())
  assert.deepEqual((await gateway.lease("2", "3", { kind: "local_token" })).servers, [])
  const lease = await gateway.lease("2", "3", { ...actor, via: "super_agent_mcp" })
  const call = invoke(lease)
  assert.equal(await call("deskfleet_context", {}), "ok")
  assert.equal(checks, 1)
  assert.deepEqual(accepted, [{ method: "catalogList", params: {}, actor, scope: { sessionId: "2", workspaceId: "3" } }])
  authorized = false
  await assert.rejects(call("deskfleet_context", {}), /Membership revoked/)
  assert.equal(accepted.length, 1)
  lease.close()
  await assert.rejects(call("deskfleet_context", {}), /expired/)
})

test("a lease revoked during central authorization cannot dispatch, and callers cannot inject authority", async t => {
  let entered!: () => void
  const checking = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  let dispatched = false
  const gateway = new AgentMcp({ async authorize() { entered(); await barrier }, async dispatch() { dispatched = true } })
  await gateway.init()
  t.after(() => gateway.close())
  const lease = await gateway.lease("2", "3", actor)
  const { endpoint, token } = credentials(lease)
  const response = await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "deskfleet_context", actor: { kind: "user", userId: "other" } }) })
  assert.equal(response.status, 400)
  const pending = invoke(lease)("deskfleet_context", {})
  await checking
  lease.close(); release()
  await assert.rejects(pending, /delegation has ended/)
  assert.equal(dispatched, false)
})

class Provider implements AgentProvider {
  id = "codex"
  client?: AgentClient
  servers: acp.McpServer[][] = []
  httpSupported = false
  async connect(_config: unknown, client: AgentClient): Promise<AgentConnection> {
    this.client = client
    return {
      initialization: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: this.httpSupported } } },
      newSession: async params => { this.servers.push(params.mcpServers); return { sessionId: "provider-session" } },
      resume: async params => { this.servers.push(params.mcpServers ?? []); return {} },
      setConfigOption: async () => ({ configOptions: [] }), prompt: async () => ({ stopReason: "end_turn" }),
      steer: async () => ({ outcome: "inactive" }), cancel: async () => {}, close: async () => {},
    }
  }
}

for (const path of ["local", "remote", "hosted"] as const) {
  test(`the ${path} Super Agent answers its worker's live form and receives the finished turn`, { timeout: 15_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-answers-"))
    const catalog = new DaemonCatalog(directory)
    await catalog.init((_, name) => openInMemoryCatalog(name))
    const workspaceId = (await catalog.native.createWorkspace("Project", [{ path: directory }])).id
    const provider = new Provider()
    const connect = provider.connect.bind(provider)
    let providerAnswer: acp.CreateElicitationResponse | undefined
    provider.connect = async (config, client) => {
      const connection = await connect(config, client)
      connection.prompt = async ({ sessionId }) => {
        providerAnswer = await client.requestElicitation!({
          sessionId, mode: "form", message: "Which engine and how many workers did the test use?",
          requestedSchema: { type: "object", required: ["engine", "workers"], properties: {
            engine: { type: "string", enum: ["sqlite", "postgres"] }, workers: { type: "integer" },
          } },
        }, new AbortController().signal)
        await client.onUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixture checks completed." } } })
        return { stopReason: "end_turn" }
      }
      return connection
    }
    const target = { teamId: "team", machineId: "2" }
    const gateway = new AgentMcp({
      async authorize() {},
      dispatch: (method, params, user, scope) => dispatchMcp(operations, method, params, user, scope, request => remote.handle("remoteMcp", {
        source: { teamId: target.teamId, machineId: "1", sessionId: scope.sessionId, ...(scope.superAgent && { kind: "superAgent" }) },
        operation: request.operation, arguments: request.arguments,
      }, { ...user, sourceMachine: { id: "1", originId: "origin-id" } }, target)),
    })
    await gateway.init()
    const agents = new AgentSessions(catalog, catalog.native, provider, undefined, gateway, undefined, new TestAgentQuotas())
    await agents.init()
    const operations = { agents, catalog } as MachineOperations
    const remote = new RemoteMcp(directory, operations)
    let receiveQuestion!: (args: Record<string, unknown>) => void
    let receiveResult!: (args: Record<string, unknown>) => void
    const pending = new Promise<Record<string, unknown>>(resolve => { receiveQuestion = resolve })
    const completed = new Promise<Record<string, unknown>>(resolve => { receiveResult = resolve })
    const delivery = new SessionResultDelivery(agents.journal, async request => {
      const notice = request.arguments
      if (notice.elicitationId) receiveQuestion(notice)
      else receiveResult(notice)
      return { delivered: true }
    })
    t.after(async () => {
      await delivery.close(); remote.close(); await agents.close(); await gateway.close(); await catalog.close()
      await rm(directory, { recursive: true, force: true, maxRetries: 5 })
    })
    const caller = async (superAgent = true) => {
      const { session } = await agents.handle("_deskfleet/session/create", {
        workspaceId, operationId: randomUUID(), provider: "codex", context: "directory", superAgent,
      }, actor) as AgentSnapshot
      const mcp = invoke({ servers: provider.servers.at(-1)!, close() {} })
      return (operation: "create" | "answer", args: Record<string, unknown>) => {
        if (path === "hosted") return remote.handle("remoteMcp", {
          source: { teamId: target.teamId, kind: "superAgent", sessionId: session.id },
          operation: operation === "answer" ? "sessionAnswer" : "sessionCreate", arguments: args,
        }, actor, target)
        return path === "remote" ? mcp(`deskfleet_remote_session_${operation}`, { machineId: target.machineId, ...args }) : mcp(`deskfleet_session_${operation}`, args)
      }
    }
    const owner = await caller(), other = await caller()
    const consent = (allowSuperAgent: boolean) => writeRemoteAgentSettings(directory, { allowRead: false, allowOperate: false, allowSessions: false, allowSuperAgent })
    await consent(true)
    const requestId = randomUUID()
    const { session } = await owner("create", { requestId, workspaceId, provider: "codex", prompt: "Reproduce the fixture." }) as AgentSnapshot
    const notice = await pending
    assert.equal(notice.requestId, requestId)
    const content = { engine: "postgres", workers: 4 }
    const args = { sessionId: session.id, assignmentRequestId: requestId, elicitationId: notice.elicitationId, content }
    await assert.rejects(other("answer", args), /does not belong/)
    if (path !== "hosted") {
      const peer = await caller(false)
      await assert.rejects(peer("answer", args), /coordinator is required/)
    }
    await assert.rejects(owner("answer", { ...args, assignmentRequestId: randomUUID() }), /does not belong/)
    await assert.rejects(owner("answer", { ...args, content: { ...content, workers: "four" } }), /Invalid answer/)
    if (path !== "local") {
      await consent(false)
      await assert.rejects(owner("answer", args), /does not allow/)
      await consent(true)
    }
    assert.equal((await agents.journal.read(session.id)).elicitations[0]?.state, "pending")
    const receipt = await owner("answer", args)
    assert.deepEqual(receipt, { sessionId: session.id, elicitationId: args.elicitationId, turnId: notice.turnId, state: "resolved" })
    const result = await completed
    assert.deepEqual(providerAnswer, { action: "accept", content })
    assert.equal(result.turnId, notice.turnId)
    assert.equal(result.turnState, "completed")
    assert.equal(result.result, "Fixture checks completed.")
    assert.deepEqual(await owner("answer", args), receipt)
    await assert.rejects(owner("answer", { ...args, content: { ...content, workers: 2 } }), /does not belong/)
    const snapshot = await agents.journal.read(session.id)
    assert.equal(snapshot.inputs.length, 1)
    assert.equal(snapshot.elicitations[0]?.actor?.via, "super_agent_mcp")
  })
}

test("Session reference capability follows the initiating actor's MCP delegation while drafts use the current viewer", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-references-"))
  const workspace = join(directory, "workspace")
  await mkdir(workspace)
  const catalog = new DaemonCatalog(join(directory, "daemon"))
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const resource = await catalog.native.createWorkspace("MCP fixture", [{ path: workspace }])
  const gateway = new AgentMcp({ async authorize() {}, async dispatch() {} })
  await gateway.init()
  const provider = new Provider()
  const sessions = new AgentSessions(catalog, catalog.native, provider, undefined, gateway, undefined, new TestAgentQuotas())
  await sessions.init()
  t.after(async () => { await sessions.close(); await gateway.close(); await catalog.close(); await rm(directory, { recursive: true, force: true }) })
  const create = (initiator: AgentActor) => sessions.handle("_deskfleet/session/create", {
    workspaceId: resource.id, operationId: randomUUID(), provider: "codex", context: "directory",
  }, initiator) as Promise<AgentSnapshot>
  const local = await create(sessions.actor())
  const delegated = await create(actor)
  assert.deepEqual(provider.servers.map(servers => servers.length), [0, 1])
  const search = (scope: { sessionId?: string; workspaceId?: string }) => sessions.handle("_deskfleet/composer/references", {
    ...scope, kind: "session", query: "",
  }, actor) as Promise<ComposerReferenceResult>
  assert.deepEqual(await search({ sessionId: local.session.id }), { items: [], truncated: false })
  const candidate = (await search({ sessionId: delegated.session.id })).items[0]!
  assert.equal(candidate.reference.kind, "session")
  assert.equal(candidate.reference.kind === "session" && candidate.reference.sessionId, local.session.id)
  assert.equal((await search({ workspaceId: resource.id })).items.length, 2)
  await assert.rejects(sessions.handle("_deskfleet/composer/resolve", {
    sessionId: local.session.id, references: [candidate.reference],
  }, actor), /require the built-in MCP server and an authenticated user/u)
  const resolved = await sessions.handle("_deskfleet/composer/resolve", {
    sessionId: delegated.session.id, references: [candidate.reference],
  }, actor) as acp.ContentBlock[]
  assert.equal(resolved[0]?.type, "text")
})

test("ACP creation and resume get fresh grants and stop or connection loss revokes the old grant", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-"))
  const workspace = join(directory, "workspace")
  await mkdir(workspace)
  const catalog = new DaemonCatalog(join(directory, "daemon"))
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const resource = await catalog.native.createWorkspace("MCP fixture", [{ path: workspace }])
  let additionalServers: acp.McpServer[] = []
  const gateway = new AgentMcp({ servers: () => additionalServers, async authorize() {}, async dispatch() { return "authorized" } })
  await gateway.init()
  const provider = new Provider()
  const sessions = new AgentSessions(catalog, catalog.native, provider, undefined, gateway, undefined, new TestAgentQuotas())
  await sessions.init()
  t.after(async () => { await sessions.close(); await gateway.close(); await catalog.close(); await rm(directory, { recursive: true, force: true }) })
  const session = await sessions.handle("_deskfleet/session/create", { workspaceId: resource.id, operationId: randomUUID(), provider: "codex", context: "directory" }, actor) as AgentSnapshot
  assert.equal(session.session.error, undefined)
  assert.equal(provider.servers[0]?.length, 1)
  const first = invoke({ servers: provider.servers[0]!, close() {} })
  assert.equal(await first("deskfleet_context", {}), "authorized")
  await sessions.handle("_deskfleet/session/stop", { sessionId: session.session.id, operationId: randomUUID() }, actor)
  await assert.rejects(first("deskfleet_context", {}), /expired/)
  await sessions.handle("_deskfleet/session/resume", { sessionId: session.session.id, operationId: randomUUID() }, actor)
  const second = invoke({ servers: provider.servers[1]!, close() {} })
  assert.equal(await second("deskfleet_context", {}), "authorized")
  assert.notDeepEqual(provider.servers[1], provider.servers[0])
  provider.client?.onClose?.(new Error("fixture exit"))
  await assert.rejects(second("deskfleet_context", {}), /expired/)
  additionalServers = [{ name: "search", type: "http", url: "https://example.com/mcp", headers: [] }]
  await assert.rejects(sessions.handle("_deskfleet/session/resume", { sessionId: session.session.id, operationId: randomUUID() }, actor), /does not support the HTTP transport/)
  assert.equal(provider.servers.length, 2)
  provider.httpSupported = true
  await sessions.handle("_deskfleet/session/resume", { sessionId: session.session.id, operationId: randomUUID() }, actor)
  assert.deepEqual(provider.servers[2]?.map(server => server.name), ["deskfleet", "search"])
  const third = invoke({ servers: provider.servers[2]!, close() {} })
  await sessions.handle("_deskfleet/session/archive", { sessionId: session.session.id, operationId: randomUUID() }, actor)
  await assert.rejects(third("deskfleet_context", {}), /expired/)
})

test("stopping a session during async MCP server probing aborts startup immediately", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-stop-probe-"))
  const workspace = join(directory, "workspace")
  await mkdir(workspace)
  const catalog = new DaemonCatalog(join(directory, "daemon"))
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const resource = await catalog.native.createWorkspace("MCP stop fixture", [{ path: workspace }])
  let probeStarted!: () => void
  const started = new Promise<void>(resolve => { probeStarted = resolve })
  let observedSignal: AbortSignal | undefined
  const gateway = new AgentMcp({
    servers: signal => {
      observedSignal = signal
      probeStarted()
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    },
    async authorize() {},
    async dispatch() { return "ok" },
  })
  await gateway.init()
  const provider = new Provider()
  const sessions = new AgentSessions(catalog, catalog.native, provider, undefined, gateway, undefined, new TestAgentQuotas())
  await sessions.init()
  t.after(async () => { await sessions.close(); await gateway.close(); await catalog.close(); await rm(directory, { recursive: true, force: true }) })

  const createPending = sessions.handle("_deskfleet/session/create", { workspaceId: resource.id, operationId: randomUUID(), provider: "codex", context: "directory" }, actor)
  await started
  assert.ok(observedSignal, "startup passes an AbortSignal into MCP server resolution")
  assert.equal(observedSignal.aborted, false)
  await sessions.close()
  assert.equal(observedSignal.aborted, true, "stopping aborts the in-flight MCP probe signal")
  await createPending.catch(() => {})
})

test("local and remote MCP session tools create Workspace or machine-scoped Sessions and submit prompts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-sessions-"))
  const workspaceDir = join(directory, "workspace"), newLocalDir = join(directory, "new-local"), newRemoteDir = join(directory, "new-remote"), remoteSettingsDir = join(directory, "remote-settings")
  await Promise.all([mkdir(workspaceDir), mkdir(newLocalDir), mkdir(newRemoteDir), mkdir(remoteSettingsDir)])
  await writeRemoteAgentSettings(remoteSettingsDir, { allowRead: true, allowOperate: false, allowSessions: true, allowWorkspaces: true })

  const localCatalog = new DaemonCatalog(join(directory, "local-daemon")), remoteCatalog = new DaemonCatalog(join(directory, "remote-daemon"))
  await Promise.all([localCatalog.init((_, name) => openInMemoryCatalog(name)), remoteCatalog.init((_, name) => openInMemoryCatalog(name))])
  const localWorkspace = await localCatalog.native.createWorkspace("Local Workspace", [{ path: workspaceDir }])
  const remoteWorkspace = await remoteCatalog.native.createWorkspace("Remote Workspace", [{ path: workspaceDir }])

  const localProvider = new Provider(), remoteProvider = new Provider()
  let localOperations!: MachineOperations, remoteService!: RemoteMcp
  const gateway = new AgentMcp({
    async authorize() {},
    dispatch: (method, params, requestActor, scope) => dispatchMcp(localOperations, method, params, requestActor, scope, request => remoteService.handle(
      "remoteMcp",
      { source: { teamId: "team-1", machineId: "1", sessionId: request.sessionId }, operation: request.operation, arguments: request.arguments },
      { ...requestActor, sourceMachine: { id: "1", originId: "source-origin" } },
      { teamId: "team-1", machineId: "2" },
    )),
  })
  await gateway.init()
  const localSessions = new AgentSessions(localCatalog, localCatalog.native, localProvider, undefined, gateway, undefined, new TestAgentQuotas())
  const remoteSessions = new AgentSessions(remoteCatalog, remoteCatalog.native, remoteProvider, undefined, undefined, undefined, new TestAgentQuotas())
  await Promise.all([localSessions.init(), remoteSessions.init()])
  localOperations = { agents: localSessions, catalog: localCatalog } as unknown as MachineOperations
  remoteService = new RemoteMcp(remoteSettingsDir, { agents: remoteSessions, catalog: remoteCatalog } as unknown as MachineOperations)

  t.after(async () => {
    remoteService.close()
    await Promise.all([localSessions.close(), remoteSessions.close(), gateway.close()])
    await Promise.all([localCatalog.close(), remoteCatalog.close()])
    await rm(directory, { recursive: true, force: true })
  })

  const parent = await localSessions.handle("_deskfleet/session/create", { workspaceId: localWorkspace.id, operationId: randomUUID(), provider: "codex", context: "directory" }, actor) as AgentSnapshot
  const call = invoke({ servers: localProvider.servers[0]!, close() {} })

  const localCreated = await call("deskfleet_session_create", { requestId: randomUUID(), provider: "codex", title: "Local helper", prompt: "Inspect local workspace" }) as AgentSnapshot
  assert.equal(localCreated.session.workspaceId, localWorkspace.id)
  assert.equal(localCreated.session.lifecycle, "ready")
  assert.equal(localCreated.inputs.length, 1)
  const localSender = { ...actor, via: "mcp" }
  assert.deepEqual(localCreated.session.createdBy, localSender)
  assert.deepEqual(localCreated.session.origin, { kind: "delegated", sessionId: parent.session.id })
  assert.deepEqual(localCreated.inputs[0]?.author, localSender)

  const localSent = await call("deskfleet_session_send", { requestId: randomUUID(), sessionId: localCreated.session.id, prompt: "Second local message" }) as { sessionId: string; inputId: string }
  assert.equal(localSent.sessionId, localCreated.session.id)
  assert.ok(localSent.inputId)
  assert.deepEqual((await localSessions.journal.read(localCreated.session.id)).inputs.find(input => input.id === localSent.inputId)?.author, localSender)
  const manual = await localSessions.handle("_deskfleet/input/submit", {
    sessionId: localCreated.session.id, operationId: randomUUID(), content: [{ type: "text", text: "My own follow-up" }], delivery: "backlog",
  }, actor) as { inputId: string }
  assert.deepEqual((await localSessions.journal.read(localCreated.session.id)).inputs.find(input => input.id === manual.inputId)?.author, actor)

  const remoteWorkspaceCreated = await call("deskfleet_remote_session_create", { requestId: randomUUID(), machineId: "2", workspaceId: remoteWorkspace.id, provider: "codex", title: "Remote workspace task", prompt: "Run remote checks" }) as AgentSnapshot
  assert.equal(remoteWorkspaceCreated.session.workspaceId, remoteWorkspace.id)
  assert.equal(remoteWorkspaceCreated.session.lifecycle, "ready")
  assert.equal(remoteWorkspaceCreated.inputs.length, 1)
  const remoteSender = { ...localSender, sourceMachine: { id: "1", originId: "source-origin" } }
  assert.deepEqual(remoteWorkspaceCreated.session.createdBy, remoteSender)
  assert.deepEqual(remoteWorkspaceCreated.session.origin, { kind: "delegated", sessionId: parent.session.id, machineId: "1" })
  assert.deepEqual(remoteWorkspaceCreated.inputs[0]?.author, remoteSender)

  const remoteHomeCreated = await call("deskfleet_remote_session_create", { requestId: randomUUID(), machineId: "2", provider: "codex", title: "Remote home task", prompt: "Inspect remote home" }) as AgentSnapshot
  assert.equal(remoteHomeCreated.session.workspaceId, undefined)
  assert.equal(remoteHomeCreated.session.context, "directory")
  assert.equal(remoteHomeCreated.session.lifecycle, "ready")
  assert.equal(remoteHomeCreated.inputs.length, 1)

  const remoteSent = await call("deskfleet_remote_session_send", { requestId: randomUUID(), machineId: "2", sessionId: remoteHomeCreated.session.id, prompt: "Follow up on remote home" }) as { sessionId: string; inputId: string }
  assert.equal(remoteSent.sessionId, remoteHomeCreated.session.id)
  assert.ok(remoteSent.inputId)
  assert.deepEqual((await remoteSessions.journal.read(remoteHomeCreated.session.id)).inputs.find(input => input.id === remoteSent.inputId)?.author, remoteSender)
  assert.notEqual(parent.session.id, localCreated.session.id)

  await assert.rejects(call("deskfleet_workspace_create", { name: "Blocked from workspace", directories: [{ path: newLocalDir }] }), /outside/)
  const remoteNewWorkspace = await call("deskfleet_remote_workspace_create", { machineId: "2", name: "Remote Created Workspace", directories: [{ path: newRemoteDir }] }) as { id: string; name: string }
  assert.equal(remoteNewWorkspace.name, "Remote Created Workspace")

  const machineSession = await localSessions.handle("_deskfleet/session/create", { operationId: randomUUID(), provider: "codex", context: "directory" }, actor) as AgentSnapshot
  const machineCall = invoke({ servers: localProvider.servers.at(-1)!, close() {} })
  const localNewWorkspace = await machineCall("deskfleet_workspace_create", { name: "Local Created Workspace", directories: [{ path: newLocalDir }] }) as { id: string; name: string }
  assert.equal(localNewWorkspace.name, "Local Created Workspace")
  const delegatedIntoCreated = await machineCall("deskfleet_session_create", { requestId: randomUUID(), workspaceId: localNewWorkspace.id, provider: "codex", title: "Created workspace task" }) as AgentSnapshot
  assert.equal(delegatedIntoCreated.session.workspaceId, localNewWorkspace.id)
  assert.deepEqual(delegatedIntoCreated.session.createdBy, localSender)
  assert.equal(delegatedIntoCreated.session.yolo, undefined)
  assert.notEqual(machineSession.session.id, delegatedIntoCreated.session.id)

  const superSession = await localSessions.handle("_deskfleet/session/create", {
    workspaceId: localWorkspace.id, operationId: randomUUID(), provider: "codex", context: "directory", superAgent: true,
  }, actor) as AgentSnapshot
  const superCall = invoke({ servers: localProvider.servers.at(-1)!, close() {} })
  const child = await superCall("deskfleet_session_create", { requestId: randomUUID(), workspaceId: localWorkspace.id, provider: "codex", prompt: "Review" }) as AgentSnapshot
  const superSender = { ...actor, via: "super_agent_mcp" }
  assert.deepEqual(child.session.createdBy, superSender)
  assert.deepEqual(child.session.origin, { kind: "delegated", sessionId: superSession.session.id, ownerAgent: true })
  assert.deepEqual(child.inputs[0]?.author, superSender)
  await assert.rejects(
    localSessions.handle("_deskfleet/session/create", {
      workspaceId: localWorkspace.id, operationId: randomUUID(), provider: "codex", context: "directory",
      origin: { kind: "delegated", sessionId: parent.session.id },
    }, actor),
    /Only delegated MCP Session creation/,
  )
  const childCall = invoke({ servers: localProvider.servers.at(-1)!, close() {} })
  const reply = await childCall("deskfleet_session_send", { requestId: randomUUID(), sessionId: superSession.session.id, prompt: "Reviewed" }) as { inputId: string }
  assert.deepEqual((await localSessions.journal.read(superSession.session.id)).inputs.find(input => input.id === reply.inputId)?.author, localSender)
  const followUp = await superCall("deskfleet_session_send", { requestId: randomUUID(), sessionId: child.session.id, prompt: "Continue" }) as { inputId: string }
  assert.deepEqual((await localSessions.journal.read(child.session.id)).inputs.find(input => input.id === followUp.inputId)?.author, superSender)

  const yoloParent = await localSessions.handle("_deskfleet/session/create", { workspaceId: localWorkspace.id, operationId: randomUUID(), provider: "codex", context: "directory", yolo: true }, actor) as AgentSnapshot
  assert.equal(yoloParent.session.yolo, true)
  const yoloCall = invoke({ servers: localProvider.servers.at(-1)!, close() {} })
  const inheritedLocal = await yoloCall("deskfleet_session_create", { requestId: randomUUID(), provider: "codex", title: "YOLO local child" }) as AgentSnapshot
  assert.equal(inheritedLocal.session.yolo, true)
  const optedDownLocal = await yoloCall("deskfleet_session_create", { requestId: randomUUID(), provider: "codex", title: "Manual local child", yolo: false }) as AgentSnapshot
  assert.equal(optedDownLocal.session.yolo, undefined)
  const inheritedRemote = await yoloCall("deskfleet_remote_session_create", { requestId: randomUUID(), machineId: "2", provider: "codex", title: "YOLO remote child" }) as AgentSnapshot
  assert.equal(inheritedRemote.session.yolo, true)
  const optedDownRemote = await yoloCall("deskfleet_remote_session_create", { requestId: randomUUID(), machineId: "2", provider: "codex", title: "Manual remote child", yolo: false }) as AgentSnapshot
  assert.equal(optedDownRemote.session.yolo, undefined)
  await assert.rejects(call("deskfleet_session_create", { requestId: randomUUID(), provider: "codex", yolo: true }), /Only a YOLO Session/)
  await assert.rejects(call("deskfleet_remote_session_create", { requestId: randomUUID(), machineId: "2", provider: "codex", yolo: true }), /Only a YOLO Session/)

  // Dynamically enabling YOLO on a parent Session also propagates to subsequent MCP children.
  await localSessions.handle("_deskfleet/session/yolo", { sessionId: parent.session.id, operationId: randomUUID(), enabled: true }, actor)
  const dynamicYoloChild = await call("deskfleet_session_create", { requestId: randomUUID(), provider: "codex", title: "Dynamic YOLO child" }) as AgentSnapshot
  assert.equal(dynamicYoloChild.session.yolo, true)

  for (const [name, target] of [["local", localSessions], ["remote", remoteSessions]] as const) {
    await t.test(`${name} retries recover both committed phases and fence a superseded assignment`, async sub => {
      const prefix = name === "local" ? "deskfleet_session_" : "deskfleet_remote_session_"
      const destination = name === "local" ? {} : { machineId: "2" }
      const request = { ...destination, requestId: randomUUID(), provider: "codex", title: "Lost acknowledgement", prompt: "Verify revision 1" }
      let lose: string | undefined = "_deskfleet/session/create"
      const actual = target.handle.bind(target)
      sub.mock.method(target, "handle", async (...args: Parameters<AgentSessions["handle"]>) => {
        const value = await actual(...args)
        if (args[0] === lose) {
          lose = undefined
          throw new Error("Connection closed after commit")
        }
        return value
      })
      const before = (await target.journal.list()).length
      const create = () => call(prefix + "create", request) as Promise<AgentSnapshot & { delegationReceipt: { inputId: string } }>
      await localSessions.handle("_deskfleet/session/yolo", { sessionId: parent.session.id, operationId: randomUUID(), enabled: true }, actor)
      await assert.rejects(create(), /Connection closed/)
      await localSessions.handle("_deskfleet/session/yolo", { sessionId: parent.session.id, operationId: randomUUID(), enabled: false }, actor)
      const child = (await target.journal.list()).find(session => session.title === request.title)!
      assert.ok(child)
      assert.equal((await target.journal.read(child.id)).inputs.length, 0)
      lose = "_deskfleet/input/submit"
      await assert.rejects(create(), /Connection closed/)
      const [one, two] = await Promise.all([create(), create()])
      assert.equal(one.session.id, child.id)
      assert.equal(one.session.yolo, true, "replay recovers the original child after the parent default changed")
      await assert.rejects(call(prefix + "create", { ...request, requestId: randomUUID(), yolo: true }), /Only a YOLO Session/)
      assert.deepEqual(one.delegationReceipt, two.delegationReceipt)
      assert.equal(one.delegationReceipt.inputId, one.inputs[0]?.id)
      assert.equal(one.inputs.length, 1)
      assert.equal((await target.journal.list()).length, before + 1)
      await assert.rejects(call(prefix + "create", { ...request, yolo: false }), /different request or target/)
      await assert.rejects(call(prefix + "create", { ...request, prompt: "Changed payload" }), /different request or target/)
      await assert.rejects(call(name === "local" ? "deskfleet_remote_session_create" : "deskfleet_session_create",
        { ...request, machineId: name === "local" ? "2" : undefined }), /different request or target/)
      const replacement = { requestId: randomUUID(), supersedesRequestId: request.requestId.toUpperCase(),
        ...destination, sessionId: child.id, prompt: request.prompt }
      await call(prefix + "send", replacement)
      await call(prefix + "send", { ...replacement, supersedesRequestId: request.requestId })
      assert.equal((await target.journal.read(child.id)).inputs.length, 2)
      assert.equal(await isCurrentMcpAssignment(localSessions.journal, parent.session.id, actor, request.requestId), false)
      assert.equal(await isCurrentMcpAssignment(localSessions.journal, parent.session.id, actor, replacement.requestId), true)
      await assert.rejects(create(), /superseded/)
    })
  }
})

test("local and remote MCP discover provider parameters and apply provider/model configuration on create and send", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-mcp-config-"))
  const workspaceDir = join(directory, "workspace"), remoteSettingsDir = join(directory, "remote-settings")
  await Promise.all([mkdir(workspaceDir), mkdir(remoteSettingsDir)])
  await writeRemoteAgentSettings(remoteSettingsDir, { allowRead: false, allowOperate: false, allowSessions: true, allowWorkspaces: false })

  const localCatalog = new DaemonCatalog(join(directory, "local-daemon"))
  const remoteCatalog = new DaemonCatalog(join(directory, "remote-daemon"))
  await Promise.all([localCatalog.init((_, name) => openInMemoryCatalog(name)), remoteCatalog.init((_, name) => openInMemoryCatalog(name))])
  const localWorkspace = await localCatalog.native.createWorkspace("Local Workspace", [{ path: workspaceDir }])
  const remoteWorkspace = await remoteCatalog.native.createWorkspace("Remote Workspace", [{ path: workspaceDir }])

  const createConfigurableProvider = () => {
    const servers: acp.McpServer[][] = []
    const prompts: Array<{ providerName: string; model: string; effort: string; mode: string; fastMode: boolean; text: string }> = []
    const provider: AgentProvider = {
      id: "codex",
      async connect(config) {
        let model = "m-standard"
        let effort = "medium"
        let mode = "agent"
        let fastMode = false
        const options = (): acp.SessionConfigOption[] => [
          { id: "model", category: "model", name: "Model", type: "select", currentValue: model, options: [{ value: "m-standard", name: "Standard" }, { value: "m-pro", name: "Pro" }] },
          {
            id: "reasoning_effort", category: "thought_level", name: "Effort", type: "select", currentValue: effort,
            options: model === "m-pro" ? [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] : [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }],
          },
          { id: "mode", category: "mode", name: "Mode", type: "select", currentValue: mode, options: [{ value: "agent", name: "Agent" }, { value: "plan", name: "Plan" }] },
          { id: "fast_mode", name: "Fast Mode", type: "boolean", currentValue: fastMode },
        ]
        return {
          initialization: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
          async newSession(params) {
            if (params.mcpServers.length) servers.push(params.mcpServers)
            return { sessionId: `ps-${randomUUID()}`, configOptions: options() }
          },
          async resume() { return { configOptions: options() } },
          async setConfigOption(params) {
            if (params.configId === "model") {
              model = String(params.value)
              if (model === "m-pro" && effort === "low") effort = "medium"
              if (model === "m-standard" && effort === "high") effort = "medium"
            } else if (params.configId === "reasoning_effort") effort = String(params.value)
            else if (params.configId === "mode") mode = String(params.value)
            else if (params.configId === "fast_mode") fastMode = Boolean(params.value)
            return { configOptions: options() }
          },
          async prompt(params) {
            const text = params.prompt.find(block => block.type === "text")?.text ?? ""
            prompts.push({ providerName: config.name, model, effort, mode, fastMode, text })
            return { stopReason: "end_turn" }
          },
          async steer() { return { outcome: "inactive" } },
          async cancel() {},
          async close() {},
        }
      },
    }
    return { provider, servers, prompts }
  }

  const localMock = createConfigurableProvider()
  const remoteMock = createConfigurableProvider()
  const localProviders = new AgentProviders(join(directory, "local-providers"), localMock.provider)
  const remoteProviders = new AgentProviders(join(directory, "remote-providers"), remoteMock.provider)
  await Promise.all([localProviders.init(), remoteProviders.init()])
  const localPrimary = await localProviders.create({ template: "codex", name: "Local Primary", inheritShellEnvironment: false, env: {} })
  const localSecondary = await localProviders.create({ template: "codex", name: "Local Secondary", inheritShellEnvironment: false, env: {} })
  const remotePrimary = await remoteProviders.create({ template: "codex", name: "Remote Primary", inheritShellEnvironment: false, env: {} })
  const remoteSecondary = await remoteProviders.create({ template: "codex", name: "Remote Secondary", inheritShellEnvironment: false, env: {} })

  let localOperations!: MachineOperations, remoteService!: RemoteMcp
  const gateway = new AgentMcp({
    async authorize() {},
    dispatch: (method, params, requestActor, scope) => dispatchMcp(localOperations, method, params, requestActor, scope, request => remoteService.handle(
      "remoteMcp",
      { source: { teamId: "team-1", machineId: "1", sessionId: request.sessionId }, operation: request.operation, arguments: request.arguments },
      { ...requestActor, sourceMachine: { id: "1", originId: "source-origin" } },
      { teamId: "team-1", machineId: "2" },
    )),
  })
  await gateway.init()
  const localSessions = new AgentSessions(localCatalog, localCatalog.native, localMock.provider, localProviders, gateway, undefined, new TestAgentQuotas())
  const remoteSessions = new AgentSessions(remoteCatalog, remoteCatalog.native, remoteMock.provider, remoteProviders, undefined, undefined, new TestAgentQuotas())
  await Promise.all([localSessions.init(), remoteSessions.init()])
  localOperations = { agents: localSessions, catalog: localCatalog, providers: localProviders } as unknown as MachineOperations
  remoteService = new RemoteMcp(remoteSettingsDir, { agents: remoteSessions, catalog: remoteCatalog, providers: remoteProviders } as unknown as MachineOperations)

  t.after(async () => {
    remoteService.close()
    await Promise.all([localSessions.close(), remoteSessions.close(), gateway.close()])
    await Promise.all([localCatalog.close(), remoteCatalog.close()])
    await rm(directory, { recursive: true, force: true })
  })

  await localSessions.handle("_deskfleet/session/create", { workspaceId: localWorkspace.id, operationId: randomUUID(), provider: localPrimary.id, context: "directory" }, actor)
  const call = invoke({ servers: localMock.servers[0]!, close() {} })

  const localProConfig = await call("deskfleet_provider_configuration", { provider: localPrimary.id, configuration: { model: "m-pro" } }) as AgentConfiguration
  assert.equal(localProConfig.provider.id, localPrimary.id)
  assert.equal(localProConfig.models?.currentValue, "m-pro")
  assert.deepEqual(localProConfig.reasoningEfforts?.options.map(option => option.id), ["medium", "high"])
  assert.deepEqual(localProConfig.configOptions?.map(option => option.id), ["fast_mode"])
  assert.equal("matrix" in localProConfig, false)

  const remoteProConfig = await call("deskfleet_remote_provider_configuration", {
    machineId: "2", provider: remotePrimary.id, workspaceId: remoteWorkspace.id, configuration: { model: "m-pro" },
  }) as AgentConfiguration
  assert.equal(remoteProConfig.provider.id, remotePrimary.id)
  assert.equal(remoteProConfig.models?.currentValue, "m-pro")
  assert.deepEqual(remoteProConfig.reasoningEfforts?.options.map(option => option.id), ["medium", "high"])

  // Creating a Session with an unsupported model surfaces the failure clearly.
  await assert.rejects(
    call("deskfleet_session_create", { requestId: randomUUID(), provider: localPrimary.id, configuration: { model: "unknown-model" } }),
    /Unsupported agent model: unknown-model/,
  )

  const localChild = await call("deskfleet_session_create", {
    requestId: randomUUID(),
    provider: localPrimary.id,
    configuration: { model: "m-pro", reasoningEffort: "high", mode: "plan", configValues: { fast_mode: true } },
    prompt: "Plan local work",
  }) as AgentSnapshot
  assert.equal(localChild.session.provider, localPrimary.id)
  for (let attempt = 0; attempt < 100 && localMock.prompts.length < 1; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(localMock.prompts[0], { providerName: "Local Primary", model: "m-pro", effort: "high", mode: "plan", fastMode: true, text: "Plan local work" })

  // Wait for the initial turn to finish before switching Agent and changing model on send.
  for (let attempt = 0; attempt < 100; attempt++) {
    const snap = await localSessions.handle("_deskfleet/session/subscribe", { sessionId: localChild.session.id }, actor) as AgentSnapshot
    if (snap.turns.length >= 1 && snap.turns[0]?.state === "completed") break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await call("deskfleet_session_send", {
    requestId: randomUUID(),
    sessionId: localChild.session.id,
    provider: localSecondary.id,
    configuration: { model: "m-standard", reasoningEffort: "low", mode: "agent", configValues: { fast_mode: false } },
    prompt: "Execute with secondary",
  })
  for (let attempt = 0; attempt < 100 && localMock.prompts.length < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(localMock.prompts[1], { providerName: "Local Secondary", model: "m-standard", effort: "low", mode: "agent", fastMode: false, text: "Execute with secondary" })
  const updatedLocal = await localSessions.handle("_deskfleet/session/subscribe", { sessionId: localChild.session.id }, actor) as AgentSnapshot
  assert.equal(updatedLocal.session.provider, localSecondary.id)

  const remoteChild = await call("deskfleet_remote_session_create", {
    requestId: randomUUID(),
    machineId: "2",
    workspaceId: remoteWorkspace.id,
    provider: remotePrimary.id,
    configuration: { model: "m-pro", reasoningEffort: "high", mode: "plan", configValues: { fast_mode: true } },
    prompt: "Plan remote work",
  }) as AgentSnapshot
  for (let attempt = 0; attempt < 100 && remoteMock.prompts.length < 1; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(remoteMock.prompts[0], { providerName: "Remote Primary", model: "m-pro", effort: "high", mode: "plan", fastMode: true, text: "Plan remote work" })

  for (let attempt = 0; attempt < 100; attempt++) {
    const snap = await remoteSessions.handle("_deskfleet/session/subscribe", { sessionId: remoteChild.session.id }, actor) as AgentSnapshot
    if (snap.turns.length >= 1 && snap.turns[0]?.state === "completed") break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await call("deskfleet_remote_session_send", {
    requestId: randomUUID(),
    machineId: "2",
    sessionId: remoteChild.session.id,
    provider: remoteSecondary.id,
    configuration: { model: "m-standard", reasoningEffort: "low", mode: "agent", configValues: { fast_mode: false } },
    prompt: "Execute remote with secondary",
  })
  for (let attempt = 0; attempt < 100 && remoteMock.prompts.length < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(remoteMock.prompts[1], { providerName: "Remote Secondary", model: "m-standard", effort: "low", mode: "agent", fastMode: false, text: "Execute remote with secondary" })
})
