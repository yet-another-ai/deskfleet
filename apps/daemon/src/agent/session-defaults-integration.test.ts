import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter, on, once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { BackendAgent } from "../../../../scripts/fixtures/backend-agent.ts"
import type { AgentActor, AgentReceipt, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SessionDefaultsSnapshot } from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions, SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { AgentChannel } from "./channel.ts"
import { SessionDefaultsStore } from "./session-defaults.ts"
import { AgentSessions } from "./sessions.ts"
import { createMcpSession } from "../mcp/dispatch.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { AgentProviders } from "../providers/providers.ts"
import { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import { SuperAgentService, type SuperUserState } from "../super-agent/service.ts"
import { LocalSuperStore } from "../super-agent/store.ts"
import { superWorkspaces } from "../super-agent/workspaces.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"

const actor: AgentActor = { kind: "user", userId: "alice", deviceId: "dev-1" }

interface ObservedPrompt {
  providerName: string
  model: string
  effort: string
  mode: string
}

function createConfigurableBackend(options: {
  supportedModes?: () => string[]
  observed: ObservedPrompt[]
}): BackendAgent {
  const backend = new BackendAgent()
  const originalConnect = backend.connect.bind(backend)
  backend.connect = async (config, client) => {
    const connection = await originalConnect(config, {
      ...client,
      ...(client.requestPermission ? {
        requestPermission: (params, signal) => client.requestPermission!({
          ...params,
          options: params.options.some(option => option.optionId === "deny")
            ? params.options
            : [...params.options, { optionId: "deny", name: "Reject", kind: "reject_once" }],
        }, signal),
      } : {}),
    })
    const isClaude = config.name === "Claude Code"
    let model = isClaude ? "claude-sonnet-4-6" : "gpt-5.4"
    let effort = "medium"
    let mode = isClaude ? "default" : "auto"
    const configOptions = () => {
      const modeIds = options.supportedModes
        ? options.supportedModes()
        : isClaude
          ? ["default", "plan", "acceptEdits"]
          : ["read-only", "auto", "full-access"]
      if (!modeIds.includes(mode)) mode = modeIds[0] ?? mode
      return [
        {
          id: "model", name: "Model", type: "select" as const, category: "model" as const, currentValue: model,
          options: isClaude
            ? [{ value: "claude-sonnet-4-6", name: "Sonnet" }, { value: "claude-opus-4-6", name: "Opus" }]
            : [{ value: "gpt-5.4", name: "GPT-5.4" }, { value: "o3", name: "o3" }],
        },
        {
          id: "reasoning_effort", name: "Effort", type: "select" as const, category: "thought_level" as const, currentValue: effort,
          options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
        },
        {
          id: "mode", name: "Mode", type: "select" as const, category: "mode" as const, currentValue: mode,
          options: modeIds.map(id => ({ value: id, name: id })),
        },
      ]
    }
    const origNew = connection.newSession.bind(connection)
    connection.newSession = async params => ({ ...await origNew(params), configOptions: configOptions() })
    connection.resume = async () => ({ configOptions: configOptions() })
    connection.setConfigOption = async params => {
      if (params.configId === "model") model = String(params.value)
      if (params.configId === "reasoning_effort") effort = String(params.value)
      if (params.configId === "mode") mode = String(params.value)
      return { configOptions: configOptions() }
    }
    const origPrompt = connection.prompt.bind(connection)
    connection.prompt = params => {
      options.observed.push({ providerName: config.name ?? "", model, effort, mode })
      return origPrompt(params)
    }
    return connection
  }
  return backend
}

function mockCoordinatorOptions(providerId: string): SuperCoordinatorOptions {
  if (providerId.includes("claude")) {
    return {
      models: [
        { id: "claude-sonnet-4-6", name: "Sonnet", reasoningEfforts: ["low", "medium"] },
        { id: "claude-haiku-4-5", name: "Haiku", reasoningEfforts: ["low"] },
      ],
      defaultModel: "claude-sonnet-4-6",
      defaultReasoningEfforts: ["low", "medium"],
    }
  }
  return {
    models: [
      { id: "gpt-5.4", name: "GPT-5.4", reasoningEfforts: ["low", "high"] },
      { id: "o3", name: "o3", reasoningEfforts: ["medium", "high"] },
    ],
    defaultModel: "gpt-5.4",
    defaultReasoningEfforts: ["low", "high"],
  }
}

async function openHarness(directory: string, backend: BackendAgent, onRoute?: (ctx: { coordinator?: string; coordinatorSelection?: { model?: string; reasoningEffort?: string } }) => void) {
  const catalog = new DaemonCatalog(directory)
  await catalog.init()
  const providers = new AgentProviders(directory, backend)
  await providers.init()
  const sessionDefaults = new SessionDefaultsStore(directory)
  await sessionDefaults.init()
  const coordinatorOptions = async (id: string) => {
    const provider = providers.metadata().providers.find(entry => entry.id === id)
    return mockCoordinatorOptions(provider?.template ?? id)
  }
  const agents = new AgentSessions(catalog, catalog.native, backend, providers, undefined, undefined, new TestAgentQuotas(), {
    store: sessionDefaults,
    coordinatorOptions,
    authorize: async who => who,
  })
  await agents.init()
  const superStore = new LocalSuperStore<SuperUserState>(catalog.native)
  await superStore.init()
  const frontDesk = new SuperAgentService({
    registration: () => ({ teamId: "team-1", machineId: "machine-1" }),
    coordinatorOptions,
    coordinatorModel: () => async () => { throw new Error("stub route used") },
    agents,
    store: superStore,
    enableReplyFeedback: true,
    sessionDefaults,
    providers: () => providers.metadata().providers,
    ...superWorkspaces(catalog, directory),
    authorize: async who => who,
    route: async ctx => {
      onRoute?.({ coordinator: ctx.coordinator, coordinatorSelection: ctx.coordinatorSelection })
      return {
        reason: "create worker",
        actions: [{ kind: "create", title: ctx.text, scope: "Test", prompt: ctx.text, context: "directory" }],
      }
    },
  })
  await frontDesk.init()
  const schedules = new ScheduledTasks(directory, {
    agents,
    catalog,
    providers,
    authorize: async who => who,
  })
  await schedules.init()

  const replies = new EventEmitter()
  let buffer = ""
  let seq = 0
  const channel = new AgentChannel({
    journal: agents.journal,
    onEvent: listener => agents.onEvent(listener),
    handle: (method, params, who) => agents.handle(method, params, who),
    superAgent: (method, params, who) => frontDesk.handle(method, params, who),
  }, actor, async bytes => {
    buffer += Buffer.from(bytes).toString()
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const reply = JSON.parse(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      if (typeof reply.id === "number") replies.emit(String(reply.id), reply)
    }
  }, error => { replies.emit("error", error) })

  async function call<T>(method: string, params: object = {}): Promise<T> {
    const id = ++seq
    const response = once(replies, String(id))
    channel.receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"))
    const [reply] = await response
    if (reply.error) throw new Error(reply.error.message)
    return reply.result as T
  }
  // Subscribe before submission so even a prompt that finishes before its RPC
  // reply is covered. The journal publishes events after committing the writes.
  async function submit(sessionId: string, text: string, approval: "pending" | "resolved") {
    let unsubscribe!: () => void
    const settled = new Promise<void>(resolve => {
      unsubscribe = agents.onEvent(event => {
        if (event.sessionId !== sessionId || !("state" in event.payload)) return
        const { state } = event.payload
        // Manual prompts stop at approval. Auto-approved prompts must also finish their turn.
        if (event.kind === "permission" && (approval === "pending" || state !== "resolved")) resolve()
        if (event.kind === "turn" && "endedAt" in event.payload) resolve()
        if (state === "failed" || state === "interrupted" || state === "uncertain") resolve()
      })
    })
    try {
      const { inputId } = await call<AgentReceipt>("_deskfleet/input/submit", {
        sessionId, operationId: randomUUID(), content: [{ type: "text", text }], delivery: "backlog",
      })
      assert.ok(inputId, text)
      await settled
      const snapshot = await agents.journal.read(sessionId)
      const turn = snapshot.turns.find(item => item.initialInputId === inputId)
      assert.ok(turn, snapshot.runs.at(-1)?.error ?? text)
      if (approval === "resolved") assert.equal(turn.state, "completed", turn.error ?? text)
      assert.equal(snapshot.permissions.find(item => item.turnId === turn.id)?.state, approval, turn.error ?? text)
      return snapshot
    } finally {
      unsubscribe()
    }
  }
  await call("initialize", { protocolVersion: 1 })

  return {
    catalog, providers, sessionDefaults, agents, frontDesk, schedules, call, submit,
    async close() {
      channel.close()
      try {
        await Promise.all([frontDesk.close(), schedules.close(), agents.close()])
        await superStore.close()
      } finally {
        await catalog.close()
      }
    },
  }
}

test("new session defaults persist across reload, apply separately to coordinator and executor, honor single overrides, keep existing sessions unchanged, and fail closed", { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "df-session-defaults-int-"))
  const project = join(dir, "repo")
  await mkdir(project, { recursive: true })
  const observed: ObservedPrompt[] = []
  let allowedModes = ["read-only", "auto", "full-access"]
  const routeSeen: { coordinator?: string; coordinatorSelection?: { model?: string; reasoningEffort?: string } }[] = []

  const backend = createConfigurableBackend({
    supportedModes: () => allowedModes,
    observed,
  })
  let h = await openHarness(dir, backend, info => routeSeen.push(info))
  t.after(async () => {
    try { await h.close() } finally { await rm(dir, { recursive: true, force: true }) }
  })

  const workspace = await h.catalog.native.createWorkspace("Repo", [{ path: project }])
  const codex = await h.providers.create({ template: "codex", name: "Codex", env: {}, inheritShellEnvironment: false })
  const claude = await h.providers.create({ template: "claude-code", name: "Claude Code", env: {}, inheritShellEnvironment: false })

  // 1. Unconfigured defaults preserve original behavior (manual approval, provider default model/mode).
  const initialDefaults = await h.call<SessionDefaultsSnapshot>("_deskfleet/session-defaults/get", {})
  assert.deepEqual(initialDefaults.defaults, {})
  const baselineSession = await h.call<AgentSnapshot>("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: codex.id, context: "directory", title: "Baseline",
  })
  assert.equal(baselineSession.session.yolo, undefined)
  const baselinePending = await h.submit(baselineSession.session.id, "Baseline prompt", "pending")
  assert.equal(baselinePending.session.yolo, undefined)
  assert.equal(observed[0]?.model, "gpt-5.4")
  assert.equal(observed[0]?.mode, "auto")

  // 2. Save all four categories independently (coordinator = claude, executor = codex, mode = read-only, toolApproval = auto).
  await assert.rejects(
    h.call("_deskfleet/session-defaults/set", { toolApproval: "auto" }),
    /Explicit confirmation is required/u,
  )
  const saved = await h.call<SessionDefaultsSnapshot>("_deskfleet/session-defaults/set", {
    coordinator: { provider: claude.id, model: "claude-haiku-4-5", reasoningEffort: "low" },
    executor: { provider: codex.id, model: "o3", reasoningEffort: "high" },
    permissionMode: { provider: codex.id, mode: "read-only" },
    toolApproval: "auto",
    confirmAutoApprove: true,
  })
  assert.equal(saved.validation.coordinator, true)
  assert.equal(saved.validation.executor, true)
  assert.equal(saved.validation.permissionMode, true)
  assert.equal(saved.validation.toolApproval, true)

  // Existing baseline session MUST remain untouched immediately after defaults are enabled.
  const baselineBeforeReload = await h.agents.journal.read(baselineSession.session.id)
  assert.equal(baselineBeforeReload.session.yolo, undefined)
  assert.equal(baselineBeforeReload.permissions[0]?.state, "pending")

  // 3. Restart the entire daemon harness and verify persisted defaults survive reload.
  await h.close()
  h = await openHarness(dir, backend, info => routeSeen.push(info))
  const reloaded = await h.call<SessionDefaultsSnapshot>("_deskfleet/session-defaults/get", {})
  assert.deepEqual(reloaded.defaults, saved.defaults)

  // Existing baseline session MUST still require manual confirmation and keep original model/mode after reload.
  const baselineAfter = await h.agents.journal.read(baselineSession.session.id)
  assert.equal(baselineAfter.session.yolo, undefined)
  const baselineAfterPrompt = await h.submit(baselineSession.session.id, "Baseline follow-up after reload", "pending")
  assert.equal(baselineAfterPrompt.session.yolo, undefined)
  assert.equal(observed.at(-1)?.model, "gpt-5.4")
  assert.equal(observed.at(-1)?.mode, "auto")

  // 4. New classic session inherits executor model/effort, permission mode, and tool approval.
  const defaultedSession = await h.call<AgentSnapshot>("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: codex.id, context: "directory", title: "Defaulted",
  })
  assert.equal(defaultedSession.session.yolo, true)
  assert.deepEqual(defaultedSession.session.yoloActor, actor)
  await h.submit(defaultedSession.session.id, "Defaulted prompt", "resolved")
  assert.deepEqual(observed.at(-1), { providerName: "Codex", model: "o3", effort: "high", mode: "read-only" })

  // 5. Single-creation explicit override takes precedence (model, mode, and explicit yolo: false!).
  const overriddenSession = await h.call<AgentSnapshot>("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: codex.id, context: "directory", title: "Overridden",
    model: "gpt-5.4", mode: "full-access", yolo: false,
  })
  assert.equal(overriddenSession.session.yolo, undefined)
  await h.submit(overriddenSession.session.id, "Overridden prompt", "pending")
  assert.equal(observed.at(-1)?.model, "gpt-5.4")
  assert.equal(observed.at(-1)?.mode, "full-access")

  // 6. Super Agent uses coordinator default (claude-haiku-4-5/low) separately from executor default (codex/o3/high + read-only + auto).
  const superSnapBefore = await h.call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: workspace.id })
  assert.equal(superSnapBefore.coordinator, claude.id)
  assert.deepEqual(superSnapBefore.coordinatorOverrides, { model: "claude-haiku-4-5", reasoningEffort: "low" })
  assert.equal(superSnapBefore.provider, codex.id)
  assert.deepEqual(superSnapBefore.workerSelection, { model: "o3", reasoningEffort: "high", mode: "read-only" })
  assert.equal(superSnapBefore.workerAutoApprove, true)

  // Ticket projection commits after the Worker turn. Queue its invalidations
  // while the send or snapshot RPC is in flight.
  const feedback = new EventEmitter()
  const dirty = on(feedback, "dirty")
  const subscription = await h.frontDesk.subscribeFeedback({ workspaceId: workspace.id }, actor, push => {
    if (push.event.type === "snapshot_dirty") feedback.emit("dirty")
  })
  let workerId: string | undefined
  try {
    await h.call("_deskfleet/super-agent/send", { workspaceId: workspace.id, messageId: randomUUID(), text: "Run via SA" })
    for await (const _ of dirty) {
      const snap = await h.call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: workspace.id })
      const ticket = snap.tickets.find(item => item.title === "Run via SA")
      if (ticket?.sessionId && !ticket.status) { workerId = ticket.sessionId; break }
    }
  } finally {
    subscription.unsubscribe()
  }
  assert.ok(workerId)
  assert.equal(routeSeen.at(-1)?.coordinator, claude.id)
  assert.equal(routeSeen.at(-1)?.coordinatorSelection?.model, "claude-haiku-4-5")
  assert.equal(routeSeen.at(-1)?.coordinatorSelection?.reasoningEffort, "low")
  const workerSnap = await h.agents.journal.read(workerId)
  assert.equal(workerSnap.session.provider, codex.id)
  assert.equal(workerSnap.session.yolo, true)
  assert.deepEqual(observed.at(-1), { providerName: "Codex", model: "o3", effort: "high", mode: "read-only" })

  // 7. Existing policy constraints: non-YOLO MCP child & manual scheduled task MUST NOT inherit auto-approval!
  const mcpChild = await createMcpSession(h.agents, { requestId: randomUUID(), workspaceId: workspace.id, provider: codex.id, context: "directory" }, actor, { sessionId: baselineSession.session.id }) as AgentSnapshot
  assert.equal(mcpChild.session.yolo, undefined, "MCP session without explicit yolo must not inherit interactive auto-approval")

  // Use a fresh Workspace so pending directory Sessions above do not trip the schedule conflict guard.
  const scheduleProject = join(dir, "schedule-repo")
  await mkdir(scheduleProject, { recursive: true })
  const scheduleWorkspace = await h.catalog.native.createWorkspace("ScheduleRepo", [{ path: scheduleProject }])
  const manualSchedule = await h.schedules.handle("scheduleCreate", {
    schedule: {
      title: "Manual check",
      prompt: "Check status",
      workspaceId: scheduleWorkspace.id,
      enabled: true,
      target: { kind: "new", provider: codex.id, context: "directory" },
      trigger: { kind: "manual" },
    },
  }, actor) as { id: string }
  const run = await h.schedules.handle("scheduleRun", { scheduleId: manualSchedule.id }, actor) as { sessionId?: string; state?: string; error?: string }
  assert.equal(run.state, "running", run.error)
  assert.ok(run.sessionId, "Manual schedule must create a Session")
  const schedSnap = await h.agents.journal.read(run.sessionId)
  assert.equal(schedSnap.session.yolo, undefined, "Manual schedule must not silently inherit interactive auto-approval")

  // 8. Modifying defaults later does NOT alter already-created sessions!
  await h.call("_deskfleet/session-defaults/set", {
    toolApproval: "manual",
    permissionMode: { provider: codex.id, mode: "full-access" },
  })
  assert.equal((await h.agents.journal.read(defaultedSession.session.id)).session.yolo, true)
  assert.equal((await h.agents.journal.read(workerId)).session.yolo, true)
  assert.equal((await h.agents.journal.read(baselineSession.session.id)).session.yolo, undefined)

  // 9. Stale config fails closed: restore auto + read-only, then remove "read-only" from provider capabilities.
  await h.call("_deskfleet/session-defaults/set", {
    permissionMode: { provider: codex.id, mode: "read-only" },
    toolApproval: "auto",
    confirmAutoApprove: true,
  })
  allowedModes = ["full-access"]
  // Force provider cache refresh via provider update / restart.
  await h.close()
  h = await openHarness(dir, backend, info => routeSeen.push(info))
  const staleSnapshot = await h.call<SessionDefaultsSnapshot>("_deskfleet/session-defaults/get", {})
  assert.equal(staleSnapshot.validation.permissionMode, false)
  assert.equal(staleSnapshot.validation.toolApproval, false)

  const failClosedSession = await h.call<AgentSnapshot>("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: codex.id, context: "directory", title: "Fail closed",
  })
  assert.equal(failClosedSession.session.yolo, undefined, "Stale permission mode must fail closed and never silently enable YOLO")

  // 10. Corrupted persisted file fails closed on reload.
  await writeFile(h.sessionDefaults.path, "{corrupted", "utf8")
  await h.close()
  h = await openHarness(dir, backend, info => routeSeen.push(info))
  const corruptSnapshot = await h.call<SessionDefaultsSnapshot>("_deskfleet/session-defaults/get", {})
  assert.equal(corruptSnapshot.validation.toolApproval, false)
  const afterCorrupt = await h.call<AgentSnapshot>("_deskfleet/session/create", {
    workspaceId: workspace.id, operationId: randomUUID(), provider: codex.id, context: "directory", title: "After corrupt",
  })
  assert.equal(afterCorrupt.session.yolo, undefined)
})
