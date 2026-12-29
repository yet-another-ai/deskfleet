import assert from "node:assert/strict"
import test from "node:test"
import type { AgentActor, AgentCommand, AgentEvent, AgentReceipt, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ScheduledTask } from "@deskfleet/protocol/schedule"
import { executeSuperScheduleAction, type ScheduleCommandHost } from "./schedule.ts"
import { deliverSuperIntent, inspectDispatchRetryOutcome, type SuperWorkers } from "./worker.ts"
import { SuperAgentService } from "./service.ts"
import { LocalSuperStore } from "./store.ts"
import { emptyState, type DispatchIntent, type SuperRoom, type SuperUserState } from "./state.ts"

const actor: AgentActor = { kind: "user", userId: "u1", deviceId: "d1" }
const baseSession: AgentSessionRecord = {
  id: "11", workspaceId: "1", provider: "codex", title: "Worker", context: "directory",
  lifecycle: "ready", archiveState: "active", lastEventSeq: "10", createdBy: actor,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  capabilities: { steering: true, resume: true },
}
const activeSnapshot: AgentSnapshot = {
  session: baseSession, runs: [], permissions: [], elicitations: [],
  turns: [{
    id: "t1", sessionId: "11", initialInputId: "i1", dispatchCommandId: "c1",
    runGeneration: 1, state: "running", startedAt: "2026-01-01T00:00:01Z",
  }],
  inputs: [{
    id: "i1", sessionId: "11", submissionCommandId: "c1", author: actor,
    content: [{ type: "text", text: "go" }], acceptedSeq: "1", state: "delivered",
    requestedDelivery: "backlog", createdAt: "2026-01-01T00:00:01Z",
  }],
}

function makeNarrowWorkers(options: {
  handle: SuperWorkers["handle"]
  commands?: () => AgentCommand[]
  command?: (opId: string) => AgentCommand | null
  history?: () => AgentEvent[]
}) {
  const counts = { session: 0, runtime: 0 }
  const workers: SuperWorkers = {
    handle: options.handle,
    onEvent: () => () => {},
    journal: {
      list: async () => [structuredClone(baseSession)],
      session: async id => { counts.session++; assert.equal(id, baseSession.id); return structuredClone(baseSession) },
      runtime: async id => { counts.runtime++; assert.equal(id, baseSession.id); return structuredClone(activeSnapshot) },
      read: async () => assert.fail("Unexpected full journal.read"),
      command: async opId => structuredClone(options.command?.(opId) ?? null),
      commands: async () => structuredClone(options.commands?.() ?? []),
      history: async () => structuredClone(options.history?.() ?? []),
    },
  }
  return { workers, counts }
}

test("deliverSuperIntent and inspectDispatchRetryOutcome avoid full journal.read", async () => {
  const receipts = new Map<string, AgentCommand>()
  const { workers, counts } = makeNarrowWorkers({
    command: opId => receipts.get(opId) ?? null,
    commands: () => [...receipts.values()],
    async handle(method, params) {
      const args = params as Record<string, string>
      const receipt: AgentReceipt = {
        operationId: args.operationId!, commandId: "c-submit", sessionId: args.sessionId!,
        ...(method === "_deskfleet/input/submit" ? { inputId: "i1" } : {}),
      }
      receipts.set(args.operationId!, {
        id: "c-submit", operationId: args.operationId!, actor, method, params: args,
        sessionId: args.sessionId, isCanonical: true, status: "completed", result: receipt,
        receivedAt: "2026-01-01T00:00:01Z",
      })
      return receipt
    },
  })
  const runIntent = async (initial: DispatchIntent) => {
    let intent = initial
    await deliverSuperIntent({
      workers, loadAttachments: async () => [], current: () => intent, autoApproveNewWorker: () => undefined,
      checkpoint: async patch => { intent = { ...intent, ...patch } }, inspectHistory: async () => {},
      authorize: async a => a, workspace: async () => ({ id: "1", context: "directory" }),
    })
    return intent
  }

  const submitted = await runIntent({
    id: "intent-1", roomId: "1", messageId: "m1", ticketId: "tk1", operation: "submit",
    phase: "planned", actor, provider: "codex", prompt: "do work", sessionId: "11", createId: "op-c1", submitId: "op-s1",
  })
  assert.equal(submitted.phase, "sent")
  assert.deepEqual(counts, { session: 1, runtime: 0 })

  const steered = await runIntent({
    id: "intent-2", roomId: "1", messageId: "m2", ticketId: "tk1", operation: "steer",
    phase: "planned", actor, provider: "codex", prompt: "adjust", sessionId: "11", turnId: "t1", createId: "op-c2", submitId: "op-s2",
  })
  assert.equal(steered.phase, "sent")
  assert.equal(counts.runtime, 1)

  const inspection = await inspectDispatchRetryOutcome(workers, submitted, actor.userId!)
  assert.equal(inspection.outcome, "delivered")
  assert.equal(counts.runtime, 2)
})

test("executeSuperScheduleAction existing-session create and update avoid full journal.read", async () => {
  const { workers, counts } = makeNarrowWorkers({
    handle: async () => assert.fail("Unexpected worker handle"),
    commands: () => [{
      id: "c-create", operationId: "op-create", actor, method: "_deskfleet/session/create",
      params: {}, sessionId: "11", isCanonical: true, status: "completed", receivedAt: "2026-01-01T00:00:00Z",
    }],
  })
  const stored: ScheduledTask[] = []
  const host: ScheduleCommandHost = {
    listSchedules: () => stored,
    async handleSchedule(method, params) {
      if (method === "scheduleCreate") {
        const created: ScheduledTask = { ...(params.schedule as ScheduledTask), id: params.scheduleId as string, runs: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }
        stored.push(created)
        return created
      }
      stored[0] = { ...stored[0]!, ...(params.changes as Partial<ScheduledTask>) }
      return stored[0]!
    },
  }
  const room: SuperRoom = { workspaceId: "1", provider: "codex", visibleSeq: 0, messages: [], tickets: [], recentTicketIds: [] }
  const common = { actionIndex: 0, sourceMessageId: "m1", sourceRevision: 0, sourceText: "schedule", workspaceId: "1", room, actor, workspaces: [{ id: "1", name: "Repo", roots: [] }], providers: [{ id: "codex", name: "Codex" }], workers, host }

  await executeSuperScheduleAction({ ...common, action: { kind: "schedule", operation: "create", title: "Check", prompt: "Run", targetKind: "existing", sessionId: "11", trigger: { kind: "manual" } } })
  await executeSuperScheduleAction({ ...common, action: { kind: "schedule", operation: "update", scheduleId: stored[0]!.id, targetKind: "existing", sessionId: "11" } })
  assert.equal(counts.session, 2)
})

test("SuperRouteScheduler evidence reads and stop routing avoid full journal.read", async () => {
  const { workers, counts } = makeNarrowWorkers({
    history: () => [{ sessionId: "11", seq: "1", kind: "input", createdAt: "2026-01-01T00:00:01Z", payload: activeSnapshot.inputs[0]! }],
    async handle(method, params) {
      if (method === "_deskfleet/git/status") return { repositories: [] }
      if (method === "_deskfleet/turn/cancel") {
        const args = params as Record<string, string>
        return { operationId: args.operationId!, commandId: "c-cancel", sessionId: args.sessionId! }
      }
      throw new Error(`Unexpected handle ${method}`)
    },
  })
  const rows = new Map<string, { revision: number; stateJson: string }>()
  const store = new LocalSuperStore<SuperUserState>({
    superAgentStates: async () => [...rows.entries()].map(([userId, row]) => ({ userId, ...row })),
    saveSuperAgentState: async (userId, expectedRevision, stateJson) => { rows.set(userId, { revision: expectedRevision + 1, stateJson }) },
  })
  await store.update(actor.userId!, emptyState, state => {
    state.rooms.push({
      workspaceId: "1", provider: "codex", visibleSeq: 0, messages: [], recentTicketIds: ["tk1"],
      tickets: [{ id: "tk1", title: "Work", scope: "1", summary: "", provider: "codex", sessionId: "11", executionWorkspaceId: "1", status: "working", lastEventSeq: "1", updatedAt: "2026-01-01T00:00:01Z" }],
    })
  })
  const service = new SuperAgentService({
    agents: workers, store, authorize: async a => a, ensureDefaultWorkspace: async () => "1",
    workspaces: async () => [{ id: "1", name: "Repo", roots: [] }], providers: () => [{ id: "codex", name: "Codex", template: "codex" }],
    coordinatorModel: () => async () => ({ registeredId: "codex" }),
    coordinatorOptions: async () => ({ models: [{ id: "m", name: "M", reasoningEfforts: [] }], defaultReasoningEfforts: [] }),
    route: async (_ctx, options) => {
      await options.evidence!({ kind: "gitStatus", sessionId: "11" })
      await options.evidence!({ kind: "history", sessionId: "11" })
      return { reason: "stop", actions: [{ kind: "stop", ticketId: "tk1", prompt: "stop it" }] }
    },
  })
  try {
    await service.handle("_deskfleet/super-agent/send", { workspaceId: "1", messageId: "m1", text: "stop it" }, actor)
    for (let attempt = 0; attempt < 50; attempt++) {
      const snap = await service.handle("_deskfleet/super-agent/snapshot", { workspaceId: "1" }, actor) as { messages: { id: string; state?: string }[] }
      if (snap.messages.find(m => m.id === "m1")?.state !== "routing") break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(counts.session >= 2)
    assert.ok(counts.runtime >= 1)
  } finally {
    await service.close()
  }
})
