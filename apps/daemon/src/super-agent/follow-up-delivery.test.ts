import assert from "node:assert/strict"
import test from "node:test"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import { openTestFollowUpStore } from "../fixtures/follow-up-harness.ts"
import { emptyState, note, roomFor } from "./state.ts"
import { commitFollowUp, planFollowUp } from "./follow-up-delivery.ts"
import { resolveSessionWorkspace } from "./follow-up-workspace.ts"
import { triageFollowUpEvent } from "./triage.ts"

const run = {
  userId: "user", workspaceId: "workspace", sourceId: "source", runKey: "run",
  startedAt: "start", createdAt: "start", updatedAt: "end",
  status: "completed", evidenceAvailability: "available",
} as const
const action = { actionKey: "decision", evidenceVersion: "1", authVersion: 2, mode: "active" } as const
const triage = { kind: "deliver_result", summary: "Summary", detail: "Worker output", reason: "finished" } as const

test("a restricted schedule can post a missing-report notice without disclosing output or counting delivery", () => {
  const plan = planFollowUp({
    run: { ...run, sourceKind: "schedule", status: "restricted" }, action,
    triage: { ...triage, reportDelivered: false },
  })
  assert.equal(plan.notice?.text, triage.summary)
  assert.equal(plan.notice?.detail, undefined)
  assert.equal(plan.run.detail, undefined)
  assert.equal(plan.run.delivered, false)
  assert.equal(plan.action.status, "completed")
})

test("shadow mode distinguishes a suppressed session notice from a genuinely quiet result", () => {
  const decision = { run: { ...run, sourceKind: "session" }, action: { ...action, mode: "shadow" } } as const
  const suppressed = planFollowUp({ ...decision, triage })
  assert.equal(suppressed.notice, undefined)
  assert.equal(suppressed.action.status, "shadow")
  assert.equal(suppressed.run.delivered, false)
  const quiet = planFollowUp({ ...decision, triage: { ...triage, kind: "record_quietly" } })
  assert.equal(quiet.action.status, "completed")
  assert.equal(quiet.notice, undefined)
})

test("a persisted notice refreshes the room once even when the receipt write fails", async () => {
  const effects: string[] = []
  const result = commitFollowUp({
    nowIso: () => run.updatedAt,
    metrics: { deliveredRuns: 0, quietRuns: 0, shadowDecisions: 0 },
    deps: {
      superStore: { async update(_user, initial, edit) { effects.push("message"); return edit(initial()) } },
      followUpStore: {
        getAuth: () => undefined,
        async upsertRun(record) { effects.push("run"); return { ...record, id: "run" } },
        async upsertAction() { effects.push("action"); throw new Error("write failed") },
      },
      onRoomChanged: () => effects.push("refresh"),
    },
  }, { run: { ...run, sourceKind: "session" }, action, triage })
  await assert.rejects(result, /write failed/u)
  assert.deepEqual(effects, ["message", "run", "action", "refresh"])
})

test("switching to shadow while triage runs suppresses a previously active session decision", async t => {
  const store = await openTestFollowUpStore(t)
  await store.updateAuth(run.userId, state => { state.ordinarySessionRuleMode = "shadow" })
  const metrics = { deliveredRuns: 0, quietRuns: 0, shadowDecisions: 0 }
  await commitFollowUp({
    nowIso: () => run.updatedAt, metrics,
    deps: {
      superStore: { async update() { throw new Error("unexpected chat message") } },
      followUpStore: store,
    },
  }, { run: { ...run, sourceKind: "session" }, action, triage })
  const [record] = await store.listActions(run.userId, undefined, 1)
  assert.equal(record?.status, "shadow")
  assert.equal(record?.mode, "shadow")
  assert.equal(metrics.shadowDecisions, 1)
})

test("distinct turns keep separate results when an input is reused, and replay only updates its own result", async t => {
  const state = emptyState()
  const room = roomFor(state, run.workspaceId)
  const ids = { sessionId: "worker", inputId: "same-input" }
  const previous = note(room, "Previous result", { ...ids, turnId: "first", workerEvent: "result" })
  const store = await openTestFollowUpStore(t)
  const deliver = () => commitFollowUp({
    nowIso: () => run.updatedAt,
    metrics: { deliveredRuns: 0, quietRuns: 0, shadowDecisions: 0 },
    deps: {
      superStore: { async update(_user, _initial, edit) { return edit(state) } },
      followUpStore: store,
    },
  }, { run: { ...run, ...ids, sourceKind: "schedule", turnId: "second" }, action, triage })
  await deliver()
  await deliver()
  assert.deepEqual(room.messages.map(m => [m.turnId, m.text]), [["first", "Previous result"], ["second", triage.summary]])
  assert.equal(previous.provenance, undefined)
  const receipt = await store.getRun(run.userId, run.workspaceId, "schedule", run.sourceId, run.runKey)
  assert.equal(receipt?.deliveredMessageId, room.messages[1]?.id)
})

test("resolveSessionWorkspace propagates workspaces and historyCatalog failures instead of returning undefined", async () => {
  const snapshot = {
    session: {
      id: "s1", provider: "codex", title: "Loose", context: "directory",
      lifecycle: "ready", archiveState: "active", lastEventSeq: "1",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    runs: [], inputs: [], turns: [], permissions: [], elicitations: [],
  } as AgentSnapshot

  await assert.rejects(
    resolveSessionWorkspace({
      workspaces: async () => { throw new Error("workspace query failed") },
      superStore: { get: () => undefined } as never,
    }, "user", snapshot),
    /workspace query failed/,
  )

  await assert.rejects(
    resolveSessionWorkspace({
      workspaces: async () => [{ id: "ws-1", name: "Repo", roots: ["/repo"] }],
      historyCatalog: async () => { throw new Error("catalog read failed") },
      superStore: { get: () => undefined } as never,
    }, "user", snapshot),
    /catalog read failed/,
  )
})

test("triageFollowUpEvent rethrows AbortError instead of falling back when signal is aborted", async () => {
  const base = {
    userId: "user", workspaceId: "ws-1", sourceKind: "schedule" as const,
    sourceId: "sched-1", sourceTitle: "Daily", runKey: "run:1",
    ruleMode: "active" as const, outputText: "Error: 3 failures found",
  }
  const abortingModel = async (_packet: unknown, signal?: AbortSignal) => {
    throw signal?.reason ?? new DOMException("aborted", "AbortError")
  }

  for (const input of [
    { ...base, status: "failed" as const, deliveryPolicy: "exceptions_only" as const, error: "boom" },
    {
      ...base, status: "attention" as const, deliveryPolicy: "exceptions_only" as const,
      pendingQuestionText: "Which branch?",
      crossWorkerMatches: [{
        sessionId: "s-other", title: "PR worker",
        prRef: { owner: "org", repo: "app", number: 42 },
        summary: "Use release/v2",
        compatibleObjective: true,
      }],
    },
    { ...base, status: "completed" as const, deliveryPolicy: "every_run" as const },
    { ...base, status: "completed" as const, deliveryPolicy: "exceptions_only" as const },
  ]) {
    const controller = new AbortController()
    controller.abort(new Error("triage aborted"))
    await assert.rejects(
      triageFollowUpEvent(input, { model: abortingModel, signal: controller.signal }),
      /triage aborted/,
    )
  }
})
