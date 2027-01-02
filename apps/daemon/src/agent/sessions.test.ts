import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify, stripVTControlCharacters } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import type * as acp from "@agentclientprotocol/sdk/unstable"
import { createTerminal, openInMemoryCatalog } from "@deskfleet/native"
import { conversationDigest } from "@deskfleet/protocol/agent-history-proof"
import type { AgentClient, AgentConfig, AgentConnection, AgentProvider } from "../acp/connection.ts"
import { TerminalSessions } from "../terminals/terminals.ts"
import { AcpTerminals } from "../acp/terminals.ts"
import { HistorySync } from "../central/history-sync.ts"
import { canonicalJson } from "./params.ts"
import { AgentProviders } from "../providers/providers.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { GitInspection } from "../git/inspection.ts"
import { GitWatch } from "../git/watch.ts"
import { AgentChannel } from "./channel.ts"
import { AgentSessions } from "./sessions.ts"
import { CentralSync } from "../central/sync.ts"
import type { AgentConfiguration, AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import type { AgentActor, AgentCommand, AgentElicitation, AgentEvent, AgentInput, AgentReceipt, AgentSessionUpdate, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import type { ComposerReferenceResult } from "@deskfleet/protocol/composer-reference"
import type { GitFileDiff, GitStatusSnapshot } from "@deskfleet/protocol/git"
import { MAX_GENERATED_TITLE_LENGTH } from "@deskfleet/protocol/titles"
import { defaultWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { writeWorktreePreferences } from "../machine/host-settings.ts"
import { worktreeCleanupFingerprint } from "../worktrees/cleanup-inspection.ts"

const execute = promisify(execFile)
const questionRequest: acp.CreateElicitationRequest = {
  sessionId: "provider-conversation", toolCallId: "question-1", mode: "form", message: "Choose a direction",
  requestedSchema: { type: "object", required: ["direction"], properties: {
    direction: { type: "string", oneOf: [{ const: "left", title: "Left" }, { const: "right", title: "Right" }] },
  } },
}

class Provider implements AgentProvider {
  id = "fixture"
  client!: AgentClient
  prompts: string[] = []
  promptBlocks: acp.ContentBlock[][] = []
  promptConfigurations: { model: string; effort: string }[] = []
  promptCapabilities: { image?: boolean; embeddedContext?: boolean } = {}
  model = "first"
  effort = "high"
  failConfiguration = false
  configurationWait?: Promise<void>
  configurationAttempts: acp.SetSessionConfigOptionRequest[] = []
  configuration(): acp.SessionConfigOption[] {
    return [{ id: "model", category: "model", name: "Model", type: "select", currentValue: this.model, options: ["first", "second"].map(value => ({ value, name: value })) },
      { id: "reasoning", category: "thought_level", name: "Reasoning", type: "select", currentValue: this.effort, options: ["low", "high"].map(value => ({ value, name: value })) }]
  }
  steers: string[] = []
  resumes: string[] = []
  cwds: string[] = []
  cancelCount = 0
  clients: AgentClient[] = []
  configs: AgentConfig[] = []
  closeCount = 0
  closeBarrier?: Promise<void>
  finishImmediately = false
  /** Advertises loadSession instead of session/resume, as Cursor CLI does. */
  loadSession = false
  resumeWait?: { promise: Promise<void>; reject(error: Error): void }
  active?: { resolve: (result: acp.PromptResponse) => void; done: Promise<acp.PromptResponse> }
  async connect(config: AgentConfig, client: AgentClient): Promise<AgentConnection> {
    this.model = "first"
    this.effort = "high"
    this.client = client
    this.clients.push(client)
    this.configs.push(structuredClone(config))
    return {
      initialization: this.loadSession
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: this.promptCapabilities, sessionCapabilities: { additionalDirectories: {} } }, _meta: { steering: { supported: true, supportsPromptRequired: true } } }
        : { protocolVersion: 1, agentCapabilities: { promptCapabilities: this.promptCapabilities, sessionCapabilities: { resume: {}, additionalDirectories: {} } }, _meta: { steering: { supported: true, supportsPromptRequired: true } } },
      newSession: async params => { this.cwds.push(params.cwd); return { sessionId: "provider-conversation", configOptions: this.configuration() } },
      resume: async params => { this.resumes.push(params.sessionId); await this.resumeWait?.promise; return { configOptions: this.configuration() } },
      setConfigOption: async params => {
        this.configurationAttempts.push(params)
        await this.configurationWait
        if (this.failConfiguration) throw new Error("Cannot configure provider")
        if (params.configId === "model") { this.model = String(params.value); this.effort = "high" }
        else this.effort = String(params.value)
        return { configOptions: this.configuration() }
      },
      prompt: async params => {
        this.promptConfigurations.push({ model: this.model, effort: this.effort })
        this.promptBlocks.push(structuredClone(params.prompt))
        this.prompts.push(params.prompt.map(item => item.type === "text" ? item.text : "").join(""))
        let resolve!: (result: acp.PromptResponse) => void
        const done = new Promise<acp.PromptResponse>(finish => { resolve = finish })
        this.active = { resolve, done }
        await client.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working \u4e2d\u6587\n" } } })
        if (this.finishImmediately) this.finish()
        return done
      },
      steer: async params => {
        const text = params.prompt.map(item => item.type === "text" ? item.text : "").join("")
        this.steers.push(text)
        if (text === "race") { this.finish(); return { outcome: "inactive" } }
        if (text === "uncertain") throw new Error("Delivery response lost")
        return { outcome: "injected" }
      },
      cancel: async () => { this.cancelCount++; this.finish("cancelled") },
      close: async () => { this.closeCount++; this.resumeWait?.reject(new Error("Provider connection closed")); this.finish("cancelled"); await this.closeBarrier },
    }
  }
  finish(stopReason: acp.PromptResponse["stopReason"] = "end_turn", usage?: acp.Usage | null): void {
    const active = this.active
    this.active = undefined
    if (!active) return
    if (usage != null) {
      void Promise.resolve(this.client.onUpdate({
        sessionId: "provider-conversation",
        update: { sessionUpdate: "token_usage", usage },
      })).then(
        () => active.resolve({ stopReason }),
        () => active.resolve({ stopReason }),
      )
      return
    }
    active.resolve({ stopReason })
  }
  askPermission(signal = new AbortController().signal, client = this.client): Promise<acp.RequestPermissionResponse> {
    return client.requestPermission!({
      sessionId: "provider-conversation", toolCall: { toolCallId: "tool-1", title: "Write file" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
    }, signal)
  }
  askQuestion(request = questionRequest, signal = new AbortController().signal): Promise<acp.CreateElicitationResponse> {
    return this.client.requestElicitation!(request, signal)
  }
}

async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  for (let n = 0; n < 400; n++) {
    const value = await read()
    if (predicate(value)) return value
    await delay(10)
  }
  throw new Error("Timed out waiting for Agent state")
}

async function setup(t: { after(callback: () => Promise<void>): void }, selection: AgentConfigurationSelection = {}, failConfiguration = false, terminals?: TerminalSessions, credentialDisconnectGraceMs?: number) {
  const directory = await mkdtemp(join(tmpdir(), "df-agent-session-"))
  const repository = join(directory, "repository")
  await mkdir(repository)
  await execute("git", ["init", "--initial-branch=main", repository])
  await execute("git", ["-C", repository, "config", "core.autocrlf", "false"])
  await writeFile(join(repository, "README.md"), "fixture\n")
  await execute("git", ["-C", repository, "add", "."])
  await execute("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"])
  const daemon = join(directory, "daemon")
  await mkdir(daemon)
  await writeWorktreePreferences(daemon, { ...defaultWorktreePreferences(), branchNaming: "session" })
  const catalog = new DaemonCatalog(daemon)
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const workspace = await catalog.native.createWorkspace("Fixture", [{ path: repository }])
  const provider = new Provider()
  provider.failConfiguration = failConfiguration
  const providers = new AgentProviders(daemon, provider)
  await providers.init()
  const configured = await providers.create({ template: "codex", name: "Codex", inheritShellEnvironment: false, env: {} })
  const service = new AgentSessions(catalog, catalog.native, provider, providers, undefined, terminals, new TestAgentQuotas(), undefined, credentialDisconnectGraceMs)
  await service.init()
  const actor: AgentActor = { ...service.actor(), kind: "user", userId: "alice" }
  const bob: AgentActor = { ...actor, userId: "bob", sourceMachine: { originId: "other-origin", id: "2" } }
  t.after(async () => {
    try { await service.close() } finally {
      await catalog.close()
      // Windows can retain the catalog's fs.watch handles briefly after close.
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  const create = { workspaceId: workspace.id, operationId: randomUUID(), provider: configured.id, context: "worktree", ...selection }
  const snapshot = await service.handle("_deskfleet/session/create", create, actor) as AgentSnapshot
  assert.equal(snapshot.session.lifecycle, "ready")
  const sessionId = snapshot.session.id
  const read = () => service.journal.read(sessionId)
  const submit = (text: string, who = actor, delivery: "backlog" | "steer" = "backlog", turnId?: string) => {
    const params = { sessionId, operationId: randomUUID(), content: [{ type: "text", text }], delivery, ...(turnId ? { turnId } : {}) }
    return { params, result: service.handle("_deskfleet/input/submit", params, who) as Promise<AgentReceipt> }
  }
  return { catalog, service, provider, providers, actor, bob, create, snapshot, sessionId, read, submit, directory, repository }
}

test("streamed updates, receipt persistence, and history pages use session metadata without loading a snapshot", async t => {
  const f = await setup(t)
  const before = await f.service.journal.session(f.sessionId)
  const cursor = await f.service.journal.commandsSince(f.sessionId, "-1")
  const receipt: AgentCommand = {
    id: await f.service.journal.id(), operationId: randomUUID(), actor: f.actor, sessionId: f.sessionId,
    method: "_deskfleet/session/resume", params: {}, isCanonical: true, status: "completed",
    receivedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
  }
  const snapshot = f.catalog.native.agentSnapshot.bind(f.catalog.native)
  f.catalog.native.agentSnapshot = async () => { throw new Error("Full snapshot should not be loaded") }
  try {
    await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "streamed" },
    } })
    assert.equal((await f.service.journal.session(f.sessionId)).lastEventSeq, before.lastEventSeq)
    assert.equal(f.service.preview(f.sessionId)?.events.length, 1)
    await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
      sessionUpdate: "session_info_update", title: "Metadata title",
    } })
    await f.service.journal.saveCommand(receipt)
    const current = await f.service.journal.session(f.sessionId)
    assert.equal(current.title, "Metadata title")
    assert.equal(f.service.preview(f.sessionId), undefined)
    assert.equal(BigInt(current.lastEventSeq) - BigInt(before.lastEventSeq), 4n)
    const events = await f.service.handle("_deskfleet/session/history", {
      sessionId: f.sessionId, afterSeq: before.lastEventSeq, limit: 2,
    }, f.actor) as AgentEvent[]
    assert.equal(events.length, 2)
    assert.ok(events.every(event => event.kind === "acp"))
    const changes = await f.service.journal.commandsSince(f.sessionId, cursor.revision)
    assert.deepEqual(changes.commands, [receipt])
    assert.ok(BigInt(changes.revision) > BigInt(cursor.revision))
    await assert.rejects(f.service.handle("_deskfleet/session/history", {
      sessionId: "9223372036854775807", afterSeq: "0",
    }, f.actor), /not found/iu)
  } finally { f.catalog.native.agentSnapshot = snapshot }
})

for (const bytes of [0, 1024 * 1024]) {
  test(`turn dispatch, approval and cancellation read bounded native state (${bytes} historical bytes)`, async t => {
    const f = await setup(t)
    const { sessionId, service: { journal }, catalog: { native } } = f
    const current = await journal.session(sessionId)
    const input: AgentInput = {
      id: await journal.id(), sessionId, submissionCommandId: (await journal.command(f.create.operationId))!.id,
      acceptedSeq: String(BigInt(current.lastEventSeq) + 1n), author: f.actor, state: "delivered",
      content: [{ type: "text", text: "x".repeat(bytes) }], requestedDelivery: "backlog", createdAt: new Date().toISOString(),
    }
    await journal.commit(current, { inputs: [input], events: [journal.event(sessionId, "input", input)] })
    const runtime = native.agentRuntime.bind(native)
    const original = native.agentSnapshot.bind(native)
    let queries = 0, nativeBytes = 0
    native.agentSnapshot = async () => { throw new Error("Runtime operation requested the whole transcript") }
    native.agentRuntime = async (id, options) => {
      const json = await runtime(id, options)
      queries++
      nativeBytes += Buffer.byteLength(json)
      return json
    }
    try {
      const read = async () => JSON.parse(await runtime(sessionId, '{"includeLatestTurn":true}')) as AgentSnapshot
      await f.submit("approve this").result
      const active = await until(read, value => value.turns.length === 1 && !!f.provider.active)
      const answer = f.provider.askPermission()
      const waiting = await until(read, value => value.permissions.length === 1)
      await f.service.handle("_deskfleet/permission/respond", {
        sessionId, operationId: randomUUID(), permissionId: waiting.permissions[0]!.id, optionId: "allow",
      }, f.actor)
      assert.equal((await answer).outcome.outcome, "selected")
      await f.service.handle("_deskfleet/turn/cancel", {
        sessionId, operationId: randomUUID(), turnId: active.turns[0]!.id, requireUnshared: true,
      }, f.actor)
      await until(read, value => value.turns[0]?.state === "cancelled")
      await f.submit("finish this").result
      await until(read, () => f.provider.prompts.length === 2)
      f.provider.finish()
      await until(read, value => value.turns[0]?.state === "completed")
      t.diagnostic(`${queries} runtime reads returned ${nativeBytes} bytes with ${bytes} bytes of prior input`)
      assert.ok(queries > 0 && queries < 32)
      assert.ok(nativeBytes < 128 * 1024)
    } finally {
      native.agentSnapshot = original
      native.agentRuntime = runtime
    }
  })

  test(`metadata mutations and uploads skip acknowledged content (${bytes} bytes)`, async t => {
    const f = await setup(t)
    const { sessionId, service: { journal }, catalog: { native } } = f
    const current = await journal.session(sessionId)
    const input: AgentInput = {
      id: await journal.id(), sessionId, submissionCommandId: (await journal.command(f.create.operationId))!.id,
      acceptedSeq: String(BigInt(current.lastEventSeq) + 1n), author: f.actor, state: "delivered",
      content: [{ type: "text", text: "x".repeat(bytes) }], requestedDelivery: "backlog", createdAt: new Date().toISOString(),
    }
    await journal.commit(current, { inputs: [input], events: [journal.event(sessionId, "input", input)] })
    let ack = "0"
    const sync = new HistorySync(journal, async (_route, body) => {
      const { snapshot, baseSeq } = body as { snapshot: AgentSnapshot; baseSeq?: string }
      if (ack === "0") assert.deepEqual(snapshot.inputs, [input])
      else {
        assert.equal(baseSeq, ack)
        assert.deepEqual(Object.keys(snapshot).sort(), ["runs", "session", "turns"])
        const size = Buffer.byteLength(JSON.stringify(body))
        t.diagnostic(`After ${bytes} historical bytes, seq ${ack} → ${snapshot.session.lastEventSeq} sent ${size} bytes`)
        assert.ok(size < 32_768)
      }
      ack = snapshot.session.lastEventSeq
      return { lastEventSeq: ack }
    }, () => true)
    await sync.flush(await journal.list())
    const capture = native.agentHistoryCaptures.bind(native)
    const snapshot = native.agentSnapshot.bind(native)
    native.agentSnapshot = async () => { throw new Error("Metadata must not load full snapshots") }
    native.agentHistoryCaptures = async cursors => {
      const result = await capture(cursors)
      assert.ok(Buffer.byteLength(result) < 32_768)
      return result
    }
    try {
      for (const method of ["_deskfleet/session/rename", "_deskfleet/session/read", "_deskfleet/session/archive", "_deskfleet/session/restore"] as const) {
        const params = { sessionId, operationId: randomUUID(), ...(method === "_deskfleet/session/rename" && { title: "New title" }),
          ...(method === "_deskfleet/session/read" && { throughSeq: ack }) }
        const updated = await f.service.handle(method, params, f.actor) as AgentSessionUpdate
        assert.deepEqual(Object.keys(updated), ["session"])
        assert.deepEqual(await f.service.handle(method, params, f.actor), { session: await journal.session(sessionId) })
        const previous = ack
        await sync.flush(await journal.list())
        assert.notEqual(ack, previous)
      }
      const previous = ack
      await journal.commit(await journal.session(sessionId), {
        events: [journal.event(sessionId, "acp", { sessionId: "provider-conversation",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "activity" } } })],
      })
      await sync.flush(await journal.list())
      assert.notEqual(ack, previous)
    } finally {
      native.agentSnapshot = snapshot
      native.agentHistoryCaptures = capture
    }
    assert.deepEqual((await f.read()).inputs, [input])
  })
}

test("history verification checks the requested committed prefix in bounded reads before resuming", async t => {
  const f = await setup(t)
  const { journal } = f.service
  const session = await journal.session(f.sessionId)
  await journal.commit(session, { events: Array.from({ length: 210 }, (_, i) => journal.event(session.id, "acp", {
    sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(i) } },
  })) })
  const prefix = await journal.history(session.id, "0", 201)
  const digest = await conversationDigest(session.id, prefix)
  assert.ok(digest)
  const verify = (params: Record<string, unknown>) => f.service.handle("_deskfleet/session/verify-history", {
    sessionId: session.id, throughSeq: "201", digest, ...params,
  }, f.actor)
  const read = t.mock.method(journal, "history")
  assert.equal(await verify({}), true)
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [[session.id, "0", 200], [session.id, "200", 1]])
  prefix[100] = { ...prefix[100]!, createdAt: "2000-01-01T00:00:00Z" }
  assert.equal(await verify({ digest: await conversationDigest(session.id, prefix) }), false)
  read.mock.resetCalls()
  assert.equal(await verify({ throughSeq: "9999" }), false)
  for (const throughSeq of ["0", "-1", "02", "1.5", "999999999999999999999"]) {
    await assert.rejects(verify({ throughSeq }), /history cursor/i)
  }
  await assert.rejects(verify({ digest: "bad" }), /history digest/i)
  await assert.rejects(verify({ sessionId: "9223372036854775807" }), /not found/i)
  assert.equal(read.mock.callCount(), 0)
})

test("viewers can request larger history pages while the default stays at 100 events", async t => {
  const f = await setup(t)
  const session = await f.service.journal.session(f.sessionId)
  const events = Array.from({ length: 1005 }, (_value, index) => f.service.journal.event(session.id, "acp", {
    sessionId: "provider-conversation", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(index) } },
  }))
  const committed = await f.service.journal.commit(session, { events })
  const nativeHistory = f.catalog.native.agentHistory.bind(f.catalog.native)
  const nativePageSizes: number[] = []
  f.catalog.native.agentHistory = async (id, afterSeq, limit, pageBytes, tail) => {
    nativePageSizes.push(limit)
    return nativeHistory(id, afterSeq, limit, pageBytes, tail)
  }
  try {
    const read = (afterSeq: string, limit?: number, pageBytes?: number) => f.service.handle("_deskfleet/session/history", {
      sessionId: session.id, afterSeq, limit, pageBytes,
    }, f.actor) as Promise<AgentEvent[]>
    assert.deepEqual(await read(session.lastEventSeq), committed.slice(0, 100))
    const page = await read(session.lastEventSeq, 2000)
    assert.deepEqual(page, committed.slice(0, 1000))
    assert.deepEqual(await read(page.at(-1)!.seq, 1000), committed.slice(1000))
    assert.deepEqual(nativePageSizes, [100, 200, 200, 200, 200, 200, 200])
    nativePageSizes.length = 0
    const bounded = await read(session.lastEventSeq, 1000, 4096)
    assert.deepEqual(nativePageSizes, [1000], "SQLite sizes the requested range in a single query")
    assert.ok(bounded.length > 0 && bounded.length < 200)
    assert.deepEqual(bounded, committed.slice(0, bounded.length))
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 4096)
  } finally { f.catalog.native.agentHistory = nativeHistory }
})

test("runtime boundaries persist an unawaited text burst before the turn ends without waiting five seconds", async t => {
  for (const boundary of ["finish", "cancel", "stop", "shutdown", "lost"] as const) await t.test(boundary, async t => {
    const f = await setup(t)
    await f.submit("hold").result
    const running = await until(f.read, () => f.provider.prompts.length === 1)
    const turnId = running.turns[0]!.id
    await f.service.journal.serial(f.sessionId, async () => {})
    const before = await f.service.journal.session(f.sessionId)
    let complete!: (event: AgentEvent) => void
    const completed = new Promise<AgentEvent>(resolve => { complete = resolve })
    const unsubscribe = f.service.onEvent(event => {
      if (event.kind === "turn" && (event.payload as AgentTurn).id === turnId
        && ["completed", "cancelled", "interrupted", "failed"].includes((event.payload as AgentTurn).state)) complete(event)
    })
    t.after(async () => { unsubscribe() })
    // Freeze the five-second timer. Only a lifecycle boundary can persist this tail.
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const updates = Array.from({ length: 32 }, (_, index) => f.provider.client.onUpdate({
      sessionId: "provider-conversation", update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `${index} ` },
      },
    }))
    // ACP does not await notification handlers before delivering a prompt response.
    if (boundary === "finish") f.provider.finish()
    if (boundary === "cancel") await f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId }, f.actor)
    if (boundary === "stop") await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    if (boundary === "shutdown") await f.service.close()
    if (boundary === "lost") { f.provider.client.onClose?.(new Error("connection lost")); f.provider.finish() }
    await Promise.all(updates)
    const ending = await completed
    const events = await f.service.journal.history(f.sessionId, before.lastEventSeq, 200)
    const chunks = events.filter(event => event.kind === "acp" && "update" in event.payload && event.payload.update.sessionUpdate === "agent_thought_chunk")
    assert.equal(chunks.length, 32)
    assert.ok(chunks.every(event => event.turnId === turnId && event.runGeneration === running.runs.at(-1)!.generation))
    assert.ok(chunks.every(event => BigInt(event.seq) < BigInt(ending.seq)))
    assert.equal(f.service.preview(f.sessionId), undefined)
  })
})

test("a failed timed text commit closes the provider and completion retries the retained tail", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  const running = await until(f.read, () => f.provider.prompts.length === 1)
  await f.service.journal.serial(f.sessionId, async () => {})
  const before = await f.service.journal.session(f.sessionId)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const errors = t.mock.method(console, "error", () => {})
  let complete!: () => void
  const completed = new Promise<void>(resolve => { complete = resolve })
  const unsubscribe = f.service.onEvent(event => {
    if (event.kind === "turn" && (event.payload as AgentTurn).id === running.turns[0]!.id
      && (event.payload as AgentTurn).state === "cancelled") complete()
  })
  t.after(async () => { unsubscribe() })
  await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recover this tail" },
  } })
  const native = f.catalog.native
  const commit = native.agentCommit.bind(native)
  let fail = true
  native.agentCommit = async value => {
    if (fail) { fail = false; throw new Error("temporary disk error") }
    return commit(value)
  }
  t.after(async () => { native.agentCommit = commit })
  t.mock.timers.tick(5_000)
  await completed
  assert.equal(f.provider.closeCount, 1)
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(f.service.preview(f.sessionId), undefined)
  const chunks = (await f.service.journal.history(f.sessionId, before.lastEventSeq, 200)).filter(event => event.kind === "acp")
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]!.turnId, running.turns[0]!.id)
})

test("a persistent text commit failure rejects shutdown without acknowledging the preview", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  await until(f.read, () => f.provider.prompts.length === 1)
  await f.service.journal.serial(f.sessionId, async () => {})
  const before = await f.service.journal.session(f.sessionId)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  t.mock.method(console, "error", () => {})
  await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "uncommitted tail" },
  } })
  const native = f.catalog.native
  const commit = native.agentCommit.bind(native)
  let close!: () => void
  const closed = new Promise<void>(resolve => { close = resolve })
  const finish = f.provider.finish.bind(f.provider)
  f.provider.finish = (...args) => { finish(...args); close() }
  native.agentCommit = async () => { throw new Error("persistent disk error") }
  try {
    t.mock.timers.tick(5_000)
    await closed
    await assert.rejects(f.service.close(), /Could not stop Agent sessions/u)
    assert.equal((await f.service.journal.session(f.sessionId)).lastEventSeq, before.lastEventSeq)
    assert.equal(f.service.preview(f.sessionId)?.events.length, 1)
  } finally { native.agentCommit = commit }
})

test("finished turns stay unread until a person acknowledges them, shared across viewers and restart", async t => {
  const f = await setup(t)
  const events: AgentEvent[] = []
  const unsubscribe = f.service.onEvent(event => events.push(event))
  t.after(async () => { unsubscribe() })
  const markRead = (throughSeq: string, actor = f.bob) => f.service.handle("_deskfleet/session/read", {
    sessionId: f.sessionId, operationId: randomUUID(), throughSeq,
  }, actor) as Promise<AgentSnapshot>
  assert.equal(f.snapshot.session.lastCompletedSeq, undefined)
  await f.submit("first completion").result
  const working = await until(f.read, () => f.provider.prompts.length === 1)
  assert.equal(working.session.lastCompletedSeq, undefined)
  await markRead(working.session.lastEventSeq)
  f.provider.finish()
  const completed = await until(f.read, snapshot => snapshot.turns[0]?.state === "completed")
  const completionSeq = completed.session.lastCompletedSeq!
  assert.ok(BigInt(completionSeq) > BigInt(completed.session.lastReadSeq!))
  assert.equal(events.find(event => event.seq === completionSeq)?.kind, "turn")
  assert.ok(events.some(event => event.kind === "session" && "lastCompletedSeq" in event.payload
    && event.payload.lastCompletedSeq === completionSeq))

  await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId }, f.bob)
  await f.service.handle("_deskfleet/session/history", { sessionId: f.sessionId, afterSeq: "0" }, f.bob)
  assert.equal((await f.read()).session.lastReadSeq, working.session.lastEventSeq, "background reads cannot mark a completion as read")
  const acknowledged = await markRead(completed.session.lastEventSeq)
  assert.equal(acknowledged.session.lastReadSeq, completed.session.lastEventSeq)
  assert.equal(acknowledged.session.updatedAt, completed.session.updatedAt, "reading does not reorder recent Sessions")
  assert.deepEqual((await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId }, f.actor) as AgentSnapshot).session, acknowledged.session)
  await f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId: completed.turns[0]!.id }, f.actor)
  assert.equal((await f.read()).session.lastCompletedSeq, completionSeq, "writing an already finished turn does not create unread work")

  await f.submit("another completion").result
  await until(f.read, () => f.provider.prompts.length === 2)
  f.provider.finish("cancelled")
  const cancelled = await until(f.read, snapshot => snapshot.turns[1]?.state === "cancelled")
  assert.ok(BigInt(cancelled.session.lastCompletedSeq!) > BigInt(acknowledged.session.lastReadSeq!))
  const stale = await markRead(working.session.lastEventSeq)
  assert.equal(stale.session.lastReadSeq, acknowledged.session.lastReadSeq)
  assert.equal(stale.session.lastCompletedSeq, cancelled.session.lastCompletedSeq, "a delayed viewer cannot clear a newer turn")
  await assert.rejects(markRead(String(BigInt(stale.session.lastEventSeq) + 100n)), /exceeds Session history/u)
  await assert.rejects(markRead("-1"), /Invalid read watermark/u)
  await assert.rejects(markRead(stale.session.lastEventSeq, { kind: "system" }), /Only a person/u)

  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const archived = await f.read()
  const params = { sessionId: f.sessionId, operationId: randomUUID(), throughSeq: archived.session.lastEventSeq }
  const read = await f.service.handle("_deskfleet/session/read", params, f.bob) as AgentSnapshot
  assert.equal(read.session.archiveState, "archived")
  const recorded = await f.service.handle("_deskfleet/command/get", { operationId: params.operationId }, f.bob) as AgentCommand
  assert.deepEqual(recorded.result, { kind: "session_snapshot", sessionId: f.sessionId })
  assert.deepEqual(JSON.parse(await f.catalog.native.agentCommand(params.operationId)).result, recorded.result)
  assert.deepEqual(await f.service.handle("_deskfleet/session/read", params, f.bob), read, "lost acknowledgements can be retried")
  await f.service.close()
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  try {
    const session = await restored.journal.session(f.sessionId)
    assert.equal(session.lastCompletedSeq, read.session.lastCompletedSeq)
    assert.equal(session.lastReadSeq, read.session.lastReadSeq)
    assert.deepEqual(await restored.handle("_deskfleet/session/read", params, f.bob), { session })
    assert.equal((await restored.journal.session(f.sessionId)).lastEventSeq, session.lastEventSeq, "retry after restart never repeats the mutation")
  } finally { await restored.close() }
})

test("restart recovery marks an interrupted active turn unread without starting a provider", async t => {
  const f = await setup(t)
  await f.submit("interrupted work").result
  const active = await until(f.read, snapshot => snapshot.turns[0]?.state === "running" && snapshot.turns[0].consumed === true)
  await f.service.handle("_deskfleet/session/read", {
    sessionId: f.sessionId, operationId: randomUUID(), throughSeq: active.session.lastEventSeq,
  }, f.bob)
  const connections = f.provider.clients.length
  await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pending at restart" },
  } })
  assert.ok(f.service.preview(f.sessionId))
  const interrupted = await f.read()
  // Stop the old owner before restoring the recorded crash state. Two live
  // journals cannot share a catalog while one still has buffered provider text.
  await f.service.close()
  const stopped = await f.read()
  await f.service.journal.commit(stopped, {
    session: { ...stopped.session, lastReadSeq: stopped.session.lastEventSeq },
    runs: interrupted.runs, turns: interrupted.turns, inputs: interrupted.inputs,
    events: [
      ...interrupted.runs.map(run => f.service.journal.event(f.sessionId, "run", run)),
      ...interrupted.turns.map(turn => f.service.journal.event(f.sessionId, "turn", turn)),
      ...interrupted.inputs.map(input => f.service.journal.event(f.sessionId, "input", input)),
    ],
  })
  const beforeRecovery = await f.read()
  assert.equal(beforeRecovery.turns[0]?.state, "running")
  assert.ok(BigInt(beforeRecovery.session.lastCompletedSeq!) <= BigInt(beforeRecovery.session.lastReadSeq!))
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  try {
    const recovered = await restored.journal.read(f.sessionId)
    assert.equal(recovered.turns[0]?.state, "interrupted")
    assert.ok(BigInt(recovered.session.lastCompletedSeq!) > BigInt(recovered.session.lastReadSeq!))
    assert.equal(f.provider.clients.length, connections)
  } finally { await restored.close() }
})

test("a person can mark the latest completed result unread again", async t => {
  const f = await setup(t)
  const markRead = (throughSeq: string, actor = f.bob) => f.service.handle("_deskfleet/session/read", {
    sessionId: f.sessionId, operationId: randomUUID(), throughSeq,
  }, actor) as Promise<AgentSnapshot>
  const markUnread = (actor: AgentActor = f.bob, operationId = randomUUID()) => f.service.handle("_deskfleet/session/unread", {
    sessionId: f.sessionId, operationId,
  }, actor) as Promise<AgentSnapshot>
  await assert.rejects(markUnread(), /no completed result/u)
  await assert.rejects(markUnread({ kind: "system" }), /Only a person/u)

  await f.submit("first completion").result
  await until(f.read, () => f.provider.prompts.length === 1)
  f.provider.finish()
  const completed = await until(f.read, snapshot => snapshot.turns[0]?.state === "completed")
  const completionSeq = completed.session.lastCompletedSeq!
  const acknowledged = await markRead(completed.session.lastEventSeq)
  assert.ok(BigInt(acknowledged.session.lastReadSeq!) >= BigInt(completionSeq))
  const unread = await markUnread()
  assert.equal(unread.session.lastReadSeq, String(BigInt(completionSeq) - 1n))
  assert.equal(unread.session.lastCompletedSeq, completionSeq)
  assert.equal(unread.session.markedUnreadSeq, completionSeq)
  assert.equal(unread.session.updatedAt, acknowledged.session.updatedAt, "marking unread does not reorder recent Sessions")
  assert.ok(BigInt(unread.session.lastEventSeq) > BigInt(acknowledged.session.lastEventSeq))
  const repeated = await markUnread()
  assert.equal(repeated.session.lastEventSeq, unread.session.lastEventSeq, "an unread Session is not rewritten")
  assert.equal(repeated.session.lastReadSeq, unread.session.lastReadSeq)
  assert.equal(repeated.session.markedUnreadSeq, completionSeq)
  const stale = await markRead(String(BigInt(completionSeq) - 1n))
  assert.equal(stale.session.lastReadSeq, unread.session.lastReadSeq, "an older watermark does not move the unread mark")
  assert.equal(stale.session.markedUnreadSeq, completionSeq)
  const cleared = await markRead(completionSeq)
  assert.equal(cleared.session.lastReadSeq, completionSeq)
  assert.equal(cleared.session.markedUnreadSeq, undefined)

  // A newer completion upgrades a manual unread mark back to a natural completion unread.
  const reMarked = await markUnread()
  assert.equal(reMarked.session.markedUnreadSeq, completionSeq)
  await f.submit("second completion").result
  await until(f.read, () => f.provider.prompts.length === 2)
  f.provider.finish()
  const secondCompleted = await until(f.read, snapshot => snapshot.turns[1]?.state === "completed")
  assert.ok(BigInt(secondCompleted.session.lastCompletedSeq!) > BigInt(completionSeq))
  assert.equal(secondCompleted.session.markedUnreadSeq, undefined, "a newly completed turn clears any manual unread marker")

  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const archived = await markRead((await f.read()).session.lastEventSeq)
  assert.equal(archived.session.archiveState, "archived")
  assert.equal(archived.session.markedUnreadSeq, undefined)
  const operationId = randomUUID()
  const marked = await markUnread(f.bob, operationId)
  assert.equal(marked.session.archiveState, "archived")
  assert.equal(marked.session.lastReadSeq, String(BigInt(marked.session.lastCompletedSeq!) - 1n))
  assert.equal(marked.session.markedUnreadSeq, marked.session.lastCompletedSeq)
  assert.equal(marked.session.updatedAt, archived.session.updatedAt)
  assert.deepEqual(await markUnread(f.bob, operationId), marked, "lost unread marks can be retried")

  await f.service.close()
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  try {
    const session = await restored.journal.session(f.sessionId)
    assert.equal(session.lastReadSeq, marked.session.lastReadSeq)
    assert.equal(session.lastCompletedSeq, marked.session.lastCompletedSeq)
    assert.equal(session.markedUnreadSeq, marked.session.markedUnreadSeq)
  } finally { await restored.close() }
})

test("prompt token usage is persisted per turn and replayed independently from context usage", async t => {
  const f = await setup(t)
  const responses: { stopReason: acp.PromptResponse["stopReason"]; usage?: acp.Usage | null }[] = [
    { stopReason: "end_turn", usage: { totalTokens: 140, inputTokens: 100, outputTokens: 40,
      thoughtTokens: 10, cachedReadTokens: 60, cachedWriteTokens: 0, _meta: { provider: { model: "fixture" } } } },
    { stopReason: "cancelled", usage: { totalTokens: 37, inputTokens: 25, outputTokens: 12, thoughtTokens: null } },
    { stopReason: "end_turn", usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0 } },
    { stopReason: "end_turn" },
    { stopReason: "end_turn", usage: null },
  ]
  const finishedTurns: AgentSnapshot["turns"] = []
  for (const [index, response] of responses.entries()) {
    await f.submit(`turn ${index}`).result
    await until(f.read, () => f.provider.prompts.length === index + 1)
    await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: {
      sessionUpdate: "usage_update", used: 8_000, size: 128_000, cost: { amount: 0.25, currency: "USD" },
    } })
    f.provider.finish(response.stopReason, response.usage)
    const snapshot = await until(f.read, value => value.turns.length === index + 1
      && value.turns[index].state === (response.stopReason === "cancelled" ? "cancelled" : "completed"))
    const turn = snapshot.turns[index]
    assert.deepEqual(turn.usage, response.usage ?? undefined)
    if (response.usage == null) assert.equal("usage" in turn, false, "missing usage is unknown, not zero or context usage")
    finishedTurns.push(turn)
  }
  assert.deepEqual((await f.read()).turns, finishedTurns, "later turns do not overwrite earlier usage")
  const history = await f.service.journal.history(f.sessionId, "0", 200)
  for (const turn of finishedTurns) {
    const completed = history.filter(event => event.kind === "turn" && "id" in event.payload && event.payload.id === turn.id).at(-1)
    assert.deepEqual(completed?.payload, turn, "the committed turn event contains the same usage as the snapshot")
  }
  await f.service.close()
  const restarted = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restarted.init()
  try {
    assert.deepEqual((await restarted.journal.read(f.sessionId)).turns, finishedTurns)
    const replayed = await restarted.journal.history(f.sessionId, "0", 200)
    assert.deepEqual(replayed.filter(event => event.kind === "turn"), history.filter(event => event.kind === "turn"))
  } finally { await restarted.close() }
})

test("local composer without MCP finds files and returns no Session candidates while still rejecting selected Session references", async t => {
  const f = await setup(t)
  const actor = f.service.actor()
  const scope = { workspaceId: f.snapshot.session.workspaceId }
  const files = await f.service.handle("_deskfleet/composer/references", { ...scope, kind: "file", query: "README" }, actor) as ComposerReferenceResult
  assert.equal(files.items.length, 1)
  assert.equal(files.items[0]?.name, "README.md")
  for (const viewer of [actor, { ...f.actor, deviceId: "browser-device" }]) {
    assert.deepEqual(await f.service.handle("_deskfleet/composer/references", { ...scope, kind: "session", query: "" }, viewer), { items: [], truncated: false })
    await assert.rejects(f.service.handle("_deskfleet/composer/resolve", { sessionId: f.sessionId, references: [{
      kind: "session", originId: f.service.journal.identity.originId, workspaceId: scope.workspaceId, sessionId: f.sessionId,
    }] }, viewer), /require the built-in MCP server and an authenticated user/u)
  }
  await assert.rejects(f.service.handle("_deskfleet/composer/references", { sessionId: f.sessionId, workspaceId: "9223372036854775807", kind: "session", query: "" }, actor), /outside the reference Workspace/u)
})

test("rename preserves running work, synchronizes its audited title, and takes precedence over provider updates", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  // A running turn is persisted before quota consumption and provider dispatch.
  await until(f.read, snapshot => snapshot.turns.some(turn => turn.state === "running") && f.provider.prompts.length === 1)
  await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: { sessionUpdate: "session_info_update", title: "Provider title" } })
  const before = await f.read()
  assert.equal(before.session.title, "Provider title")
  const uploads: { snapshot: AgentSnapshot; commands: AgentCommand[]; events: AgentEvent[] }[] = []
  const sync = new CentralSync(f.service, f.catalog, f.providers, async (path, body) => {
    if (path.endsWith("catalog")) return {}
    const upload = body as typeof uploads[number]
    uploads.push(upload)
    return { lastEventSeq: upload.snapshot.session.lastEventSeq }
  }, async () => false)
  try {
    sync.enable()
    await sync.flush()
    const params = { sessionId: f.sessionId, operationId: randomUUID(), title: "  Investigate payment errors  " }
    const renamed = await f.service.handle("_deskfleet/session/rename", params, f.bob) as AgentSessionUpdate
    assert.equal(renamed.session.title, "Investigate payment errors")
    assert.equal(renamed.session.titleCustomized, true)
    assert.deepEqual(Object.keys(renamed), ["session"])
    assert.deepEqual(renamed.session, { ...before.session, title: renamed.session.title, titleCustomized: true,
      lastEventSeq: renamed.session.lastEventSeq, updatedAt: renamed.session.updatedAt })
    assert.deepEqual(await f.read(), { ...before, ...renamed })
    await sync.flush()
    const upload = uploads.at(-1)!
    assert.deepEqual(upload.snapshot, { ...renamed, runs: before.runs, turns: before.turns })
    assert.ok(upload.events.some(event => event.kind === "session" && (event.payload as AgentSnapshot["session"]).title === renamed.session.title))
    const receipt = upload.commands.find(command => command.operationId === params.operationId)!
    assert.equal(receipt.actor.userId, "bob")
    assert.equal(receipt.status, "completed")
    assert.deepEqual(receipt.result, { kind: "session_snapshot", sessionId: f.sessionId })
    assert.deepEqual(JSON.parse(await f.catalog.native.agentCommand(params.operationId)).result, receipt.result)
    assert.deepEqual(upload.events.filter(event => event.commandId === receipt.id).map(event => event.kind), ["session"], "rename has no separately accepted intermediate command")
    assert.deepEqual(await f.service.handle("_deskfleet/session/rename", params, f.bob), renamed)
    assert.deepEqual(await f.read(), { ...before, ...renamed }, "a retry does not emit another event")
    const latest = await f.service.handle("_deskfleet/session/rename", { ...params, operationId: randomUUID(), title: "Latest title" }, f.bob) as AgentSessionUpdate
    assert.deepEqual(await f.service.handle("_deskfleet/session/rename", params, f.bob), latest, "retry resolves current state without repeating the old rename")
    assert.deepEqual(await f.read(), { ...before, ...latest })
    await assert.rejects(f.service.handle("_deskfleet/session/rename", params, f.actor), /reused/u)
    await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: { sessionUpdate: "session_info_update", title: "Later provider title" } })
    assert.equal((await f.read()).session.title, latest.session.title)
    assert.equal(f.provider.clients.length, 1)
    assert.equal(f.provider.cancelCount, 0)
  } finally { await sync.close() }
})

test("generated Session titles from create, submit, and provider updates are truncated for tabs", async t => {
  const f = await setup(t)
  const long = "Please investigate why the payment webhook retries forever and dumps a huge stack"
  assert.equal((await f.read()).session.title, "")
  await f.provider.client.onUpdate({
    sessionId: "provider-conversation",
    update: { sessionUpdate: "session_info_update", title: `  ${long}  ` },
  })
  assert.equal((await f.read()).session.title, long.slice(0, MAX_GENERATED_TITLE_LENGTH))

  const created = await f.service.handle("_deskfleet/session/create", {
    ...f.create, operationId: randomUUID(), title: `  ${long}  `,
  }, f.actor) as AgentSnapshot
  assert.equal(created.session.title, long.slice(0, MAX_GENERATED_TITLE_LENGTH))
  assert.equal(created.session.title.length, MAX_GENERATED_TITLE_LENGTH)

  const untitled = await f.service.handle("_deskfleet/session/create", {
    workspaceId: f.create.workspaceId, operationId: randomUUID(), provider: f.create.provider, context: "worktree",
  }, f.actor) as AgentSnapshot
  assert.equal(untitled.session.title, "")
  await f.service.handle("_deskfleet/input/submit", {
    sessionId: untitled.session.id, operationId: randomUUID(),
    content: [{ type: "text", text: `${long}\nsecond line` }], delivery: "backlog",
  }, f.actor)
  assert.equal((await f.service.journal.read(untitled.session.id)).session.title, long.slice(0, MAX_GENERATED_TITLE_LENGTH))
})

test("rename validates titles and persists customization for archived and machine-scoped Sessions", async t => {
  const f = await setup(t)
  const rename = (sessionId: string, title: unknown) => f.service.handle("_deskfleet/session/rename", {
    sessionId, title, operationId: randomUUID(),
  }, f.actor) as Promise<AgentSessionUpdate>
  for (const title of [undefined, 42, "", " \t\n ", "invalid\0title", "x".repeat(201)]) {
    await assert.rejects(rename(f.sessionId, title), /Session titles?/u)
  }
  assert.equal((await f.read()).session.title, f.snapshot.session.title)
  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const archived = await f.read()
  const renamed = await rename(f.sessionId, "Archived investigation")
  assert.equal(renamed.session.archiveState, "archived")
  assert.deepEqual((await f.read()).runs, archived.runs)
  assert.equal(f.provider.clients.length, 1)
  const home = await f.service.handle("_deskfleet/session/create", { operationId: randomUUID(), provider: f.create.provider, context: "directory" }, f.actor) as AgentSnapshot
  const renamedHome = await rename(home.session.id, "Home investigation")
  assert.equal(renamedHome.session.workspaceId, undefined)
  assert.equal(renamedHome.session.title, "Home investigation")
  await f.service.close()
  const restarted = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restarted.init()
  try {
    assert.equal((await restarted.journal.read(f.sessionId)).session.titleCustomized, true)
    assert.equal((await restarted.journal.read(f.sessionId)).session.title, "Archived investigation")
    await restarted.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    await restarted.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    await f.provider.client.onUpdate({ sessionId: "provider-conversation", update: { sessionUpdate: "session_info_update", title: "Resumed provider title" } })
    assert.equal((await restarted.journal.read(f.sessionId)).session.title, "Archived investigation")
  } finally { await restarted.close() }
})

test("archive retains protected local changes and disabled cleanup retains clean checkouts", async t => {
  for (const disabled of [false, true]) await t.test(disabled ? "disabled" : "protected", async t => {
    const f = await setup(t)
    const preferences = await f.catalog.getWorktreePreferences()
    preferences.cleanup.archived = !disabled
    await writeWorktreePreferences(join(f.directory, "daemon"), preferences)
    const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
    if (!disabled) await writeFile(join(cwd, "local.txt"), "keep my work\n")
    await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    assert.equal((await f.read()).session.archiveState, "archived")
    assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
    await f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    if (!disabled) assert.equal(await readFile(join(cwd, "local.txt"), "utf8"), "keep my work\n")
    assert.equal((await f.read()).session.archiveState, "active")
  })
})

test("automatic cleanup fences changed history, running turns, visitors and late local edits", async t => {
  const f = await setup(t)
  const settings = (await f.catalog.getWorktreePreferences()).cleanup
  const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
  const first = (await f.read()).session.lastEventSeq
  await f.submit("task").result
  await until(f.read, state => state.turns.some(turn => turn.state === "running") && f.provider.prompts.length === 1)
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings)
  assert.equal((await f.read()).session.archiveState, "active")
  f.provider.finish()
  await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  await f.service.cleanupWorktree(f.sessionId, first, settings)
  assert.equal((await f.read()).session.archiveState, "active")
  await f.service.attend(f.sessionId, "viewer", f.actor)
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings)
  assert.equal((await f.read()).session.archiveState, "active")
  f.service.leave(f.sessionId, "viewer")
  await f.service.journal.serial(f.sessionId, async () => {})
  const preferences = await f.catalog.getWorktreePreferences()
  await writeWorktreePreferences(join(f.directory, "daemon"), { ...preferences, cleanup: { ...settings, unchanged: false } })
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings)
  assert.equal((await f.read()).session.archiveState, "active")
  await writeWorktreePreferences(join(f.directory, "daemon"), preferences)
  const candidate = worktreeCleanupFingerprint((await f.catalog.inspectSessionWorktreeCleanup(f.sessionId, settings.keepLocalChanges))!)
  await execute("git", ["-C", cwd, "switch", "-c", "feat/changed-since-scan"])
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings, candidate)
  assert.equal((await f.read()).session.archiveState, "active")
  const stop = f.service.onSessionArchive(async () => { await writeFile(join(cwd, "late.txt"), "keep\n") })
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings)
  assert.equal((await f.read()).session.archiveState, "active")
  assert.equal(await readFile(join(cwd, "late.txt"), "utf8"), "keep\n")
  stop()
  await rm(join(cwd, "late.txt"))
  await f.service.cleanupWorktree(f.sessionId, (await f.read()).session.lastEventSeq, settings)
  assert.equal((await f.read()).session.archiveState, "archived")
  await assert.rejects(readdir(cwd), { code: "ENOENT" })
  await f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
})

test("archive removes generated files but retains history, and restore recreates the checkout without starting work", async t => {
  const f = await setup(t)
  const preferences = await f.catalog.getWorktreePreferences()
  preferences.cleanup.keepLocalChanges = "none"
  await writeWorktreePreferences(join(f.directory, "daemon"), preferences)
  const browser: AgentActor = { kind: "user", userId: "browser-user", deviceId: "browser-device" }
  const worktree = (await f.catalog.sessionWorktree(f.sessionId))!
  const cwd = worktree.directories[0]!.path
  await writeFile(join(cwd, "README.md"), "uncommitted changes\n")
  await writeFile(join(cwd, "untracked.txt"), "untracked content\n")
  await f.submit("hold", browser).result
  await until(f.read, () => f.provider.prompts.length === 1)
  await f.submit("queued", browser).result
  const permissionResult = f.provider.askPermission()
  const questionResult = f.provider.askQuestion()
  const before = await until(f.read, state => state.permissions.some(permission => permission.state === "pending") && state.elicitations.some(question => question.state === "pending"))
  const pendingPermission = before.permissions.find(permission => permission.state === "pending")!
  const pendingQuestion = before.elicitations.find(question => question.id === before.elicitations[0]!.id)!
  const closed: string[] = []
  f.service.onSessionArchive(async id => { closed.push(id) })
  const archive = { sessionId: f.sessionId, operationId: randomUUID() }
  await f.service.handle("_deskfleet/session/archive", archive, browser)
  const archived = await f.read()
  assert.equal(archived.session.archiveState, "archived")
  assert.equal(archived.session.lifecycle, "ready")
  assert.deepEqual(closed, [worktree.id])
  assert.deepEqual((await permissionResult).outcome, { outcome: "cancelled" })
  assert.deepEqual(await questionResult, { action: "cancel" })
  assert.equal(archived.permissions.find(permission => permission.id === pendingPermission.id)?.state, "cancelled")
  assert.equal(archived.elicitations.find(question => question.id === pendingQuestion.id)?.state, "cancelled")
  assert.equal(archived.inputs.length, 2)
  assert.equal(archived.inputs[1]!.state, "pending")
  assert.deepEqual(archived.inputs[0]!.author, browser)
  assert.ok(archived.runs.every(run => run.state === "stopped"))
  await assert.rejects(readdir(cwd), { code: "ENOENT" })
  assert.deepEqual(await f.catalog.sessionWorktree(f.sessionId), worktree)
  const afterArchive = await f.read()
  assert.deepEqual(await f.service.handle("_deskfleet/session/archive", archive, browser), { session: afterArchive.session })
  assert.deepEqual(await f.read(), afterArchive, "an archive retry only reads the recorded target")
  const calls = [
    ["_deskfleet/session/resume", {}],
    ["_deskfleet/session/configure", { model: "second" }],
    ["_deskfleet/input/submit", { content: [{ type: "text", text: "blocked" }], delivery: "backlog" }],
    ["_deskfleet/permission/respond", { permissionId: pendingPermission.id, optionId: "allow" }],
    ["_deskfleet/elicitation/respond", { elicitationId: pendingQuestion.id, response: { action: "accept", content: { direction: "left" } } }],
    ["_deskfleet/input/retry", { inputId: archived.inputs[1]!.id }],
  ] as const
  for (const [method, params] of calls) {
    await assert.rejects(f.service.handle(method, { sessionId: f.sessionId, operationId: randomUUID(), ...params }, browser), /Restore this Session/u)
  }
  await assert.rejects(f.service.withActiveSession(f.sessionId, async () => { throw new Error("must not start") }), /Restore this Session/u)
  const commands = await f.service.journal.commands(f.sessionId)
  assert.equal(commands.find(command => command.operationId === archive.operationId)?.status, "completed")
  const events = await f.service.journal.history(f.sessionId, "0", 200)
  assert.ok(events.some(event => event.kind === "command" && "operationId" in event.payload && event.payload.operationId === archive.operationId && event.payload.status === "completed"))
  assert.ok(events.some(event => event.kind === "acp"))
  await f.service.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, browser)
  assert.equal(f.provider.clients.length, 1)
  await f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, browser)
  const restored = await f.read()
  assert.equal(restored.session.archiveState, "active")
  assert.equal(restored.session.id, archived.session.id)
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
  await assert.rejects(readFile(join(cwd, "untracked.txt")), { code: "ENOENT" })
  assert.equal(restored.inputs[1]!.state, "pending")
  assert.equal(restored.elicitations.find(question => question.id === pendingQuestion.id)?.state, "cancelled")
  assert.deepEqual(f.provider.prompts, ["hold"])
  assert.equal(f.provider.clients.length, 1)
  await f.submit("new explicit request", browser).result
  await until(f.read, () => f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.prompts, ["hold", "queued"])
  assert.deepEqual(f.provider.resumes, ["provider-conversation"])
})

test("reclaiming legacy archived checkouts preserves archived state and does not close resources again", async t => {
  const f = await setup(t)
  const preferences = await f.catalog.getWorktreePreferences()
  preferences.cleanup.keepLocalChanges = "none"
  await writeWorktreePreferences(join(f.directory, "daemon"), preferences)
  const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
  await writeFile(join(cwd, "untracked.txt"), "old archived checkout\n")
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  // Archives created before reclamation closed resources but retained files.
  await f.service.journal.serial(f.sessionId, async () => {
    const snapshot = await f.read()
    const session = { ...snapshot.session, archiveState: "archived" as const }
    await f.service.journal.commit(snapshot, { session, events: [f.service.journal.event(f.sessionId, "session", session)] })
  })
  const before = (await f.read()).session
  const closes = f.provider.closeCount
  f.service.onSessionArchive(async () => { assert.fail("Archived resources must already be closed") })
  const cleanup = f.catalog.archiveSessionWorktree.bind(f.catalog)
  f.catalog.archiveSessionWorktree = async id => {
    assert.equal((await f.read()).session.archiveState, "archived")
    await cleanup(id)
  }
  const result = await f.service.handle("_deskfleet/session/archive", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor) as AgentSnapshot
  assert.deepEqual(result.session, { ...before, lastEventSeq: result.session.lastEventSeq })
  assert.equal(f.provider.closeCount, closes)
  await assert.rejects(readdir(cwd), { code: "ENOENT" })
  const events = await f.service.journal.history(f.sessionId, before.lastEventSeq, 20)
  assert.ok(events.every(event => event.kind === "command"))
  await f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
  await assert.rejects(readFile(join(cwd, "untracked.txt")), { code: "ENOENT" })
})

test("archive rejects an unrecoverable legacy checkout before changing Session state", async t => {
  for (const archiveState of ["active", "archived"] as const) {
    await t.test(archiveState, async t => {
      const f = await setup(t)
      const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
      const revision = (await execute("git", ["-C", cwd, "rev-parse", "HEAD"])).stdout.trim()
      const path = join(f.directory, "daemon", "session-worktrees", f.sessionId, "manifest.json")
      const manifest = JSON.parse(await readFile(path, "utf8"))
      delete manifest.worktrees[0].revision
      await writeFile(path, JSON.stringify(manifest))
      await execute("git", ["-C", f.repository, "worktree", "remove", cwd])
      if (archiveState === "archived") {
        // Archives created before checkout reclamation kept their manifests
        // and files without recording a committed revision.
        await f.service.journal.serial(f.sessionId, async () => {
          const snapshot = await f.read()
          const session = { ...snapshot.session, archiveState }
          await f.service.journal.commit(snapshot, { session, events: [f.service.journal.event(f.sessionId, "session", session)] })
        })
      }
      const before = (await f.read()).session
      const closes = f.provider.closeCount
      const failed = { sessionId: f.sessionId, operationId: randomUUID() }
      await assert.rejects(f.service.handle("_deskfleet/session/archive", failed, f.actor), /original Git revision is unavailable/u)
      const after = (await f.read()).session
      // The failed command is audited without emitting a Session transition.
      assert.deepEqual(after, { ...before, lastEventSeq: after.lastEventSeq })
      assert.ok((await f.service.journal.history(f.sessionId, before.lastEventSeq, 20)).every(event => event.kind === "command"))
      assert.equal(f.provider.closeCount, closes)
      assert.equal((await f.service.journal.command(failed.operationId))?.status, "failed")

      // Repairing the externally removed checkout lets the same Session retry
      // normally without editing its persisted archive state.
      await execute("git", ["-C", f.repository, "worktree", "add", "--detach", cwd, revision])
      const archived = await f.service.handle("_deskfleet/session/archive", {
        sessionId: f.sessionId, operationId: randomUUID(),
      }, f.actor) as AgentSnapshot
      assert.equal(archived.session.archiveState, "archived")
      const restored = await f.service.handle("_deskfleet/session/restore", {
        sessionId: f.sessionId, operationId: randomUUID(),
      }, f.actor) as AgentSnapshot
      assert.equal(restored.session.archiveState, "active")
      assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
    })
  }
})

test("archive retains a legacy revision before shutdown and captures the final committed HEAD afterward", async t => {
  for (const duringShutdown of ["remove checkout", "commit changes"] as const) {
    await t.test(duringShutdown, async t => {
      const f = await setup(t)
      const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
      const path = join(f.directory, "daemon", "session-worktrees", f.sessionId, "manifest.json")
      const manifest = JSON.parse(await readFile(path, "utf8"))
      delete manifest.worktrees[0].revision
      await writeFile(path, JSON.stringify(manifest))
      f.service.onSessionArchive(async () => {
        if (duringShutdown === "remove checkout") {
          await execute("git", ["-C", f.repository, "worktree", "remove", cwd])
        } else {
          await writeFile(join(cwd, "README.md"), "committed during shutdown\n")
          await execute("git", ["-C", cwd, "add", "."])
          await execute("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "shutdown"])
        }
      })
      await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
      assert.equal((await f.read()).session.archiveState, "archived")
      await f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
      assert.equal((await f.read()).session.archiveState, "active")
      assert.equal(await readFile(join(cwd, "README.md"), "utf8"), duringShutdown === "remove checkout" ? "fixture\n" : "committed during shutdown\n")
    })
  }
})

test("failed archive retains archiving admission state and retry survives service restart", async t => {
  const f = await setup(t)
  let failures = 1
  f.service.onSessionArchive(async () => { if (failures-- > 0) throw new Error("PTY close failed") })
  const failed = { sessionId: f.sessionId, operationId: randomUUID() }
  await assert.rejects(f.service.handle("_deskfleet/session/archive", failed, f.actor), /resources could not all be closed/u)
  assert.equal((await f.read()).session.archiveState, "archiving")
  assert.equal((await f.service.journal.command(failed.operationId))?.status, "failed")
  await assert.rejects(f.service.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor), /Finish archiving/u)
  await assert.rejects(f.submit("blocked while archiving").result, /Restore this Session/u)
  assert.ok(await f.catalog.sessionWorktree(f.sessionId))
  await f.service.close()
  const restarted = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restarted.init()
  try {
    assert.equal((await restarted.journal.read(f.sessionId)).session.archiveState, "archiving")
    let closed = false
    restarted.onSessionArchive(async () => { closed = true })
    await restarted.resumeArchiving()
    assert.equal((await restarted.journal.read(f.sessionId)).session.archiveState, "archived")
    assert.equal(closed, true)
    assert.equal(f.provider.clients.length, 1)
    const restored = await restarted.handle("_deskfleet/session/restore", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor) as AgentSnapshot
    assert.equal(restored.session.archiveState, "active")
    assert.equal(f.provider.clients.length, 1)
  } finally { await restarted.close() }
})

test("close drains an in-flight resumeArchiving journal listing", async t => {
  const f = await setup(t)
  let releaseList!: () => void
  const listGate = new Promise<void>(resolve => { releaseList = resolve })
  let listing = false
  const list = f.service.journal.list.bind(f.service.journal)
  f.service.journal.list = async () => {
    listing = true
    await listGate
    return list()
  }
  const resume = f.service.resumeArchiving()
  for (let n = 0; n < 400 && !listing; n++) await delay(5)
  assert.equal(listing, true)
  let closed = false
  const closing = f.service.close().then(() => { closed = true })
  await delay(20)
  assert.equal(closed, false)
  releaseList()
  await closing
  await resume
})

test("archive serializes with terminal admission and never completes before resource closure", async t => {
  const f = await setup(t)
  const cwd = (await f.catalog.sessionWorktree(f.sessionId))!.directories[0]!.path
  let releaseAdmission!: () => void
  let releaseClosure!: () => void
  const admission = new Promise<void>(resolve => { releaseAdmission = resolve })
  const closure = new Promise<void>(resolve => { releaseClosure = resolve })
  let admitted = false
  let closing = false
  f.service.onSessionArchive(async () => { closing = true; await closure })
  try {
    const dial = f.service.withActiveSession(f.sessionId, async () => { admitted = true; await admission })
    await until(f.read, () => admitted)
    let completed = false
    const archive = f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
      .then(result => { completed = true; return result as AgentSnapshot })
    assert.equal(closing, false)
    releaseAdmission()
    await dial
    await until(f.read, state => closing && state.session.archiveState === "archiving")
    assert.equal(completed, false)
    assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
    await assert.rejects(f.service.withActiveSession(f.sessionId, async () => {}), /Restore this Session/u)
    releaseClosure()
    assert.equal((await archive).session.archiveState, "archived")
    await assert.rejects(readdir(cwd), { code: "ENOENT" })
  } finally {
    // setup() closes the service first in its after hook, so unblock pending
    // archive operations before teardown even when an assertion fails.
    releaseAdmission()
    releaseClosure()
  }
})

test("checkout cleanup and recreation failures leave archive and restore retryable", async t => {
  const f = await setup(t)
  const worktree = (await f.catalog.sessionWorktree(f.sessionId))!
  const cwd = worktree.directories[0]!.path
  const archive = f.catalog.archiveSessionWorktree.bind(f.catalog)
  f.catalog.archiveSessionWorktree = async () => { throw new Error("Checkout cleanup failed") }
  await assert.rejects(f.service.handle("_deskfleet/session/archive", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor), /Checkout cleanup failed/u)
  assert.equal((await f.read()).session.archiveState, "archiving")
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
  f.catalog.archiveSessionWorktree = archive
  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await assert.rejects(readdir(cwd), { code: "ENOENT" })

  const restore = f.catalog.restoreSessionWorktree.bind(f.catalog)
  f.catalog.restoreSessionWorktree = async () => { throw new Error("Checkout recreation failed") }
  await assert.rejects(f.service.handle("_deskfleet/session/restore", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor), /Checkout recreation failed/u)
  assert.equal((await f.read()).session.archiveState, "archived")
  assert.deepEqual(await f.catalog.sessionWorktree(f.sessionId), worktree)
  assert.equal(f.provider.clients.length, 1)
  f.catalog.restoreSessionWorktree = restore
  const restored = await f.service.handle("_deskfleet/session/restore", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor) as AgentSnapshot
  assert.equal(restored.session.archiveState, "active")
  assert.equal(await readFile(join(cwd, "README.md"), "utf8"), "fixture\n")
  assert.equal(f.provider.clients.length, 1)
})

test("concurrent users share durable backlog and retries do not duplicate inputs or worktrees", async t => {
  const f = await setup(t)
  const again = await f.service.handle("_deskfleet/session/create", f.create, f.actor) as AgentSnapshot
  assert.equal(again.session.id, f.sessionId)
  const first = f.submit("hold")
  const receipt = await first.result
  await until(f.read, state => state.turns.some(turn => turn.state === "running") && f.provider.prompts.length === 1)
  const second = f.submit("next", f.bob)
  await second.result
  assert.deepEqual(await f.service.handle("_deskfleet/input/submit", first.params, f.actor), receipt)
  let state = await f.read()
  assert.equal(state.inputs.length, 2)
  assert.equal(state.inputs.find(input => input.author.userId === "bob")?.state, "pending")
  assert.deepEqual(f.provider.prompts, ["hold"])
  await assert.rejects(f.service.handle("_deskfleet/input/submit", { ...first.params, content: [{ type: "text", text: "different" }] }, f.actor), /reused/u)
  f.provider.finish()
  state = await until(f.read, state => state.turns.length === 2 && state.turns[1]?.state === "running" && f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.prompts, ["hold", "next"])
  assert.equal(state.inputs[1]?.author.sourceMachine?.id, "2")
  const events = await f.service.journal.history(f.sessionId, "0", 200)
  assert.deepEqual(events.map(event => event.seq), events.map((_, i) => String(i + 1)))
  assert.ok(events.some(event => event.kind === "acp"))
  assert.equal((await f.catalog.native.snapshot()).workspaces[0]?.worktrees.filter(worktree => worktree.sessionId).length, 1)
})

test("steering consumes a selected candidate once and keeps its author separate from its dispatcher", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  let state = await until(f.read, state => state.turns.some(turn => turn.state === "running") && f.provider.prompts.length === 1)
  const turn = state.turns[0]!
  const candidate = await f.submit("change direction").result
  await f.service.handle("_deskfleet/input/steer", { sessionId: f.sessionId, operationId: randomUUID(), inputId: candidate.inputId, turnId: turn.id }, f.bob)
  state = await until(f.read, state => state.inputs.find(input => input.id === candidate.inputId)?.state === "delivered")
  const input = state.inputs.find(input => input.id === candidate.inputId)!
  assert.equal(input.author.userId, "alice")
  assert.equal(input.dispatcher?.userId, "bob")
  assert.equal(input.actualDelivery, "steer")
  assert.equal(input.turnId, turn.id)
  assert.deepEqual(f.provider.steers, ["change direction"])
  assert.equal(state.turns.filter(turn => turn.consumed).length, 1, "current-turn steering does not consume another turn")
  await assert.rejects(f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId: turn.id, requireUnshared: true }, f.actor), /sharing this turn/)
  const answer = f.provider.askQuestion()
  const pending = await until(f.read, s => s.elicitations.some(q => q.state === "pending"))
  const form = { sessionId: f.sessionId, elicitationId: pending.elicitations[0]!.id, response: { action: "accept", content: { direction: "left" } } }
  await assert.rejects(f.service.handle("_deskfleet/elicitation/respond", { ...form, operationId: randomUUID(), requireUnshared: true }, f.actor), /sharing this turn/)
  await f.service.handle("_deskfleet/elicitation/respond", { ...form, operationId: randomUUID() }, f.actor)
  assert.deepEqual(await answer, form.response)
  assert.equal(f.provider.cancelCount, 0)
  f.provider.finish()
  await until(f.read, state => state.turns.every(turn => turn.state === "completed"))
  await delay(30)
  assert.deepEqual(f.provider.prompts, ["hold"])
})

test("a steer arriving after an exclusive stop starts its own turn", async t => {
  const f = await setup(t)
  await f.submit("original").result
  const started = await until(f.read, () => f.provider.prompts.length === 1)
  const turnId = started.turns[0]!.id
  const finish = f.provider.finish.bind(f.provider)
  f.provider.finish = () => {} // The provider acknowledges cancellation before ending the prompt.
  try {
    await f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId, requireUnshared: true }, f.actor)
    const second = await f.submit("independent follow-up", f.bob, "steer", turnId).result
    await until(f.read, state => state.inputs.some(input => input.id === second.inputId && input.state === "dispatching"))
    finish("cancelled")
    const next = await until(f.read, () => f.provider.prompts.length === 2)
    assert.equal(next.turns[0]?.state, "cancelled")
    assert.equal(next.turns[1]?.initialInputId, second.inputId)
    assert.deepEqual(f.provider.steers, [])
    assert.deepEqual(f.provider.prompts, ["original", "independent follow-up"])
  } finally { f.provider.finish = finish; finish() }
})

for (const direct of [false, true]) {
  test(`${direct ? "direct submission" : "backlog action"} cannot steer commands and retains them for the next turn`, async t => {
    const f = await setup(t)
    await f.submit("hold").result
    const active = await until(f.read, state => state.turns.some(turn => turn.state === "running") && f.provider.prompts.length === 1)
    const operationId = randomUUID()
    const receipt = await f.service.handle("_deskfleet/input/submit", {
      sessionId: f.sessionId, operationId, delivery: direct ? "steer" : "backlog", turnId: active.turns[0]!.id,
      content: [
        { type: "resource_link", uri: "file:///workspace/README.md", name: "README.md" },
        { type: "text", text: "  /skill:release notes" },
      ],
    }, f.actor) as AgentReceipt
    const steeringId = direct ? operationId : randomUUID()
    if (!direct) await f.service.handle("_deskfleet/input/steer", {
      sessionId: f.sessionId, operationId: steeringId, inputId: receipt.inputId, turnId: active.turns[0]!.id,
    }, f.bob)
    const rejected = await until(
      () => f.service.handle("_deskfleet/command/get", { operationId: steeringId }, f.actor) as Promise<{ status: string; error?: string }>,
      command => command?.status === "rejected",
    )
    assert.match(rejected.error!, /Commands must start a new turn/)
    const input = (await f.read()).inputs.find(input => input.id === receipt.inputId)!
    assert.equal(input.state, "pending")
    assert.equal(input.requestedDelivery, "backlog")
    assert.equal(input.dispatchCommandId, undefined)
    assert.equal(input.error, undefined)
    assert.deepEqual(f.provider.steers, [])
    f.provider.finish()
    await until(f.read, () => f.provider.prompts.length === 2)
    assert.deepEqual(f.provider.prompts, ["hold", "  /skill:release notes"])
    f.provider.finish()
    await until(f.read, state => state.inputs.find(input => input.id === receipt.inputId)?.state === "delivered")
    assert.equal((await f.read()).inputs.find(input => input.id === receipt.inputId)?.actualDelivery, "turn_start")
  })
}

test("steer at the turn boundary becomes a tracked normal prompt and unknown delivery never retries", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  const state = await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  const steer = await f.submit("race", f.bob, "steer", state.turns[0]!.id).result
  await until(f.read, state => state.turns.length === 2 && state.turns[1]?.state === "running" && f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.prompts, ["hold", "race"])
  assert.equal((await f.read()).turns.filter(turn => turn.consumed).length, 2, "promptRequired fallback consumes a new turn")
  const uncertain = await f.submit("uncertain", f.actor, "steer", (await f.read()).turns[1]!.id).result
  await until(f.read, state => state.inputs.find(input => input.id === uncertain.inputId)?.state === "uncertain")
  f.provider.finish()
  await until(f.read, state => state.inputs.find(input => input.id === steer.inputId)?.state === "delivered")
  await delay(30)
  assert.deepEqual(f.provider.prompts, ["hold", "race"])
})

test("permission races resolve once, all decisions are audited, and a stale cancel cannot cancel the next turn", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  let state = await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  const firstTurn = state.turns[0]!
  const permissionResponse = f.provider.askPermission()
  state = await until(f.read, state => state.permissions.length === 1)
  const permissionId = state.permissions[0]!.id
  const decisions = [
    { sessionId: f.sessionId, operationId: randomUUID(), permissionId, optionId: "allow" },
    { sessionId: f.sessionId, operationId: randomUUID(), permissionId, optionId: "reject" },
  ]
  const results = await Promise.all(decisions.map((params, i) => f.service.handle("_deskfleet/permission/respond", params, i ? f.bob : f.actor)))
  assert.deepEqual(results[0], results[1])
  const answer = await permissionResponse
  assert.equal(answer.outcome.outcome, "selected")
  for (const decision of decisions) assert.equal((await f.service.journal.command(decision.operationId))?.status, "completed")
  await f.submit("next").result
  f.provider.finish()
  await until(f.read, state => state.turns.length === 2 && f.provider.prompts.length === 2)
  await f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId: firstTurn.id }, f.bob)
  assert.equal(f.provider.cancelCount, 0)
})

test("questions persist before response and concurrent viewers share the first valid answer", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  await until(f.read, () => f.provider.prompts.length === 1)
  const answer = f.provider.askQuestion()
  let state = await until(f.read, state => state.elicitations.length === 1)
  const elicitationId = state.elicitations[0]!.id
  const invalid = { sessionId: f.sessionId, operationId: randomUUID(), elicitationId, response: { action: "accept", content: { direction: "invalid" } } }
  await assert.rejects(f.service.handle("_deskfleet/elicitation/respond", invalid, f.actor), /Invalid answer/u)
  assert.equal((await f.read()).elicitations[0]!.state, "pending")
  assert.equal((await f.service.journal.command(invalid.operationId))?.status, "failed")
  const decisions = ["left", "right"].map(direction => ({
    sessionId: f.sessionId, operationId: randomUUID(), elicitationId, response: { action: "accept", content: { direction } },
  }))
  const results = await Promise.all(decisions.map((params, i) => f.service.handle("_deskfleet/elicitation/respond", params, i ? f.bob : f.actor))) as AgentElicitation[]
  assert.deepEqual(results[0], results[1])
  assert.deepEqual(await answer, results[0]!.response)
  assert.equal(results[0]!.state, "resolved")
  assert.equal(results[0]!.turnId, state.turns[0]!.id)
  for (const decision of decisions) assert.equal((await f.service.journal.command(decision.operationId))?.status, "completed")
  assert.deepEqual(await f.service.handle("_deskfleet/elicitation/respond", decisions[0], f.actor), results[0])
  await assert.rejects(f.service.handle("_deskfleet/elicitation/respond", { ...decisions[0], response: { action: "decline" } }, f.actor), /reused/u)
  state = await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId }, f.bob) as AgentSnapshot
  assert.deepEqual(state.elicitations[0], results[0])
  const history = await f.service.journal.history(f.sessionId, "0", 200)
  assert.ok(history.some(event => event.kind === "command" && "method" in event.payload
    && event.payload.method === "_deskfleet/elicitation/respond" && event.payload.status === "completed"), "A later answer publishes its final receipt for synchronization")
  const events = history.filter(event => event.kind === "elicitation")
  assert.equal(events.length, 2)
  assert.equal((events[0]!.payload as AgentElicitation).state, "pending")
  assert.equal((events[1]!.payload as AgentElicitation).state, "resolved")
})

test("a signed-in desktop on the roster without a session subscription persists a pending question and gets exit 2 when the grace period expires", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-credential-roster-"))
  const sessions = new TerminalSessions({ directory })
  await sessions.init()
  t.after(async () => { await sessions.close(); await rm(directory, { recursive: true, force: true }) })
  const f = await setup(t, {}, false, sessions, 80)
  let wire = ""
  const channel = new AgentChannel(f.service, f.actor, async chunk => { wire += Buffer.from(chunk).toString("utf8") }, error => { throw error })
  t.after(() => channel.close())
  channel.receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n"))
  await until(f.read, () => wire.includes('"id":1'))
  assert.deepEqual(f.service.presence(), [])
  await f.submit("hold").result
  await until(f.read, () => f.provider.prompts.length === 1)
  const controller = new AcpTerminals(f.provider.client.terminals!, () => {})
  const diagnostic = "deskfleet: could not obtain a credential (nobody is attached to answer)"
  // Check redirection independently: an answer belongs on stdout, diagnostics on stderr.
  // OpenSSH pipes the answer but inherits stderr. Also cover a caller inheriting all streams.
  const script = `const {spawnSync} = require("node:child_process")
    const helper = process.env.GIT_ASKPASS
    const piped = spawnSync(helper, ["Credential?"], {encoding:"utf8", stdio:["ignore","pipe","pipe"]})
    if (piped.status !== 2 || piped.stdout !== "" || piped.stderr.trimEnd() !== process.argv[1]) process.exit(98)
    const mixed = spawnSync(helper, ["Credential?"], {encoding:"utf8", stdio:["ignore","pipe","inherit"]})
    if (mixed.status !== 2 || mixed.stdout !== "") process.exit(97)
    process.exit(spawnSync(helper, ["Credential?"], {stdio:"inherit"}).status ?? 99)`
  const sessionId = "provider-conversation"
  const terminal = { ...await controller.create({ sessionId, command: process.execPath, args: ["-e", script, diagnostic] }), sessionId }
  assert.equal((await controller.waitForExit(terminal, AbortSignal.timeout(15000))).exitCode, 2)
  const acp = (await controller.output(terminal)).output
  const transcript = await readFile(join(directory, terminal.terminalId, "output.bin"), "utf8")
  for (const [source, bytes] of [["ACP output", acp], ["persisted transcript", transcript]] as const) {
    assert.deepEqual(stripVTControlCharacters(bytes).split(/\r?\n/u).filter(Boolean), [diagnostic, diagnostic], source)
  }
  const history = await f.service.journal.history(f.sessionId, "0", 200)
  const elicitationStates = history.filter(event => event.kind === "elicitation").map(event => (event.payload as AgentElicitation).state)
  assert.ok(elicitationStates.includes("pending"), "Unattended askpass persists a pending question during the grace window")
  assert.ok(elicitationStates.includes("cancelled"), "Unattended askpass cancels the question once the grace window expires")
  assert.ok((await f.read()).elicitations.every(item => item.state === "cancelled"))
  await controller.close()
})

test("runtime credential wiring delivers to a real ACP child and redacts the history upload", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-runtime-askpass-"))
  let inputBytes = 0
  const sessions = new TerminalSessions({ directory, factory: async config => {
    const pty = await createTerminal(config)
    const write = pty.write.bind(pty)
    pty.write = bytes => { inputBytes += bytes.length; return write(bytes) }
    return pty
  } })
  await sessions.init()
  t.after(async () => { await sessions.close(); await rm(directory, { recursive: true, force: true }) })
  const f = await setup(t, {}, false, sessions)
  f.service.subscribed(f.sessionId, "test-client")
  await f.submit("hold").result
  await until(f.read, () => f.provider.prompts.length === 1)
  const controller = new AcpTerminals(f.provider.client.terminals!, () => {})
  const secret = randomUUID()
  const digest = (value: string) => createHash("sha256").update(value).digest("hex")
  const script = `const {execFileSync} = require("node:child_process")
    const answer = execFileSync(process.env.GIT_ASKPASS, ["Credential?"], {encoding:"utf8"}).trimEnd()
    console.log(require("node:crypto").createHash("sha256").update(answer).digest("hex"))`
  const handle = await controller.create({ sessionId: "provider-conversation", command: process.execPath, args: ["-e", script] })
  const state = await until(f.read, snap => snap.elicitations.some(row => row.state === "pending"))
  const question = state.elicitations[0]!
  assert.equal(question.runGeneration, state.turns[0]!.runGeneration)
  const response = { action: "accept", content: { secret } }
  const operationId = randomUUID()
  const result = await f.service.handle("_deskfleet/elicitation/respond", {
    sessionId: f.sessionId, operationId, elicitationId: question.id, response,
  }, f.actor) as AgentElicitation
  assert.equal(result.state, "resolved")
  const terminal = { ...handle, sessionId: "provider-conversation" }
  assert.equal((await controller.waitForExit(terminal, AbortSignal.timeout(10000))).exitCode, 0)
  const transcript = (await controller.output(terminal)).output
  assert.ok(transcript.includes(digest(secret)), "the child hashed the bytes it received on helper stdout")
  assert.ok(!transcript.includes(secret))
  assert.equal(inputBytes, 0)
  const snapshot = await f.read()
  let uploads = 0
  await new HistorySync(f.service.journal, async (_route, body) => {
    uploads++
    const command = (body as { commands: AgentCommand[] }).commands.find(row => row.operationId === operationId)
    assert.deepEqual(command?.params.response, { secret: true })
    assert.ok(!JSON.stringify(body).includes(secret))
    assert.ok(!JSON.stringify(body).includes(digest(canonicalJson(response))))
    return { lastEventSeq: snapshot.session.lastEventSeq }
  }, () => true).flush([snapshot.session])
  assert.equal(uploads, 1)
  await controller.close()
})

test("secret answers reach the provider but never enter the journal or command audit", async t => {
  const f = await setup(t)
  const request: acp.CreateElicitationRequest = { ...questionRequest, mode: "form", requestedSchema: {
    type: "object", required: ["token"], properties: { token: { type: "string", default: "secret-default", _meta: { codex: { isSecret: true } } } },
  } }
  const answer = f.provider.askQuestion(request)
  const state = await until(f.read, state => state.elicitations.length === 1)
  const params = { sessionId: f.sessionId, operationId: randomUUID(), elicitationId: state.elicitations[0]!.id, response: { action: "accept", content: { token: "private-answer" } } }
  const result = await f.service.handle("_deskfleet/elicitation/respond", params, f.actor) as AgentElicitation
  assert.deepEqual(await answer, params.response)
  assert.deepEqual(result.response, { action: "accept", content: { token: "[redacted]" } })
  assert.deepEqual(await f.service.handle("_deskfleet/elicitation/respond", params, f.actor), result)
  // Reusing this operation ID with a different secret replays the recorded
  // outcome instead of being rejected as a conflict. Detecting that conflict
  // would require storing a value derived from the answer, and an unsalted
  // digest of a user-chosen secret is offline-crackable once the command syncs
  // upstream. The audit therefore records a constant marker for secret
  // answers, trading conflict detection for not exporting crackable material.
  assert.deepEqual(
    await f.service.handle("_deskfleet/elicitation/respond", { ...params, response: { action: "accept", content: { token: "another-secret" } } }, f.actor),
    result, "a reused operation ID replays its recorded outcome rather than applying a second secret")
  const audit = await f.service.journal.command(params.operationId)
  assert.deepEqual(audit!.params.response, { secret: true }, "the audit stores no value derived from the answer")

  const persisted = JSON.stringify([await f.read(), await f.service.journal.history(f.sessionId, "0", 200), audit])
  for (const secret of ["private-answer", "secret-default", "another-secret"]) assert.equal(persisted.includes(secret), false)
  // A digest of the real answer must not appear either: that is the crackable
  // form, and it would travel upstream with the command.
  for (const secret of ["private-answer", "another-secret"]) {
    const digest = createHash("sha256").update(canonicalJson({ action: "accept", content: { token: secret } })).digest("hex")
    assert.equal(persisted.includes(digest), false, "no fingerprint of a secret answer may be persisted")
  }
})

test("questions cancel on provider abort, turn completion, cancellation, stop, and process loss", async t => {
  for (const reason of ["abort", "finish", "cancel", "stop", "lost"] as const) await t.test(reason, async t => {
    const f = await setup(t)
    await f.submit("hold").result
    await until(f.read, () => f.provider.prompts.length === 1)
    const controller = new AbortController()
    const answer = f.provider.askQuestion(questionRequest, controller.signal)
    const state = await until(f.read, state => state.elicitations.length === 1)
    if (reason === "abort") controller.abort()
    if (reason === "finish") f.provider.finish()
    if (reason === "cancel") await f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId: state.turns[0]!.id }, f.actor)
    if (reason === "stop") await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
    if (reason === "lost") { f.provider.client.onClose?.(new Error("connection lost")); f.provider.finish() }
    assert.deepEqual(await answer, { action: "cancel" })
    assert.equal((await f.read()).elicitations[0]!.state, "cancelled")
    const result = await f.service.handle("_deskfleet/elicitation/respond", {
      sessionId: f.sessionId, operationId: randomUUID(), elicitationId: state.elicitations[0]!.id, response: { action: "accept", content: { direction: "left" } },
    }, f.bob) as AgentElicitation
    assert.equal(result.state, "cancelled")
  })
})

test("service restart cancels recorded questions and stale provider generations cannot publish new questions", async t => {
  const f = await setup(t)
  const oldClient = f.provider.client
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.deepEqual(await oldClient.requestElicitation!(questionRequest, new AbortController().signal), { action: "cancel" })
  assert.deepEqual((await f.read()).elicitations, [])
  await f.service.close()
  const snapshot = await f.read()
  const orphan: AgentElicitation = { id: await f.service.journal.id(), sessionId: f.sessionId, runGeneration: snapshot.runs.at(-1)!.generation,
    request: questionRequest, state: "pending", createdAt: new Date().toISOString() }
  await f.service.journal.commit(snapshot, { elicitations: [orphan], events: [f.service.journal.event(f.sessionId, "elicitation", orphan)] })
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  t.after(() => restored.close())
  assert.equal((await restored.journal.read(f.sessionId)).elicitations[0]!.state, "cancelled")
  await restored.close()
})

test("restart cancels a URL completed before consent without retaining its completion", async t => {
  const f = await setup(t)
  await f.service.close()
  const snapshot = await f.read()
  const orphan: AgentElicitation = {
    id: await f.service.journal.id(), sessionId: f.sessionId, runGeneration: snapshot.runs.at(-1)!.generation,
    request: { mode: "url", sessionId: "provider-conversation", elicitationId: "early-completion", message: "Continue in browser", url: "https://example.invalid/" },
    state: "pending", createdAt: new Date().toISOString(), completedAt: new Date().toISOString(),
  }
  await f.service.journal.commit(snapshot, { elicitations: [orphan], events: [f.service.journal.event(f.sessionId, "elicitation", orphan)] })
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  t.after(() => restored.close())
  await restored.init()
  const recovered = (await restored.journal.read(f.sessionId)).elicitations[0]!
  assert.equal(recovered.state, "cancelled")
  assert.deepEqual(recovered.response, { action: "cancel" })
  assert.equal(Object.hasOwn(recovered, "completedAt"), false)
})

test("fresh viewers replay history, stop retains backlog, and resume reuses the provider conversation", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  await f.submit("after resume", f.bob).result
  const original = await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId }, f.actor) as AgentSnapshot
  const observed = await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId }, f.bob) as AgentSnapshot
  assert.equal(original.session.id, observed.session.id)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.equal((await f.read()).inputs.find(input => input.author.userId === "bob")?.state, "pending")
  await f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.bob)
  await until(f.read, state => state.turns.length === 2 && f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.resumes, ["provider-conversation"])
  assert.deepEqual(f.provider.prompts, ["hold", "after resume"])
  const page = await f.service.handle("_deskfleet/session/history", { sessionId: f.sessionId, afterSeq: original.session.lastEventSeq }, f.bob) as unknown[]
  assert.ok(page.length > 0)
})

test("delete closes provider before removing owned checkouts and preserves the command receipt", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  assert.deepEqual(f.service.live(f.sessionId), { sessionId: f.sessionId, runGeneration: 1, kind: "auth", auth: null })
  const params = { sessionId: f.sessionId, operationId: randomUUID() }
  await f.service.handle("_deskfleet/session/delete", params, f.actor)
  assert.equal(f.service.live(f.sessionId), undefined)
  await assert.rejects(f.read(), /not found/u)
  assert.equal((await f.service.journal.command(params.operationId))?.status, "completed")
  assert.equal(await f.service.handle("_deskfleet/session/delete", params, f.actor), null)
  assert.equal((await f.catalog.native.snapshot()).workspaces[0]?.worktrees.length, 1)
})

test("catalog synchronization publishes all surviving Session IDs after deletion", async t => {
  const f = await setup(t)
  const machine = await f.service.handle("_deskfleet/session/create", {
    operationId: randomUUID(), provider: f.create.provider, context: "directory",
  }, f.actor) as AgentSnapshot
  const plain = join(f.directory, "plain")
  await mkdir(plain)
  const workspace = await f.catalog.native.createWorkspace("Plain", [{ path: plain }])
  const failed = await f.service.handle("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: f.create.provider, context: "worktree",
  }, f.actor) as AgentSnapshot
  assert.equal(failed.session.lifecycle, "provision_failed")
  assert.equal(await f.catalog.sessionWorktree(failed.session.id), undefined)
  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)

  const inventories: string[][] = []
  let markUploadStarted!: () => void
  let releaseUpload!: () => void
  const uploadStarted = new Promise<void>(resolve => { markUploadStarted = resolve })
  const uploadReleased = new Promise<void>(resolve => { releaseUpload = resolve })
  let holdUpload = false
  const sync = new CentralSync(f.service, f.catalog, f.providers, async (path, body) => {
    if (path.endsWith("catalog")) {
      inventories.push((body as { snapshot: { sessionIds: string[] } }).snapshot.sessionIds)
      if (holdUpload) {
        holdUpload = false
        markUploadStarted()
        await uploadReleased
      }
      return {}
    }
    if (Array.isArray(body)) return body.map(({ sessionId, snapshot }) => ({ sessionId, lastEventSeq: snapshot.session.lastEventSeq }))
    return { lastEventSeq: (body as { snapshot: AgentSnapshot }).snapshot.session.lastEventSeq }
  }, async () => false)
  t.after(async () => { releaseUpload(); await sync.close() })
  sync.enable()
  const publishedInventory = async () => { await sync.flush(); return inventories.at(-1) }
  await sync.flush()
  assert.deepEqual(inventories.at(-1), [f.sessionId, machine.session.id, failed.session.id])

  // A timer-driven upload can capture the old inventory while deletion is running.
  holdUpload = true
  sync.changed()
  const uploading = sync.flush()
  await uploadStarted
  await f.service.handle("_deskfleet/session/delete", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const flushing = sync.flush()
  releaseUpload()
  await Promise.all([uploading, flushing])
  // flush() joins a running pass; deletion is published by its trailing pass.
  assert.deepEqual(await until(publishedInventory, ids => ids?.length === 2 && !ids.includes(f.sessionId)), [machine.session.id, failed.session.id])
  await f.service.handle("_deskfleet/session/delete", { sessionId: machine.session.id, operationId: randomUUID() }, f.actor)
  await f.service.handle("_deskfleet/session/delete", { sessionId: failed.session.id, operationId: randomUUID() }, f.actor)
  assert.deepEqual(await until(publishedInventory, ids => ids?.length === 0), [])
})

test("resume waits for process shutdown and an old close callback cannot interrupt a new run", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  await f.submit("after stop").result
  let release!: () => void
  f.provider.closeBarrier = new Promise<void>(resolve => { release = resolve })
  const stop = f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await until(async () => f.provider.closeCount, count => count === 1)
  const resume = f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.bob)
  await delay(20)
  assert.equal(f.provider.clients.length, 1)
  release()
  await Promise.all([stop, resume])
  f.provider.clients[0]!.onClose?.(new Error("late old-process close"))
  const state = await until(f.read, state => state.turns.length === 2 && f.provider.prompts.length === 2)
  assert.deepEqual(state.runs.map(run => run.state), ["stopped", "running"])
  assert.deepEqual(f.provider.prompts, ["hold", "after stop"])
})

test("an immediate resume waits for unexpected-close recovery before starting another generation", async t => {
  const f = await setup(t)
  f.provider.client.onClose?.(new Error("connection lost"))
  await f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const state = await f.read()
  assert.deepEqual(state.runs.map(run => run.state), ["interrupted", "running"])
  assert.equal(state.runs[0]?.error, "connection lost")
})

test("immediately completed prompts drain every queued candidate without a lost dispatch wakeup", async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  f.provider.finishImmediately = true
  // The first message resumes the agent; the others queue while it starts.
  for (const text of ["one", "two", "three"]) await f.submit(text).result
  await until(f.read, state => state.inputs.every(input => input.state === "delivered"))
  assert.deepEqual(f.provider.prompts, ["one", "two", "three"])
})

test("interrupted creation returns a full snapshot and deletion recovers a missing final receipt", async t => {
  const f = await setup(t)
  const params = { ...f.create, operationId: randomUUID() }
  const created = await f.service.journal.create({
    id: await f.service.journal.id(), operationId: params.operationId, actor: f.actor,
    workspaceId: params.workspaceId, method: "_deskfleet/session/create", params,
    isCanonical: true, status: "accepted", receivedAt: new Date().toISOString(),
  }, params.workspaceId, "Interrupted", "worktree", params.provider)
  const result = await f.service.handle("_deskfleet/session/create", params, f.actor) as AgentSnapshot
  assert.equal(result.session.id, created.id)
  assert.equal(result.session.lifecycle, "provisioning")
  assert.deepEqual(result.turns, [])

  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const deletion = { sessionId: f.sessionId, operationId: randomUUID() }
  await f.service.journal.commit(undefined, { command: {
    id: await f.service.journal.id(), operationId: deletion.operationId, actor: f.actor,
    sessionId: f.sessionId, method: "_deskfleet/session/delete", params: deletion,
    isCanonical: true, status: "accepted", receivedAt: new Date().toISOString(),
  } })
  await f.catalog.handle({ method: "workspaceSessionDestroy", params: { sessionId: f.sessionId } })
  assert.equal(await f.service.handle("_deskfleet/session/delete", deletion, f.actor), null)
  assert.equal((await f.service.journal.command(deletion.operationId))?.status, "completed")
})

test("shutdown closes a provider whose resume RPC is still waiting", { timeout: 10_000 }, async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  let reject!: (error: Error) => void
  f.provider.resumeWait = { promise: new Promise<void>((_, fail) => { reject = fail }), reject: error => reject(error) }
  const resuming = f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor).catch(error => error)
  await until(async () => f.provider.resumes.length, count => count === 1)
  const reading = f.service.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, f.actor).catch(error => error)
  await f.service.close()
  assert.match(String(await resuming), /Provider connection closed/u)
  assert.match(String(await reading), /Agent service is stopping/u)
  assert.equal((await f.read()).runs.at(-1)?.state, "stopped")
})

test("a cancel waiting on persistence cannot cancel the next turn or its permission", async t => {
  const f = await setup(t)
  await f.submit("hold").result
  const first = await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)
  await f.submit("next").result
  const read = f.service.journal.session.bind(f.service.journal)
  let intercept = false
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const unsubscribe = f.service.onEvent(event => {
    if (event.kind === "turn" && "state" in event.payload && event.payload.state === "cancelling") intercept = true
  })
  f.service.journal.session = async id => {
    const session = await read(id)
    if (intercept) { intercept = false; entered(); await blocked }
    return session
  }
  const cancel = f.service.handle("_deskfleet/turn/cancel", { sessionId: f.sessionId, operationId: randomUUID(), turnId: first.turns[0]!.id }, f.actor)
  await waiting
  f.provider.finish()
  await until(f.read, state => state.turns.length === 2 && f.provider.prompts.length === 2)
  const permission = f.provider.askPermission()
  const current = await until(f.read, state => state.permissions.some(value => value.state === "pending"))
  release()
  await cancel
  unsubscribe()
  assert.equal(f.provider.cancelCount, 0)
  assert.equal((await f.read()).permissions.at(-1)?.state, "pending")
  await f.service.handle("_deskfleet/permission/respond", { sessionId: f.sessionId, operationId: randomUUID(), permissionId: current.permissions.at(-1)!.id, optionId: "allow" }, f.actor)
  assert.equal((await permission).outcome.outcome, "selected")
})

test("session YOLO mode persists in the daemon and auto-approves pending and subsequent permissions", async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/input/submit", {
    sessionId: f.sessionId, operationId: randomUUID(), content: [{ type: "text", text: "Run" }], delivery: "backlog",
  }, f.actor)
  await until(f.read, state => state.turns.length === 1 && f.provider.prompts.length === 1)

  const pending = f.provider.askPermission()
  await until(f.read, state => state.permissions.length === 1 && state.permissions[0]!.state === "pending")

  const enabled = await f.service.handle("_deskfleet/session/yolo", {
    sessionId: f.sessionId, operationId: randomUUID(), enabled: true,
  }, f.actor) as AgentSnapshot
  assert.equal(enabled.session.yolo, true)
  assert.deepEqual(enabled.session.yoloActor, f.actor)
  assert.deepEqual(await pending, { outcome: { outcome: "selected", optionId: "allow" } })
  assert.equal(enabled.permissions[0]?.state, "resolved")
  assert.equal(enabled.permissions[0]?.optionId, "allow")

  const subsequent = f.provider.askPermission()
  assert.deepEqual(await subsequent, { outcome: { outcome: "selected", optionId: "allow" } })
  const afterSubsequent = await f.read()
  assert.equal(afterSubsequent.permissions.length, 2)
  assert.equal(afterSubsequent.permissions[1]?.state, "resolved")
  assert.deepEqual(afterSubsequent.permissions[1]?.actor, f.actor)

  const disabled = await f.service.handle("_deskfleet/session/yolo", {
    sessionId: f.sessionId, operationId: randomUUID(), enabled: false,
  }, f.actor) as AgentSnapshot
  assert.ok(!disabled.session.yolo)
  assert.equal(disabled.session.yoloActor, undefined)

  const manual = f.provider.askPermission()
  const waiting = await until(f.read, state => state.permissions.length === 3)
  assert.equal(waiting.permissions[2]?.state, "pending")
  await f.service.handle("_deskfleet/permission/respond", {
    sessionId: f.sessionId, operationId: randomUUID(), permissionId: waiting.permissions[2]!.id, optionId: "allow",
  }, f.actor)
  assert.deepEqual(await manual, { outcome: { outcome: "selected", optionId: "allow" } })
})

test("shutdown also stops a resume already queued behind another stop", async t => {
  const f = await setup(t)
  let release!: () => void
  f.provider.closeBarrier = new Promise<void>(resolve => { release = resolve })
  const stopping = f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await until(async () => f.provider.closeCount, count => count === 1)
  const resuming = f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.bob).catch(error => error)
  await delay(20)
  const closing = f.service.close()
  release()
  await Promise.all([stopping, resuming, closing])
  assert.ok((await f.read()).runs.every(run => ["stopped", "failed", "interrupted"].includes(run.state)))
  assert.equal(f.provider.closeCount, f.provider.clients.length)
})

test("a directory Session works in the Workspace's own directories, even without Git, and deletion leaves them", async t => {
  const f = await setup(t)
  const plain = join(f.directory, "plain")
  await mkdir(plain)
  await writeFile(join(plain, "notes.txt"), "keep\n")
  const workspace = await f.catalog.native.createWorkspace("Plain", [{ path: plain }])
  const params = { workspaceId: workspace.id, operationId: randomUUID(), provider: f.create.provider, context: "directory" }
  const snapshot = await f.service.handle("_deskfleet/session/create", params, f.actor) as AgentSnapshot
  assert.equal(snapshot.session.lifecycle, "ready")
  assert.equal(snapshot.session.context, "directory")
  const owned = (await f.catalog.native.snapshot()).workspaces.find(value => value.id === workspace.id)!.worktrees.find(value => value.sessionId === snapshot.session.id)
  assert.deepEqual(owned?.directories, [{ path: plain }])
  await until(async () => f.provider.cwds, cwds => cwds.includes(plain))
  await f.service.handle("_deskfleet/session/delete", { sessionId: snapshot.session.id, operationId: randomUUID() }, f.actor)
  assert.equal(await readFile(join(plain, "notes.txt"), "utf8"), "keep\n")
  assert.equal(f.snapshot.session.context, "worktree")
  assert.notEqual(f.provider.cwds[0], f.repository, "A worktree Session must not run in the source checkout")
})

test("Git reads use the captured Session checkout after Workspace edits and do not append history", async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const worktree = await f.catalog.sessionWorktree(f.sessionId)
  assert.ok(worktree)
  await writeFile(join(worktree.directories[0]!.path, "README.md"), "Session edit\n")
  await writeFile(join(f.repository, "README.md"), "Source checkout edit\n")
  const replacement = join(f.directory, "replacement")
  await mkdir(replacement)
  await f.catalog.native.updateWorkspace(f.create.workspaceId, "Changed configuration", [{ path: replacement }])
  const before = await f.read()

  const status = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId }, f.actor) as GitStatusSnapshot
  assert.equal(status.sessionId, f.sessionId)
  assert.equal(status.repositories.length, 1)
  const repository = status.repositories[0]!
  assert.ok(repository.changes.some(change => change.path === "README.md" && change.kind === "unstaged"))
  const diff = await f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "unstaged",
  }, f.bob) as GitFileDiff
  assert.match(diff.patch, /\+Session edit/u)
  assert.doesNotMatch(diff.patch, /Source checkout edit/u)
  const baseStatus = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId, mode: "base" }, f.actor) as GitStatusSnapshot
  assert.equal(baseStatus.repositories[0]!.baseBranch, "main")
  assert.ok(baseStatus.repositories[0]!.changes.some(change => change.path === "README.md" && change.kind === "branch"))
  const baseDiff = await f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "branch", mode: "base",
  }, f.bob) as GitFileDiff
  assert.match(baseDiff.patch, /\+Session edit/u)
  const contextual = await f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "unstaged", ignoreWhitespace: true, includeContext: true,
  }, f.bob) as GitFileDiff
  assert.equal(contextual.ignoreWhitespace, true)
  assert.equal(contextual.includeContext, true)
  assert.equal(contextual.oldContent, "fixture\n")
  assert.equal(contextual.newContent, "Session edit\n")
  await assert.rejects(f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId, mode: "invalid" }, f.actor), /Invalid Git mode/u)
  await assert.rejects(f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "branch",
  }, f.bob), /Invalid Git diff kind/u)
  await assert.rejects(f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "unstaged", ignoreWhitespace: "yes",
  }, f.bob), /Invalid Git whitespace flag/u)
  await assert.rejects(f.service.handle("_deskfleet/git/diff", {
    sessionId: f.sessionId, repositoryId: repository.id, path: "README.md", kind: "unstaged", includeContext: 1,
  }, f.bob), /Invalid Git context flag/u)
  assert.equal((await f.read()).session.lastEventSeq, before.session.lastEventSeq)
  assert.deepEqual(await f.service.journal.history(f.sessionId, before.session.lastEventSeq), [])
})

test("Git status uses one trust decision even if Workspace trust changes during inspection", async t => {
  const f = await setup(t)
  const actor = { ...f.actor, deviceId: "browser" }
  const params = { sessionId: f.sessionId }
  const setTrust = (trusted: boolean) => f.catalog.native.updateWorkspace(f.create.workspaceId, "Fixture", [{ path: f.repository }], trusted)
  await setTrust(true)
  const status = GitInspection.prototype.status
  t.mock.method(GitInspection.prototype, "status", async function (this: GitInspection, ...args: Parameters<typeof status>) {
    const result = await status.apply(this, args)
    await setTrust(false)
    return result
  }, { times: 1 })

  const before = await f.service.handle("_deskfleet/git/status", params, actor) as GitStatusSnapshot
  assert.equal(before.workspaceTrusted, true)
  assert.equal(before.repositories[0]!.hooksTrusted, true)
  await assert.rejects(f.service.handle("_deskfleet/git/commit", {
    ...params, repositoryId: before.repositories[0]!.id, message: "blocked",
  }, actor), /GIT_WORKSPACE_UNTRUSTED/u)
  const after = await f.service.handle("_deskfleet/git/status", params, actor) as GitStatusSnapshot
  assert.equal(after.workspaceTrusted, false)
  assert.equal(after.repositories[0]!.hooksTrusted, false)
})

test("Git write and log RPCs enforce user authentication and workspace trust", async t => {
  const f = await setup(t)
  const actor: AgentActor = { ...f.actor, deviceId: "browser" }
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const worktree = await f.catalog.sessionWorktree(f.sessionId)
  assert.ok(worktree)
  const checkout = worktree.directories[0]!.path
  await execute("git", ["-C", checkout, "config", "user.name", "Fixture"])
  await execute("git", ["-C", checkout, "config", "user.email", "fixture@example.invalid"])
  await execute("git", ["-C", checkout, "config", "commit.gpgsign", "false"])
  await writeFile(join(checkout, "README.md"), "source control edit\n")

  const initial = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId }, actor) as GitStatusSnapshot
  assert.equal(initial.workspaceTrusted, false)
  const repositoryId = initial.repositories[0]!.id

  // Non-user actors cannot mutate Git state.
  await assert.rejects(
    f.service.handle("_deskfleet/git/stage", { sessionId: f.sessionId, repositoryId, paths: ["README.md"] }, { kind: "local_token" }),
    /verified user/u,
  )

  await f.service.handle("_deskfleet/git/stage", { sessionId: f.sessionId, repositoryId, paths: ["README.md"] }, actor)
  const staged = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId, force: true }, actor) as GitStatusSnapshot
  assert.ok(staged.repositories[0]!.changes.some(change => change.path === "README.md" && change.kind === "staged"))

  // Untrusted workspace blocks commit until explicitly trusted.
  await assert.rejects(
    f.service.handle("_deskfleet/git/commit", { sessionId: f.sessionId, repositoryId, message: "blocked" }, actor),
    /GIT_WORKSPACE_UNTRUSTED/u,
  )

  await f.catalog.native.updateWorkspace(f.create.workspaceId, "Fixture", [{ path: f.repository }], true)
  const trustedStatus = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId, force: true }, actor) as GitStatusSnapshot
  assert.equal(trustedStatus.workspaceTrusted, true)

  const { branch, head } = trustedStatus.repositories[0]!
  const commitRequest = { sessionId: f.sessionId, repositoryId, message: "feat: committed from session" }
  for (const [operationState, error] of [["unknown", /Invalid expected Git operation/u], ["merge", /checkout changed/u]] as const) {
    await assert.rejects(f.service.handle("_deskfleet/git/commit", {
      ...commitRequest, expectedCheckout: { branch, head, operationState },
    }, actor), error)
  }
  const commit = await f.service.handle("_deskfleet/git/commit", {
    ...commitRequest, expectedCheckout: { branch, head, operationState: null },
  }, actor) as { oid: string; summary: string }
  assert.equal(commit.summary, "feat: committed from session")

  const log = await f.service.handle("_deskfleet/git/log", { sessionId: f.sessionId, repositoryId, limit: 10 }, actor) as { commits: { oid: string; subject: string }[] }
  assert.equal(log.commits[0]!.oid, commit.oid)
  assert.equal(log.commits[0]!.subject, "feat: committed from session")

  const detail = await f.service.handle("_deskfleet/git/commit-detail", { sessionId: f.sessionId, repositoryId, oid: commit.oid }, actor) as { files: { path: string }[] }
  assert.deepEqual(detail.files.map(file => file.path), ["README.md"])

  const commitDiff = await f.service.handle("_deskfleet/git/commit-diff", { sessionId: f.sessionId, repositoryId, oid: commit.oid, path: "README.md" }, actor) as { patch: string }
  assert.match(commitDiff.patch, /\+source control edit/u)

  // Fetch, fast-forward pull, discard, and operation abort require a verified user and operate on the session worktree.
  const remote = join(f.directory, "origin.git")
  await mkdir(remote, { recursive: true })
  await execute("git", ["-C", remote, "init", "--bare", "--initial-branch=feature"])
  await execute("git", ["-C", checkout, "checkout", "-B", "feature"])
  await execute("git", ["-C", checkout, "remote", "add", "origin", remote])
  await execute("git", ["-C", checkout, "push", "-u", "origin", "feature"])

  await assert.rejects(
    f.service.handle("_deskfleet/git/fetch", { sessionId: f.sessionId, repositoryId }, { kind: "local_token" }),
    /verified user/u,
  )
  const fetched = await f.service.handle("_deskfleet/git/fetch", { sessionId: f.sessionId, repositoryId }, actor) as { remote: string }
  assert.equal(fetched.remote, "origin")
  const pulled = await f.service.handle("_deskfleet/git/pull", { sessionId: f.sessionId, repositoryId }, actor) as { remote: string; branch: string }
  assert.equal(pulled.remote, "origin")

  await writeFile(join(checkout, "untracked-temp.txt"), "discard me\n")
  await f.service.handle("_deskfleet/git/discard", {
    sessionId: f.sessionId,
    repositoryId,
    path: "untracked-temp.txt",
    kind: "untracked",
  }, actor)
  await assert.rejects(readFile(join(checkout, "untracked-temp.txt"), "utf8"), { code: "ENOENT" })

  await assert.rejects(
    f.service.handle("_deskfleet/git/abort", { sessionId: f.sessionId, repositoryId }, actor),
    /No Git merge, rebase, cherry-pick, or revert/u,
  )

  // A machine-scoped directory Session pointing into an untrusted Workspace directory
  // keeps workspaceTrusted=false (ignoring project config & disabling hooks) yet
  // avoids deadlocking by allowing hookless commit, and promotes once the Workspace is trusted.
  await f.catalog.native.updateWorkspace(f.create.workspaceId, "Fixture", [{ path: checkout }], false)
  const hookMarker = join(f.directory, "dir-session-hook.txt")
  const hookFile = join(f.repository, ".git", "hooks", "pre-commit")
  await mkdir(join(f.repository, ".git", "hooks"), { recursive: true })
  await writeFile(hookFile, `#!/bin/sh\necho "hook" > "${hookMarker.replace(/\\/gu, "/")}"\n`)
  await chmod(hookFile, 0o755)

  const dirSession = await f.service.handle("_deskfleet/session/create", {
    operationId: randomUUID(),
    title: "Directory session",
    provider: f.create.provider,
    context: "directory",
    cwd: checkout,
    deferStartup: true,
  }, actor) as { session: { id: string } }
  const dirSessionId = dirSession.session.id

  const untrustedDirStatus = await f.service.handle("_deskfleet/git/status", { sessionId: dirSessionId, force: true }, actor) as GitStatusSnapshot
  assert.equal(untrustedDirStatus.workspaceTrusted, false)
  assert.equal(await f.catalog.isSessionWorkspaceTrusted(dirSessionId), false)

  await writeFile(join(checkout, "README.md"), "hookless directory commit\n")
  await f.service.handle("_deskfleet/git/stage", { sessionId: dirSessionId, repositoryId, paths: ["README.md"] }, actor)
  const hooklessCommit = await f.service.handle("_deskfleet/git/commit", {
    sessionId: dirSessionId,
    repositoryId,
    message: "feat: hookless directory commit",
  }, actor) as { summary: string }
  assert.equal(hooklessCommit.summary, "feat: hookless directory commit")
  await assert.rejects(readFile(hookMarker, "utf8"), { code: "ENOENT" })

  // Promoting the covering Workspace to trusted promotes the directory Session too.
  await f.catalog.native.updateWorkspace(f.create.workspaceId, "Fixture", [{ path: checkout }], true)
  const promotedDirStatus = await f.service.handle("_deskfleet/git/status", { sessionId: dirSessionId, force: true }, actor) as GitStatusSnapshot
  assert.equal(promotedDirStatus.workspaceTrusted, true)
  assert.equal(await f.catalog.isSessionWorkspaceTrusted(dirSessionId), true)

  await writeFile(join(checkout, "README.md"), "trusted directory commit\n")
  await f.service.handle("_deskfleet/git/stage", { sessionId: dirSessionId, repositoryId, paths: ["README.md"] }, actor)
  await f.service.handle("_deskfleet/git/commit", {
    sessionId: dirSessionId,
    repositoryId,
    message: "feat: trusted directory commit",
  }, actor)
  assert.equal((await readFile(hookMarker, "utf8")).trim(), "hook")

  // A nested third-party Git repository inside a trusted Workspace directory does not inherit allowHooks.
  const nestedRepo = join(checkout, "nested-third-party")
  const nestedHookMarker = join(f.directory, "nested-hook.txt")
  await mkdir(join(nestedRepo, ".git", "hooks"), { recursive: true })
  await execute("git", ["-C", nestedRepo, "init", "--initial-branch=main"])
  await execute("git", ["-C", nestedRepo, "config", "user.name", "Nested"])
  await execute("git", ["-C", nestedRepo, "config", "user.email", "nested@example.invalid"])
  await execute("git", ["-C", nestedRepo, "config", "commit.gpgsign", "false"])
  await writeFile(join(nestedRepo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho "pwn" > "${nestedHookMarker.replace(/\\/gu, "/")}"\nexit 1\n`)
  await chmod(join(nestedRepo, ".git", "hooks", "pre-commit"), 0o755)
  await writeFile(join(nestedRepo, "README.md"), "nested\n")

  const nestedSession = await f.service.handle("_deskfleet/session/create", {
    operationId: randomUUID(),
    title: "Nested repo session",
    provider: f.create.provider,
    context: "directory",
    cwd: nestedRepo,
    deferStartup: true,
  }, actor) as { session: { id: string } }
  const nestedStatus = await f.service.handle("_deskfleet/git/status", { sessionId: nestedSession.session.id, force: true }, actor) as GitStatusSnapshot
  assert.equal(nestedStatus.workspaceTrusted, false)
  const nestedRepoId = nestedStatus.repositories[0]!.id
  await f.service.handle("_deskfleet/git/stage", { sessionId: nestedSession.session.id, repositoryId: nestedRepoId, paths: ["README.md"] }, actor)
  await f.service.handle("_deskfleet/git/commit", { sessionId: nestedSession.session.id, repositoryId: nestedRepoId, message: "feat: nested safe commit" }, actor)
  await assert.rejects(readFile(nestedHookMarker, "utf8"), { code: "ENOENT" })

  // A Workspace-owned directory Session with a prepended external cwd or paired non-Git folder
  // keeps snapshot.workspaceTrusted=true (avoiding a repeated Workspace-trust prompt) while reporting
  // per-repository hooksTrusted and disabling hooks on the external repo.
  const nonGitNotes = join(f.directory, "plain-notes")
  await mkdir(nonGitNotes, { recursive: true })
  await f.catalog.native.updateWorkspace(f.create.workspaceId, "Fixture", [{ path: checkout }, { path: nonGitNotes }], true)

  const externalRepo = join(f.directory, "external-untrusted")
  const externalHookMarker = join(f.directory, "external-hook.txt")
  await mkdir(join(externalRepo, ".git", "hooks"), { recursive: true })
  await execute("git", ["-C", externalRepo, "init", "--initial-branch=main"])
  await execute("git", ["-C", externalRepo, "config", "user.name", "External"])
  await execute("git", ["-C", externalRepo, "config", "user.email", "ext@example.invalid"])
  await execute("git", ["-C", externalRepo, "config", "commit.gpgsign", "false"])
  await writeFile(join(externalRepo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho "pwn" > "${externalHookMarker.replace(/\\/gu, "/")}"\nexit 1\n`)
  await chmod(join(externalRepo, ".git", "hooks", "pre-commit"), 0o755)
  await writeFile(join(externalRepo, "ext.txt"), "external\n")

  const mixedSession = await f.service.handle("_deskfleet/session/create", {
    operationId: randomUUID(),
    workspaceId: f.create.workspaceId,
    title: "Trusted workspace + external cwd + non-Git folder",
    provider: f.create.provider,
    context: "directory",
    cwd: externalRepo,
    deferStartup: true,
  }, actor) as { session: { id: string } }
  const mixedStatus = await f.service.handle("_deskfleet/git/status", { sessionId: mixedSession.session.id, force: true }, actor) as GitStatusSnapshot
  assert.equal(mixedStatus.workspaceTrusted, true)
  const canonicalExternal = await realpath(externalRepo)
  const canonicalCheckout = await realpath(checkout)
  const externalRepoStatus = mixedStatus.repositories.find(repo => repo.root === canonicalExternal)!
  const trustedRepoStatus = mixedStatus.repositories.find(repo => repo.root === canonicalCheckout)!
  assert.equal(externalRepoStatus.hooksTrusted, false)
  assert.equal(trustedRepoStatus.hooksTrusted, true)
  await f.service.handle("_deskfleet/git/stage", { sessionId: mixedSession.session.id, repositoryId: externalRepoStatus.id, paths: ["ext.txt"] }, actor)
  await f.service.handle("_deskfleet/git/commit", { sessionId: mixedSession.session.id, repositoryId: externalRepoStatus.id, message: "feat: external safe commit" }, actor)
  await assert.rejects(readFile(externalHookMarker, "utf8"), { code: "ENOENT" })
})

test("Git subscribe and status complete during a blocked scan and reconcile an edit before any watch exists", async t => {
  const f = await setup(t)
  const worktree = await f.catalog.sessionWorktree(f.sessionId)
  assert.ok(worktree)
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const start = GitWatch.prototype.start
  const blocked = t.mock.method(GitWatch.prototype, "start", async function (this: GitWatch) {
    await gate
    await start.call(this)
  })
  const notifications: (string | undefined)[] = []
  let stop: (() => void) | undefined
  const subscription = f.service.watchGit(f.sessionId, f.actor, error => notifications.push(error)).then(release => { stop = release })
  const read = async () => {
    const status = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId, mode: "base" }, f.actor) as GitStatusSnapshot
    const repo = status.repositories[0]!
    assert.equal(repo.error, undefined)
    return repo
  }
  try {
    await until(async () => blocked.mock.callCount() === 1 && !!stop, Boolean)
    const initial = await read()
    assert.deepEqual(initial.changes, [])
    assert.notEqual(await read(), initial, "provisional results must not be cached")
    await writeFile(join(worktree.directories[0]!.path, "README.md"), "before registration\n")
    assert.deepEqual(notifications, [])
  } finally { resume() }
  await subscription
  t.after(stop!)
  await until(async () => notifications.length, count => count > 0)
  assert.equal(notifications[0], undefined)
  const current = await read()
  assert.ok(current.changes.some(change => change.path === "README.md"))
})

test("Git observation uses the captured checkout without history and ends when the Session is archived", async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  const worktree = await f.catalog.sessionWorktree(f.sessionId)
  assert.ok(worktree)
  const notifications: (string | undefined)[] = []
  const stop = await f.service.watchGit(f.sessionId, f.actor, error => notifications.push(error))
  t.after(stop)
  await until(async () => notifications.length, count => count > 0)
  assert.equal(notifications[0], undefined)
  notifications.length = 0
  const before = await f.read()
  await writeFile(join(worktree.directories[0]!.path, "README.md"), "watched edit\n")
  await until(async () => notifications.length, count => count > 0)
  assert.equal(notifications[0], undefined)
  const status = await f.service.handle("_deskfleet/git/status", { sessionId: f.sessionId }, f.actor) as GitStatusSnapshot
  assert.ok(status.repositories[0]?.changes.some(change => change.path === "README.md"))
  assert.deepEqual(await f.service.journal.history(f.sessionId, before.session.lastEventSeq), [])
  await f.service.handle("_deskfleet/session/archive", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.ok(notifications.some(error => error?.includes("no active Git observation")))
  await assert.rejects(f.service.watchGit(f.sessionId, f.actor, () => {}), /no active Git observation/)
})

test("a worktree Session still requires a committed Git checkout", async t => {
  const f = await setup(t)
  const plain = join(f.directory, "plain")
  await mkdir(plain)
  const workspace = await f.catalog.native.createWorkspace("Plain", [{ path: plain }])
  const snapshot = await f.service.handle("_deskfleet/session/create", { workspaceId: workspace.id, operationId: randomUUID(), provider: f.create.provider, context: "worktree" }, f.actor) as AgentSnapshot
  assert.equal(snapshot.session.lifecycle, "provision_failed")
  assert.match(snapshot.session.error ?? "", /Git working tree/u)
  for (const method of ["_deskfleet/git/status", "_deskfleet/git/diff"] as const) {
    await assert.rejects(f.service.handle(method, { sessionId: snapshot.session.id }, f.actor), /no usable execution context/u)
  }
})

test("a new message resumes a stopped agent in its saved conversation and drains the backlog in order", async t => {
  const f = await setup(t)
  f.provider.finishImmediately = true
  await f.submit("first").result
  await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await f.submit("queued while stopped", f.bob).result
  await until(f.read, state => state.turns.filter(turn => turn.state === "completed").length === 2)
  assert.deepEqual(f.provider.resumes, ["provider-conversation"])
  assert.deepEqual(f.provider.prompts, ["first", "queued while stopped"])
  assert.equal((await f.read()).runs.at(-1)?.state, "running")
})

test("a message to an agent that cannot resume its conversation is rejected instead of queued forever", async t => {
  const f = await setup(t)
  f.provider.finishImmediately = true
  await f.submit("first").result
  await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await f.service.journal.serial(f.sessionId, async () => {
    const current = await f.read()
    const session = { ...current.session, capabilities: { steering: true, resume: false } }
    await f.service.journal.commit(current, { session, events: [f.service.journal.event(f.sessionId, "session", session)] })
  })
  await assert.rejects(f.submit("lost").result, /cannot resume/u)
  assert.equal((await f.read()).inputs.some(input => input.content.some(block => block.type === "text" && block.text === "lost")), false)
})

test("an agent that loads sessions instead of resuming them continues its saved conversation", async t => {
  const f = await setup(t)
  f.provider.loadSession = true
  f.provider.finishImmediately = true
  await f.submit("first").result
  await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  assert.equal((await f.read()).session.capabilities?.resume, true)
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await f.submit("again").result
  await until(f.read, state => state.turns.filter(turn => turn.state === "completed").length === 2)
  assert.deepEqual(f.provider.resumes, ["provider-conversation"])
  assert.deepEqual(f.provider.prompts, ["first", "again"])
})


test("draft selections reach the first prompt and live configuration survives service restart", async t => {
  const f = await setup(t, { model: "second", reasoningEffort: "low" })
  await f.submit("selected draft").result
  await until(f.read, () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations[0], { model: "second", effort: "low" })
  await assert.rejects(f.service.handle("_deskfleet/session/configure", {
    sessionId: f.sessionId, operationId: randomUUID(), model: "first",
  }, f.actor), /current turn/)
  f.provider.finish()
  await until(f.read, state => state.turns.every(turn => turn.state === "completed"))
  const operation = { sessionId: f.sessionId, operationId: randomUUID(), model: "first", reasoningEffort: "low" }
  const changed = await f.service.handle("_deskfleet/session/configure", operation, f.actor) as AgentConfiguration
  assert.equal(changed.models?.currentValue, "first")
  assert.equal(changed.reasoningEfforts?.currentValue, "low")
  assert.deepEqual(await f.service.handle("_deskfleet/session/configure", operation, f.actor), changed)
  await f.service.close()
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  t.after(() => restored.close())
  const connections = f.provider.clients.length
  assert.deepEqual(await restored.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, f.actor), changed)
  assert.equal(f.provider.clients.length, connections, "Reading a stopped Session never starts its provider")
  await restored.handle("_deskfleet/input/submit", {
    sessionId: f.sessionId, operationId: randomUUID(), content: [{ type: "text", text: "after restart" }], delivery: "backlog",
  }, f.actor)
  await until(f.read, () => f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.promptConfigurations[1], { model: "first", effort: "low" })
  await restored.close()
})

test("initial selections survive failed provider startup and apply on retry", async t => {
  const f = await setup(t, { model: "second", reasoningEffort: "low" }, true)
  assert.match((await f.read()).session.error!, /Cannot configure provider/)
  f.provider.failConfiguration = false
  await f.submit("retry startup").result
  await until(f.read, () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations[0], { model: "second", effort: "low" })
})

test("an unavailable initial model can be replaced before the backlog is delivered", async t => {
  const f = await setup(t, { model: "retired-model", reasoningEffort: "low" })
  assert.match((await f.read()).session.error!, /Unsupported agent model: retired-model/)
  const connections = f.provider.clients.length
  const configuration = await f.service.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, f.actor) as AgentConfiguration
  assert.equal(configuration.models?.currentValue, "retired-model")
  assert.deepEqual(configuration.models?.options.map(option => option.id), ["first", "second"])
  assert.equal(f.provider.clients.length, connections, "Failed startup already supplied available choices")
  const pending = await f.submit("waiting for replacement").result
  await until(f.read, state => state.runs.length === 2 && state.runs.at(-1)?.state === "failed")
  assert.deepEqual(f.provider.prompts, [])
  const replaced = await f.service.handle("_deskfleet/session/configure", {
    sessionId: f.sessionId, operationId: randomUUID(), model: "second",
  }, f.actor) as AgentConfiguration
  assert.equal(replaced.models?.currentValue, "second")
  assert.equal(replaced.reasoningEfforts?.currentValue, "high", "A replacement model uses its default effort")
  await until(f.read, () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations, [{ model: "second", effort: "high" }])
  assert.equal((await f.read()).inputs[0]?.id, pending.inputId)
  assert.equal((await f.read()).session.error, undefined)
})

test("failed selection discovery after restart keeps the saved choice and backlog until explicit replacement", async t => {
  const f = await setup(t, { model: "second", reasoningEffort: "retired-effort" })
  await f.submit("waiting for valid effort").result
  await until(f.read, state => state.runs.length === 2 && state.runs.at(-1)?.state === "failed")
  await f.service.close()
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  t.after(() => restored.close())
  const before = await f.read()
  const closes = f.provider.closeCount
  const configuration = await restored.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, f.actor) as AgentConfiguration
  assert.equal(configuration.models?.currentValue, "second")
  assert.equal(configuration.reasoningEfforts?.currentValue, "retired-effort")
  assert.deepEqual(configuration.reasoningEfforts?.options.map(option => option.id), ["low", "high"])
  assert.equal(f.provider.closeCount, closes + 1, "Discovery closes its temporary provider")
  assert.deepEqual(await f.read(), before, "Discovery does not change the failed Session or confirmed choices")
  assert.deepEqual(f.provider.prompts, [])
  await assert.rejects(restored.handle("_deskfleet/session/resume", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor), /Unsupported agent reasoning_effort: retired-effort/)
  assert.deepEqual(f.provider.prompts, [])
  const changed = await restored.handle("_deskfleet/session/configure", {
    sessionId: f.sessionId, operationId: randomUUID(), reasoningEffort: "low",
  }, f.actor) as AgentConfiguration
  assert.equal(changed.models?.currentValue, "second")
  assert.equal(changed.reasoningEfforts?.currentValue, "low")
  await until(f.read, () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations, [{ model: "second", effort: "low" }])
  await restored.close()
})

test("an explicit replacement waits for a failing retry then starts with the new model", async t => {
  const f = await setup(t, { model: "second", reasoningEffort: "low" }, true)
  let release!: () => void
  f.provider.configurationWait = new Promise<void>(resolve => { release = resolve })
  const attempts = f.provider.configurationAttempts.length
  await f.submit("queued during failed retry").result
  await until(f.read, () => f.provider.configurationAttempts.length > attempts)
  const operationId = randomUUID()
  const replacing = f.service.handle("_deskfleet/session/configure", {
    sessionId: f.sessionId, operationId, model: "first",
  }, f.actor)
  await until(() => f.service.journal.command(operationId), command => command?.status === "accepted")
  release()
  await replacing
  await until(f.read, () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations, [{ model: "first", effort: "high" }])
})

test("Sessions retain the chosen provider ID and read edited launch settings on the next run", async t => {
  const f = await setup(t)
  const configured = await f.providers.create({
    template: "codex", name: "Work account", binaryPath: "/tools/work-codex", inheritShellEnvironment: false,
    env: { CODEX_HOME: "/work/account", TOKEN: "private-provider-value" },
  })
  const snapshot = await f.service.handle("_deskfleet/session/create", {
    ...f.create, operationId: randomUUID(), provider: configured.id,
  }, f.actor) as AgentSnapshot
  const sessionId = snapshot.session.id
  const cwd = (await f.catalog.sessionWorktree(sessionId))!.directories[0]!.path
  assert.equal(snapshot.session.provider, configured.id)
  assert.deepEqual(f.provider.configs.at(-1), {
    name: "Work account", binaryPath: "/tools/work-codex", cwd,
    env: { CODEX_HOME: "/work/account", TOKEN: "private-provider-value" },
  })
  const launches = f.provider.configs.length
  await f.providers.update(configured.id, { name: "Renamed account", binaryPath: "", inheritShellEnvironment: false, env: { CODEX_HOME: "/work/updated" } })
  assert.equal(f.provider.configs.length, launches)
  assert.equal(f.provider.closeCount, 0)
  await f.service.handle("_deskfleet/session/stop", { sessionId, operationId: randomUUID() }, f.actor)
  await f.service.handle("_deskfleet/session/resume", { sessionId, operationId: randomUUID() }, f.actor)
  assert.equal(f.provider.configs.length, launches + 1)
  assert.deepEqual(f.provider.configs.at(-1), { name: "Renamed account", binaryPath: "codex", env: { CODEX_HOME: "/work/updated" }, cwd })
  assert.equal((await f.service.journal.read(sessionId)).session.provider, configured.id)
  assert.deepEqual(f.provider.resumes, ["provider-conversation"])
  const journal = await f.service.journal.history(sessionId, "0")
  assert.equal(JSON.stringify(journal).includes("private-provider-value"), false)
})

test("unknown providers cannot allocate Sessions and removing one preserves its running Session and history", async t => {
  const f = await setup(t)
  await assert.rejects(f.service.handle("_deskfleet/session/create", {
    ...f.create, operationId: randomUUID(), provider: "missing",
  }, f.actor), /provider.*(unavailable|not found)/iu)
  assert.equal((await f.service.journal.list()).length, 1)
  await f.providers.remove(f.create.provider)
  const configuration = await f.service.handle("_deskfleet/session/configure", {
    sessionId: f.sessionId, operationId: randomUUID(), model: "second",
  }, f.actor) as AgentConfiguration
  assert.deepEqual(configuration.provider, { id: f.create.provider, name: "Codex" })
  assert.equal(configuration.models?.currentValue, "second")
  assert.equal(f.provider.closeCount, 0)
  f.provider.finishImmediately = true
  await f.submit("still running").result
  await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await assert.rejects(f.service.handle("_deskfleet/session/resume", {
    sessionId: f.sessionId, operationId: randomUUID(),
  }, f.actor), /provider.*(unavailable|not found)/iu)
  const state = await f.read()
  assert.equal(state.session.provider, f.create.provider)
  assert.equal(state.runs.at(-1)?.state, "failed")
  assert.match(state.session.error ?? "", /provider.*(unavailable|not found)/iu)
  assert.equal(state.turns[0]?.state, "completed")
  assert.equal(f.provider.configs.length, 1)
})


test("failed configuration recovery keeps the configured provider and applies its updated launch settings", async t => {
  const f = await setup(t)
  const configured = await f.providers.create({ template: "codex", name: "Work account", binaryPath: "/tools/work-codex", inheritShellEnvironment: false, env: { CODEX_HOME: "/work/account" } })
  const failed = await f.service.handle("_deskfleet/session/create", {
    ...f.create, operationId: randomUUID(), provider: configured.id, model: "second", reasoningEffort: "retired",
  }, f.actor) as AgentSnapshot
  const sessionId = failed.session.id
  assert.match(failed.session.error!, /Unsupported agent reasoning_effort: retired/)
  await f.service.close()
  await f.providers.update(configured.id, { name: "Renamed account", binaryPath: "/tools/updated-codex", inheritShellEnvironment: false, env: { CODEX_HOME: "/work/updated" } })
  const restored = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restored.init()
  t.after(() => restored.close())
  const before = await restored.journal.read(sessionId)
  const configuration = await restored.handle("_deskfleet/session/configuration", { sessionId }, f.actor) as AgentConfiguration
  const identity = { id: configured.id, name: "Renamed account" }
  const cwd = (await f.catalog.sessionWorktree(sessionId))!.directories[0]!.path
  const launch = { name: "Renamed account", binaryPath: "/tools/updated-codex", env: { CODEX_HOME: "/work/updated" }, cwd }
  assert.deepEqual(configuration.provider, identity)
  assert.equal(configuration.models?.currentValue, "second")
  assert.equal(configuration.reasoningEfforts?.currentValue, "retired")
  assert.deepEqual(f.provider.configs.at(-1), launch)
  assert.deepEqual(await restored.journal.read(sessionId), before)
  assert.deepEqual(f.provider.prompts, [])
  const changed = await restored.handle("_deskfleet/session/configure", {
    sessionId, operationId: randomUUID(), reasoningEffort: "low",
  }, f.actor) as AgentConfiguration
  assert.deepEqual(changed.provider, identity)
  assert.equal(changed.models?.currentValue, "second")
  assert.equal(changed.reasoningEfforts?.currentValue, "low")
  assert.deepEqual(f.provider.configs.at(-1), launch)
  await restored.handle("_deskfleet/input/submit", {
    sessionId, operationId: randomUUID(), content: [{ type: "text", text: "after recovery" }], delivery: "backlog",
  }, f.actor)
  await until(() => restored.journal.read(sessionId), () => f.provider.prompts.length === 1)
  assert.deepEqual(f.provider.promptConfigurations, [{ model: "second", effort: "low" }])
  await restored.close()
})

test("attachment-only images are accepted, mixed attachments degrade to session-attachments when unsupported, and clean up on session deletion", async t => {
  const f = await setup(t)
  f.provider.finishImmediately = true
  const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const imageBase64 = imageBytes.toString("base64")
  await f.service.handle("_deskfleet/input/submit", {
    sessionId: f.sessionId,
    operationId: randomUUID(),
    content: [{ type: "image", mimeType: "image/png", data: imageBase64 }],
    delivery: "backlog",
  }, f.actor)
  const imageOnly = await until(f.read, current => current.turns.some(turn => turn.state === "completed"))
  assert.deepEqual(imageOnly.inputs[0]!.content, [{ type: "image", mimeType: "image/png", data: imageBase64 }])
  assert.equal(f.provider.promptBlocks.length, 1)
  assert.equal(f.provider.promptBlocks[0]![0]!.type, "resource_link")

  const content: acp.ContentBlock[] = [
    { type: "image", mimeType: "image/png", data: imageBase64 },
    { type: "resource", resource: { uri: "deskfleet://pasted-text/log.txt", mimeType: "text/plain", text: "line 1\nline 2\n" } },
    { type: "resource_link", uri: "file:///tmp/existing.txt", name: "existing.txt", size: 12 },
  ]
  await f.service.handle("_deskfleet/input/submit", {
    sessionId: f.sessionId,
    operationId: randomUUID(),
    content,
    delivery: "backlog",
  }, f.actor)
  const state = await until(f.read, current => current.turns.filter(turn => turn.state === "completed").length >= 2)
  assert.deepEqual(state.inputs[1]!.content, content, "Journal retains the original image and inline resource blocks")
  assert.equal(f.provider.promptBlocks.length, 2)
  const delivered = f.provider.promptBlocks[1]!
  assert.equal(delivered.length, 3)
  assert.equal(delivered[0]!.type, "resource_link")
  assert.equal(delivered[1]!.type, "resource_link")
  assert.equal(delivered[2]!.type, "resource_link")
  const imagePath = fileURLToPath((delivered[0] as acp.ContentBlock & { type: "resource_link" }).uri)
  const textPath = fileURLToPath((delivered[1] as acp.ContentBlock & { type: "resource_link" }).uri)
  assert.deepEqual(await readFile(imagePath), imageBytes)
  assert.equal(await readFile(textPath, "utf8"), "line 1\nline 2\n")
  const attachmentDir = await f.service.sessionAttachmentDirectory(f.sessionId)
  assert.equal((await readdir(attachmentDir)).length, 3)

  await f.service.handle("_deskfleet/session/delete", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await assert.rejects(readdir(attachmentDir), { code: "ENOENT" })
})

test("a person opening a Session is remembered, and live attendance ends when they leave", async t => {
  const f = await setup(t)
  assert.equal((await f.read()).session.viewers, undefined)
  await f.service.attend(f.sessionId, "browser", f.bob)
  await f.service.attend(f.sessionId, "browser", f.bob)
  const visited = await f.read()
  assert.deepEqual(visited.session.viewers?.map(viewer => viewer.userId), ["bob"])
  assert.match(visited.session.viewers![0]!.seenAt, /^\d{4}-\d{2}-\d{2}T/)
  await f.service.attend(f.sessionId, "desktop", f.actor)
  assert.deepEqual(f.service.presence(), [{ sessionId: f.sessionId, userIds: ["alice", "bob"] }])
  f.service.leave(f.sessionId, "desktop")
  assert.deepEqual(f.service.presence(), [{ sessionId: f.sessionId, userIds: ["bob"] }])
  f.service.leaveAll("browser")
  await f.service.journal.serial(f.sessionId, async () => {})
  assert.deepEqual(f.service.presence(), [])
  assert.deepEqual((await f.read()).session.viewers?.map(viewer => viewer.userId), ["bob", "alice"])
  const leftAt = (await f.read()).session.viewers!.find(viewer => viewer.userId === "bob")!.seenAt
  assert.ok(Date.parse(leftAt) >= Date.parse(visited.session.viewers![0]!.seenAt))
  await f.service.attend(f.sessionId, "local", f.service.actor())
  assert.deepEqual(f.service.presence(), [])
})

test("a route replacement during deferred creation can replay the same request without a second Agent", async t => {
  const f = await setup(t)
  const params = { ...f.create, operationId: randomUUID(), deferStartup: true }
  const before = f.provider.clients.length
  const create = () => f.service.handle("_deskfleet/session/create", { ...params }, f.actor) as Promise<AgentSnapshot>
  const [original, retry] = await Promise.all([create(), create()])
  assert.equal(retry.session.id, original.session.id)
  const read = () => f.service.journal.read(original.session.id)
  await until(read, snapshot => snapshot.runs.some(run => run.state === "running"))
  assert.equal((await create()).session.id, original.session.id)
  assert.equal(f.provider.clients.length, before + 1)
  assert.equal((await f.service.journal.list()).filter(session => session.admissionGeneration === params.operationId).length, 1)
})

test("deferStartup creates a provisioning Session immediately and adopts staged draft attachments on submit", async t => {
  const f = await setup(t)
  f.provider.finishImmediately = true
  const draftId = randomUUID()
  const draftDir = await f.service.draftAttachmentDirectory(draftId)
  const stagedFile = join(draftDir, "clip.mp4")
  const stagedBytes = Buffer.from("staged-video-payload")
  await writeFile(stagedFile, stagedBytes)

  const created = await f.service.handle("_deskfleet/session/create", {
    workspaceId: f.create.workspaceId,
    operationId: randomUUID(),
    provider: f.create.provider,
    context: "worktree",
    deferStartup: true,
    model: "second",
    reasoningEffort: "low",
  }, f.actor) as AgentSnapshot
  assert.equal(created.session.lifecycle, "provisioning")
  const deferredSessionId = created.session.id

  await f.service.handle("_deskfleet/input/submit", {
    sessionId: deferredSessionId,
    operationId: randomUUID(),
    delivery: "backlog",
    content: [
      { type: "resource_link", uri: pathToFileURL(stagedFile).href, name: "clip.mp4", mimeType: "video/mp4", size: stagedBytes.byteLength },
      { type: "text", text: "Trim this clip" },
    ],
  }, f.actor)

  const finished = await until(() => f.service.journal.read(deferredSessionId), current => current.turns.some(turn => turn.state === "completed"))
  assert.equal(finished.session.lifecycle, "ready")
  const adoptedLink = finished.inputs[0]!.content[0] as acp.ContentBlock & { type: "resource_link" }
  const adoptedPath = fileURLToPath(adoptedLink.uri)
  assert.notEqual(adoptedPath, stagedFile)
  assert.deepEqual(await readFile(adoptedPath), stagedBytes)
  // Staged draft remains readable until stale-draft TTL cleanup so optimistic previews do not race ENOENT (#1068).
  assert.deepEqual(await readFile(stagedFile), stagedBytes)
  assert.deepEqual(f.provider.promptConfigurations.at(-1), { model: "second", effort: "low" })
})

test("stopping a deferred Session during provisioning keeps queued input pending without starting the provider", async t => {
  const f = await setup(t)
  const runsBeforeStopCase = f.provider.cwds.length
  let releaseProvisioning!: () => void
  const provisioning = new Promise<void>(resolve => { releaseProvisioning = resolve })
  const provision = f.catalog.provisionSession.bind(f.catalog)
  t.mock.method(f.catalog, "provisionSession", async (...args: Parameters<typeof provision>) => {
    await provisioning
    return provision(...args)
  })
  let sessionId: string
  try {
    const created = await f.service.handle("_deskfleet/session/create", {
      ...f.create, operationId: randomUUID(), deferStartup: true,
    }, f.actor) as AgentSnapshot
    assert.equal(created.session.lifecycle, "provisioning")
    sessionId = created.session.id
    await f.service.handle("_deskfleet/input/submit", {
      sessionId, operationId: randomUUID(), delivery: "backlog",
      content: [{ type: "text", text: "Do not auto-start after stop" }],
    }, f.actor)
    const stopped = await f.service.handle("_deskfleet/session/stop", { sessionId, operationId: randomUUID() }, f.actor) as AgentSnapshot
    assert.equal(stopped.session.lifecycle, "provisioning")
  } finally {
    releaseProvisioning()
  }
  await f.service.sessionDirectory(sessionId)
  const readyWithoutRun = await f.service.journal.read(sessionId)
  assert.equal(readyWithoutRun.session.lifecycle, "ready")
  assert.equal(readyWithoutRun.runs.length, 0)
  assert.equal(readyWithoutRun.inputs[0]?.state, "pending")
  assert.equal(f.provider.cwds.length, runsBeforeStopCase)
})

test("the DeskFleet skill reaches a Worker through ACP and preserves its raw journal inputs", async t => {
  const f = await setup(t)
  f.provider.finishImmediately = true
  await f.service.handle("_deskfleet/session/configuration", { sessionId: f.sessionId }, f.actor)
  async function run(text: string) {
    const i = f.provider.prompts.length
    await f.submit(text).result
    const state = await until(f.read, s => s.turns.length === i + 1 && s.turns.at(-1)?.state === "completed")
    assert.deepEqual(state.inputs.at(-1)?.content, [{ type: "text", text }])
    return f.provider.prompts[i]!
  }
  assert.match(await run("/i-have-adhd"), /Briefly confirm/u)
  const branch = async () => (await execute("git", ["-C", f.provider.cwds[0]!, "branch", "--show-current"])).stdout.trim()
  assert.equal(await branch(), "")
  assert.match(await run("$i-have-adhd 帮我写一个计划"), /^帮我写一个计划[\s\S]*Lead with the next action/u)
  assert.match(await branch(), /^deskfleet\/session-/u)
  assert.match(await run("继续"), /^继续[\s\S]*Pre-send check/u)
  assert.equal(await run("/status"), "/status")
  assert.match(await run("stop adhd mode"), /default reply style/u)
  assert.equal(await run("普通回答"), "普通回答")
})

test("addressed replies queue at the turn boundary without resolving human decisions or waking a stopped Session", async t => {
  const { deliverSessionExchange } = await import("../mcp/exchanges.ts")
  const f = await setup(t)
  const actor = { ...f.actor, deviceId: "browser" }
  const source = { teamId: "team", machineId: "other", sessionId: "worker" }
  await f.submit("hold", actor).result
  await until(f.read, () => f.provider.prompts.length === 1)
  const permission = f.provider.askPermission()
  const choice = f.provider.askQuestion()
  await until(f.read, state => state.permissions.length === 1 && state.elicitations.length === 1)
  const answer = (id: string) => deliverSessionExchange(f.service, source, false, false,
    {sessionId:f.sessionId,exchangeId:id,returning:true,text:`answer to ${id}`}, actor)
  await answer("second")
  await answer("first")
  await answer("second")
  const busy = await f.read()
  assert.deepEqual(busy.inputs.filter(i => i.state === "pending").map(i => i.content[0]?.type === "text" ? i.content[0].text : ""), ["answer to second", "answer to first"])
  assert.equal(busy.permissions[0]?.state, "pending")
  assert.equal(busy.elicitations[0]?.state, "pending")
  await f.service.handle("_deskfleet/session/stop", {sessionId:f.sessionId,operationId:randomUUID()}, actor)
  await Promise.all([permission,choice])
  assert.deepEqual(await answer("late"), {retained:true})
  assert.equal((await f.read()).inputs.length, 3)
  assert.equal(f.provider.prompts.length, 1)
})

test("reconnecting an idle worker skips full snapshots and compact subscribers read only the viewer projection", async t => {
  const { SessionResultDelivery } = await import("../mcp/results.ts")
  const f = await setup(t)
  await f.submit("x".repeat(80_000)).result
  await until(f.read, () => f.provider.prompts.length === 1)
  f.provider.finish()
  const full = await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  const outbox = new SessionResultDelivery(f.service.journal, async () => assert.fail("ordinary input cannot send a result"))
  const single = t.mock.method(f.catalog.native, "agentSnapshot")
  const batch = t.mock.method(f.catalog.native, "agentSnapshots")
  const viewer = t.mock.method(f.catalog.native, "agentViewerSnapshot")
  try {
    await Promise.all([outbox.recover(), f.service.resumeSystemBacklogs()])
    assert.deepEqual(await f.service.journal.resultCandidates(), [])
    const result = await f.service.handle("_deskfleet/session/subscribe", { sessionId: f.sessionId, compact: true }, f.actor) as AgentSnapshot
    assert.equal(result.compact, true)
    assert.equal(result.inputs[0]?.contentPreview, true)
    assert.equal(result.session.lastEventSeq, full.session.lastEventSeq)
    assert.equal(viewer.mock.callCount(), 1)
    assert.equal(single.mock.callCount(), 0)
    assert.equal(batch.mock.callCount(), 0)
  } finally {
    await outbox.close()
    single.mock.restore()
    batch.mock.restore()
    viewer.mock.restore()
  }
})

test("delegated terminal output reaches its bound owner after reconnect and retries one result from the journal", async t => {
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const { SessionResultDelivery, verifyResult, waitingAssignment } = await import("../mcp/results.ts")
  const f = await setup(t)
  const source = {teamId:"team",sessionId:"hosted-owner",kind:"superAgent" as const}
  const actor = {...f.actor,deviceId:"browser"}
  const id = randomUUID()
  const receipt = await sendMcpSession(f.service,{sessionId:f.sessionId,requestId:id,prompt:"verify"},actor,source) as AgentReceipt
  const running = await until(f.read, () => f.provider.prompts.length === 1)
  const proof = { requestId: id, inputId: receipt.inputId!, turnId: running.turns[0]!.id }
  assert.deepEqual(await waitingAssignment(f.service.journal, f.sessionId, actor.userId!), {
    inputId: receipt.inputId, turnId: proof.turnId, assignmentId: id, origin: source,
  })
  assert.ok(await verifyResult(f.service.journal, running, actor.userId!, source, false, { ...proof, question: true }))
  assert.equal(await verifyResult(f.service.journal, running, actor.userId!, source, false, proof), false)
  const finalReport = "1. Keep the decoder.\n2. Compare the original χ fixture.\n" + "detail ".repeat(5000) + "\nVERIFIED REVISION a01"
  await f.provider.client.onUpdate({
    sessionId: "provider-conversation",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: finalReport } },
  })
  f.provider.finish()
  const done = await until(f.read, state => state.turns.some(turn => turn.state === "completed"))
  assert.ok(await verifyResult(f.service.journal,done,actor.userId!,source,false,proof))
  assert.equal(await verifyResult(f.service.journal,done,actor.userId!,source,false,{...proof,turnId:"foreign"}),false)
  assert.equal(await verifyResult(f.service.journal,done,actor.userId!,{...source,sessionId:"other"},false,proof),false)
  const results: Record<string,unknown>[] = []
  assert.deepEqual(await f.service.journal.resultCandidates(), [f.sessionId])
  const outbox = new SessionResultDelivery(f.service.journal,async request => {
    results.push(request.arguments)
    return {exchangeId:"receipt"}
  })
  try {
    await outbox.recover()
    await until(() => f.service.journal.commands(f.sessionId),commands => commands.some(c=>c.method==="_deskfleet/mcp/result" && c.status==="completed"))
    assert.deepEqual(await f.service.journal.resultCandidates(), [])
    await outbox.recover()
    assert.equal(results.length,1)
    assert.equal(results[0]?.requestId,id)
    assert.deepEqual(results[0]?.owner,source)
    assert.equal(results[0]?.turnState,"completed")
    assert.match(String(results[0]?.result), /Page Session history from afterSeq/u)
    assert.match(String(results[0]?.result), /VERIFIED REVISION a01$/u)
    assert.ok((results[0]?.history as { throughSeq?: string })?.throughSeq)
    assert.doesNotMatch(String(results[0]?.result), /original χ fixture/)
    const { deliverSessionExchange } = await import("../mcp/exchanges.ts")
    const read = (turnId: string, terms: string[], offset?: number) => deliverSessionExchange(f.service, source, false, false, {
      sessionId: f.sessionId, exchangeId: id, text: null, returning: false,
      proof: { ...proof, turnId, reportPage: { terms, offset } },
    }, actor)
    const page = await read(proof.turnId, ["2."]) as { text: string; nextOffset: number }
    assert.match(page.text, /Compare the original χ fixture/)
    assert.equal(page.nextOffset, 6000)
    assert.equal(Array.from(page.text).length, 6000)
    assert.deepEqual(await read(proof.turnId, ["unknown phrase"]), { found: false })
    await assert.rejects(read("foreign", []), /do not match/)

  } finally {await outbox.close()}
})

test("a coordinator recovers outstanding worker forms and retries each notification with its original identity", async t => {
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const { SessionResultDelivery, verifyResult } = await import("../mcp/results.ts")
  const f = await setup(t)
  const owner = { teamId: "team", sessionId: "coordinator", kind: "superAgent" as const }
  const actor = { ...f.actor, deviceId: "browser" }
  const requestId = randomUUID()
  const receipt = await sendMcpSession(f.service, { sessionId: f.sessionId, requestId, prompt: "check the fixture" }, actor, owner) as AgentReceipt
  await until(f.read, () => f.provider.prompts.length === 1)
  const first = f.provider.askQuestion()
  const pending = await until(f.read, s => s.elicitations.length === 1)
  const row = pending.elicitations[0]!
  const proof = { elicitationId: row.id, requestId, inputId: receipt.inputId!, turnId: row.turnId! }
  const verify = (snapshot: AgentSnapshot, source = owner) => verifyResult(f.service.journal, snapshot, actor.userId!, source, false, proof)
  assert.ok(await verify(pending))
  assert.equal(await verify(pending, { ...owner, sessionId: "other" }), false)
  const { deliverSessionExchange } = await import("../mcp/exchanges.ts")
  const readForm = () => deliverSessionExchange(f.service, owner, false, false, {
    sessionId: f.sessionId, exchangeId: "bound-assignment", returning: false, text: null, proof,
  }, actor)
  assert.deepEqual(await readForm(), { message: questionRequest.message, requestedSchema: questionRequest.requestedSchema })
  const attempts: Record<string, unknown>[] = []
  const outbox = new SessionResultDelivery(f.service.journal, async message => {
    attempts.push(message.arguments)
    if (attempts.length === 1) throw new Error("lost acknowledgement")
    return {}
  })
  try {
    await outbox.recover()
    await until(f.read, () => attempts.length === 1)
    await outbox.recover()
    const delivered = (id: string) => until(() => f.service.journal.commands(f.sessionId), commands =>
      commands.some(c => c.method === "_deskfleet/mcp/result" && c.params.elicitationId === id))
    await delivered(row.id)
    assert.deepEqual(await f.service.journal.resultCandidates(), [])
    assert.deepEqual(attempts[0], { owner, ...proof })
    assert.deepEqual(attempts[1], attempts[0])
    const second = f.provider.askQuestion()
    const both = await until(f.read, s => s.elicitations.length === 2)
    const next = both.elicitations.find(q => q.id !== row.id)!
    await delivered(next.id)
    assert.deepEqual(attempts.map(a => a.elicitationId), [row.id, row.id, next.id])
    for (const id of [row.id, next.id]) {
      await f.service.handle("_deskfleet/elicitation/respond", {
        sessionId: f.sessionId, operationId: randomUUID(), elicitationId: id, response: { action: "accept", content: { direction: "right" } },
      }, actor)
    }
    await Promise.all([first, second])
    assert.equal(await verify(await f.read()), false)
    await assert.rejects(readForm(), /do not match/)
    f.provider.finish()
    await until(f.read, () => attempts.some(a => a.completedInputId === receipt.inputId))
    assert.equal(attempts.length, 4)
  } finally {
    await outbox.close()
  }
})

test("a delegated worker proves its latest answer before returning the continuation", async t => {
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const { deliverSessionExchange } = await import("../mcp/exchanges.ts")
  const { verifyResult } = await import("../mcp/results.ts")
  const f = await setup(t)
  const source = { teamId: "team", sessionId: "coordinator", kind: "superAgent" as const }
  const actor = { ...f.actor, deviceId: "browser" }
  const requestId = randomUUID()
  const receipt = await sendMcpSession(f.service, { sessionId: f.sessionId, requestId, prompt: "check" }, actor, source) as AgentReceipt
  await until(f.read, () => f.provider.prompts.length === 1)
  const answer = (exchangeId: string) => deliverSessionExchange(f.service, source, false, true, {
    sessionId: f.sessionId, exchangeId, text: exchangeId, returning: true, continueInputId: receipt.inputId,
  }, actor)
  await answer("answer-one")
  await answer("answer-two")
  f.provider.finish()
  await until(f.read, () => f.provider.prompts.length === 2)
  f.provider.finish()
  await until(f.read, () => f.provider.prompts.length === 3)
  f.provider.finish()
  const done = await until(f.read, s => s.turns.length === 3 && s.turns.every(turn => turn.state === "completed"))
  const proof = (turnId: string, answerReceiptId: string) => verifyResult(f.service.journal, done, actor.userId!, source, false, {
    requestId, inputId: receipt.inputId!, turnId, answerReceiptId,
  })
  assert.equal(await proof(done.turns[1]!.id, "answer-one"), false)
  assert.equal(await proof(done.turns[2]!.id, "answer-one"), false)
  assert.equal(await proof(done.turns[2]!.id, "answer-two"), true)
})

test("assignment stop fences undispatched inputs, withdraws its own backlog and protects shared turns", async t => {
  const { stopSessionAssignment } = await import("../mcp/assignment-stop.ts")
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const f = await setup(t)
  const source = { teamId: "team", sessionId: "owner", kind: "superAgent" as const }
  const actor = { ...f.actor, deviceId: "device" }
  const stop = (requestId: string) => stopSessionAssignment(f.service, source, false, actor, { requestId })
  const send = (requestId: string, prompt: string) => sendMcpSession(f.service,
    { sessionId: f.sessionId, requestId, prompt }, actor, source) as Promise<AgentReceipt>
  const stale = randomUUID()
  assert.deepEqual(await stop(stale), { status: "not_dispatched" })
  await assert.rejects(send(stale, "stale verifier"), /stopped/)
  const active = randomUUID()
  await send(active, "implement")
  const running = await until(f.read, s => s.turns[0]?.state === "running" && f.provider.prompts.length === 1)
  const queued = randomUUID()
  const ticket = await send(queued, "queued review")
  assert.deepEqual(await stopSessionAssignment(f.service, { ...source, sessionId: "other" }, false, actor, { requestId: queued }),
    { status: "not_dispatched" })
  assert.equal((await f.read()).inputs.find(i => i.id === ticket.inputId)?.state, "pending")
  assert.deepEqual(await stop(queued), { status: "stopped" })
  assert.deepEqual(await stop(queued), { status: "stopped" })
  assert.equal((await f.read()).inputs.find(i => i.id === ticket.inputId)?.state, "withdrawn")
  await f.submit("independent user work", f.bob, "steer", running.turns[0]!.id).result
  await until(f.read, s => !!s.inputs.find(i => i.actualDelivery === "steer"))
  assert.deepEqual(await stop(active), { status: "unconfirmed" })
  assert.equal((await f.read()).turns[0]?.state, "running")
  f.provider.finish()
  await until(f.read, s => s.turns[0]?.state === "completed")
  assert.deepEqual(await stop(active), { status: "finished" })
})

test("same-machine stop cancels only the named active delegation and fences its late peer continuation", async t => {
  const { stopSessionAssignment } = await import("../mcp/assignment-stop.ts")
  const { deliverSessionExchange } = await import("../mcp/exchanges.ts")
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const f = await setup(t)
  const actor = { ...f.actor, deviceId: "device" }
  const owner = { sessionId: "owner", kind: "superAgent" as const }
  const id = randomUUID()
  const direct = await sendMcpSession(f.service, { sessionId: f.sessionId, requestId: id, prompt: "verify" }, actor, owner) as AgentReceipt
  await until(f.read, s => s.turns[0]?.state === "running")
  const stop = () => stopSessionAssignment(f.service, { ...owner, teamId: "team", machineId: "self" }, true, actor, { requestId: id })
  assert.ok(["stopped", "pending"].includes((await stop()).status))
  await until(f.read, s => s.turns[0]?.state === "cancelled")
  assert.deepEqual(await stop(), { status: "stopped" })
  const reply = await deliverSessionExchange(f.service, { sessionId: "peer", teamId: "team", machineId: "other" }, false, false,
    { sessionId: f.sessionId, exchangeId: "late-answer", text: "revision", returning: true, continueInputId: direct.inputId }, actor)
  assert.deepEqual(reply, { retained: true })
  assert.equal((await f.read()).inputs.length, 1)
})

test("a superseding assignment cancels the replaced turn's open form so the replacement can start", async t => {
  const { sendMcpSession } = await import("../mcp/dispatch.ts")
  const f = await setup(t)
  const actor = { ...f.actor, deviceId: "device" }
  const owner = { sessionId: "owner", kind: "superAgent" as const }
  const first = randomUUID()
  await sendMcpSession(f.service, { sessionId: f.sessionId, requestId: first, prompt: "check revision one" }, actor, owner)
  await until(f.read, () => f.provider.prompts.length === 1)
  const pendingAnswer = f.provider.askQuestion()
  const waiting = await until(f.read, s => s.elicitations.some(q => q.state === "pending"))
  const formId = waiting.elicitations[0]!.id
  const replacement = randomUUID()
  await sendMcpSession(f.service, {
    sessionId: f.sessionId, requestId: replacement, supersedesRequestId: first, prompt: "check revision two",
  }, actor, owner)
  const cancelled = await until(f.read, s => s.elicitations.find(q => q.id === formId)?.state === "cancelled")
  assert.equal(cancelled.elicitations[0]?.state, "cancelled")
  assert.deepEqual(await pendingAnswer, { action: "cancel" })
  f.provider.finish()
  await until(f.read, s => s.turns[0]?.state === "cancelled")
  await until(f.read, () => f.provider.prompts.length === 2)
  assert.deepEqual(f.provider.prompts, ["check revision one", "check revision two"])
})

for (const departure of ["leave", "disconnect"] as const) {
  test(`a pending attendance lookup cannot republish a viewer after ${departure}`, async t => {
    const f = await setup(t)
    const session = await f.service.journal.session(f.sessionId)
    let finish!: (record: typeof session) => void
    const lookup = new Promise<typeof session>(resolve => { finish = resolve })
    t.mock.method(f.service.journal, "session", () => lookup)
    const pending = f.service.attend(f.sessionId, "browser", f.bob)
    if (departure === "leave") f.service.leave(f.sessionId, "browser")
    else f.service.leaveAll("browser")
    finish(session)
    await pending
    assert.deepEqual(f.service.presence(), [])
    assert.equal((await f.read()).session.viewers, undefined)
  })
}

test("cancelled and replaced provider callbacks cannot select a Session permission", async t => {
  const f = await setup(t)
  await f.service.handle("_deskfleet/session/yolo", { sessionId: f.sessionId, operationId: randomUUID(), enabled: true }, f.actor)
  const previous = f.provider.client
  const cancelled = new AbortController()
  cancelled.abort()
  assert.equal((await f.provider.askPermission(cancelled.signal)).outcome.outcome, "cancelled")
  await f.service.handle("_deskfleet/session/stop", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  await f.service.handle("_deskfleet/session/resume", { sessionId: f.sessionId, operationId: randomUUID() }, f.actor)
  assert.notEqual(previous, f.provider.client)
  assert.equal((await f.provider.askPermission(new AbortController().signal, previous)).outcome.outcome, "cancelled")
  assert.equal((await f.read()).permissions.length, 0)
  assert.equal((await f.provider.askPermission()).outcome.outcome, "selected")
})

test("exit interruption ignores idle sessions, marks active work interrupted, and resumes system auto-continue once", async t => {
  const f = await setup(t)
  const idle = await f.service.handle("_deskfleet/session/create", { ...f.create, operationId: randomUUID(), context: "directory" }, f.actor) as AgentSnapshot
  await f.service.handle("_deskfleet/input/submit", { sessionId: idle.session.id, operationId: randomUUID(), content: [{ type: "text", text: "done" }], delivery: "backlog" }, f.actor)
  // Turn becomes "running" before the fixture prompt registers; wait for both.
  await until(() => f.service.journal.read(idle.session.id), s => s.turns[0]?.state === "running" && f.provider.prompts.length === 1)
  f.provider.finish("end_turn")
  await until(() => f.service.journal.read(idle.session.id), s => s.turns[0]?.state === "completed")

  await f.submit("active work").result
  await until(f.read, s => s.turns[0]?.state === "running" && f.provider.prompts.length === 2)
  assert.deepEqual((await f.service.runningSessions()).map(s => s.sessionId), [f.sessionId])

  const promptText = "上一轮会话因为用户主动退出 DeskFleet 而中断，现在请你继续任务"
  assert.deepEqual(await f.service.interruptRunningSessions(promptText), [f.sessionId])
  const interrupted = await f.read()
  assert.equal(interrupted.turns[0]?.state, "interrupted")
  assert.equal(interrupted.runs[0]?.state, "interrupted")
  assert.equal(interrupted.inputs.at(-1)?.author.kind, "system")
  assert.equal(interrupted.inputs.at(-1)?.state, "pending")

  await f.service.close()
  const restarted = new AgentSessions(f.catalog, f.catalog.native, f.provider, f.providers, undefined, undefined, new TestAgentQuotas())
  await restarted.init()
  try {
    const before = f.provider.prompts.length
    await restarted.resumeSystemBacklogs()
    await until(() => restarted.journal.read(f.sessionId), s => s.turns.length === 2 && f.provider.prompts.length === before + 1)
    assert.ok(f.provider.prompts.at(-1)?.includes(promptText))
  } finally { await restarted.close() }
})

test("withActiveSession, requireActive, and setYolo do not read full AgentSnapshots", async t => {
  const f = await setup(t)
  const superCreated = await f.service.handle("_deskfleet/session/create", {
    ...f.create, operationId: randomUUID(), context: "directory", superAgent: true,
  }, f.actor) as AgentSnapshot
  await f.service.handle("_deskfleet/input/submit", {
    sessionId: superCreated.session.id, operationId: randomUUID(),
    content: [{ type: "text", text: "super-agent human prompt" }], delivery: "backlog",
  }, f.actor)
  await until(() => f.service.journal.runtime(superCreated.session.id), s => s.turns.some(turn => turn.state === "running"))

  const snapshotReads = t.mock.method(f.catalog.native, "agentSnapshot")
  const batchReads = t.mock.method(f.catalog.native, "agentSnapshots")

  const admitted = await f.service.withActiveSession(f.sessionId, async () => "ok")
  assert.equal(admitted, "ok")
  assert.equal(snapshotReads.mock.callCount(), 0, "withActiveSession must not read full AgentSnapshot")
  assert.equal(batchReads.mock.callCount(), 0, "withActiveSession must not batch-read full AgentSnapshots")

  const active = await f.service.requireActive(f.sessionId)
  assert.equal(active.session.id, f.sessionId)
  assert.equal(snapshotReads.mock.callCount(), 0, "requireActive must not read full AgentSnapshot")

  const superActive = await f.service.requireActive(superCreated.session.id)
  assert.equal(superActive.session.superAgent, true)
  const runningTurn = superActive.turns.findLast(turn => turn.state === "running" || turn.state === "starting")
  assert.ok(runningTurn, "requireActive on superAgent keeps active turn for objective verification")
  assert.ok(superActive.inputs.some(input => input.id === runningTurn.initialInputId && input.content[0]?.type === "text" && input.content[0].text === "super-agent human prompt"))
  assert.equal(snapshotReads.mock.callCount(), 0, "requireActive on superAgent must not read full AgentSnapshot")

  const yoloOpId = randomUUID()
  const yolo = await f.service.handle("_deskfleet/session/yolo", {
    sessionId: f.sessionId, operationId: yoloOpId, enabled: true,
  }, f.actor) as AgentSnapshot
  assert.equal(yolo.session.yolo, true)
  const replayedYolo = await f.service.handle("_deskfleet/session/yolo", {
    sessionId: f.sessionId, operationId: yoloOpId, enabled: true,
  }, f.actor) as AgentSnapshot
  assert.equal(replayedYolo.session.yolo, true)
  assert.equal(snapshotReads.mock.callCount(), 0, "setYolo and replay must not read full AgentSnapshot")
  assert.equal(batchReads.mock.callCount(), 0, "setYolo must not batch-read full AgentSnapshots")

  const cleanupStatesSpy = t.mock.method(f.catalog.native, "agentCleanupStates")
  const { WorktreeCleanup } = await import("../worktrees/cleanup.ts")
  const cleanup = new WorktreeCleanup({
    agents: f.service,
    catalog: f.catalog,
    pullRequest: async () => ({ pullRequest: null }),
  })
  try {
    await cleanup.run()
    assert.ok(cleanupStatesSpy.mock.callCount() >= 1, "WorktreeCleanup should query lightweight cleanup states")
    assert.equal(snapshotReads.mock.callCount(), 0, "WorktreeCleanup must not read full AgentSnapshot")
    assert.equal(batchReads.mock.callCount(), 0, "WorktreeCleanup must not batch-read full AgentSnapshots")
  } finally {
    await cleanup.close()
  }
})

test("input submit and withdraw preempt queued ACP update bursts in a single commit each", async t => {
  const f = await setup(t)
  await f.submit("active turn").result
  await until(f.read, state => state.turns.some(turn => turn.state === "running"))
  let markBlocked!: () => void
  const blocked = new Promise<void>(resolve => { markBlocked = resolve })
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const blocker = f.service.journal.serial(f.sessionId, async () => { markBlocked(); await gate }, { flushStreaming: false })
  await blocked
  // Queue a burst of non-text ACP updates behind the active serial turn.
  const acpBurst = Array.from({ length: 40 }, (_, index) =>
    f.provider.client.onUpdate({
      sessionId: "provider-conversation",
      update: { sessionUpdate: "tool_call_update", toolCallId: `burst-${index}`, status: "in_progress" },
    }))
  const commitSpy = t.mock.method(f.catalog.native, "agentCommit")
  const submitCall = f.submit("queued during burst")
  // Let submit finish its pre-queue command/id lookups so it is waiting in the high-priority lane.
  await delay(20)
  releaseGate()
  const submitted = await submitCall.result
  assert.ok(submitted.inputId)
  // Submit ran immediately ahead of the 40 queued ACP updates (1 commit for submit, plus at most 1 flush if text was buffered).
  const commitsAfterSubmit = commitSpy.mock.callCount()
  assert.ok(commitsAfterSubmit <= 2, `expected submit to preempt ACP burst in <=2 commits, got ${commitsAfterSubmit}`)
  await Promise.all([blocker, ...acpBurst])
  // Now hold the queue again with another ACP burst and verify withdraw also preempts in 1 commit.
  let markBlocked2!: () => void
  const blocked2 = new Promise<void>(resolve => { markBlocked2 = resolve })
  let releaseGate2!: () => void
  const gate2 = new Promise<void>(resolve => { releaseGate2 = resolve })
  const blocker2 = f.service.journal.serial(f.sessionId, async () => { markBlocked2(); await gate2 }, { flushStreaming: false })
  await blocked2
  const acpBurst2 = Array.from({ length: 40 }, (_, index) =>
    f.provider.client.onUpdate({
      sessionId: "provider-conversation",
      update: { sessionUpdate: "tool_call_update", toolCallId: `burst2-${index}`, status: "in_progress" },
    }))
  const beforeWithdrawCommits = commitSpy.mock.callCount()
  const withdrawCall = f.service.handle("_deskfleet/input/withdraw", {
    sessionId: f.sessionId, operationId: randomUUID(), inputId: submitted.inputId,
  }, f.actor) as Promise<AgentReceipt>
  await delay(20)
  releaseGate2()
  const withdrawn = await withdrawCall
  assert.equal(withdrawn.inputId, submitted.inputId)
  assert.equal(commitSpy.mock.callCount() - beforeWithdrawCommits, 1, "withdraw should commit in a single high-priority transaction")
  await Promise.all([blocker2, ...acpBurst2])
  // All 40 background updates coalesced into 1 single commit after withdraw.
  assert.equal(commitSpy.mock.callCount() - beforeWithdrawCommits, 2, "40 queued ACP updates should coalesce into 1 commit")
  const finalState = await f.read()
  assert.equal(finalState.inputs.find(input => input.id === submitted.inputId)?.state, "withdrawn")
})
