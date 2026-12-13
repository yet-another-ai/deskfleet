import assert from "node:assert/strict"
import test from "node:test"
import { MemoryFollowUpStore } from "./follow-up-store.ts"
import { emptyState, note, roomFor } from "./state.ts"
import { commitFollowUp, planFollowUp } from "./follow-up-delivery.ts"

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

test("switching to shadow while triage runs suppresses a previously active session decision", async () => {
  const store = new MemoryFollowUpStore()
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

test("distinct turns keep separate results when an input is reused, and replay only updates its own result", async () => {
  const state = emptyState()
  const room = roomFor(state, run.workspaceId)
  const ids = { sessionId: "worker", inputId: "same-input" }
  const previous = note(room, "Previous result", { ...ids, turnId: "first", workerEvent: "result" })
  const store = new MemoryFollowUpStore()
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
