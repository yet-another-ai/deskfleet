import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { ScheduleRun, ScheduledTask } from "@deskfleet/protocol/schedule"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { eventually, makeAcpToolBackend, openHarness, type ScriptedPlan } from "../fixtures/follow-up-harness.ts"

const userA: AgentActor = { kind: "user", userId: "user-run-archive-a", deviceId: "mac-run-archive-a" }
const userB: AgentActor = { kind: "user", userId: "user-run-archive-b", deviceId: "mac-run-archive-b" }

test("archiving individual schedule runs isolates sibling runs, preserves schedule & sessions, records descending archive timestamps, and persists across restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "deskfleet-run-archive-"))
  const project = join(dir, "repo")
  await mkdir(project, { recursive: true })

  let clockMs = Date.parse("2026-11-28T00:08:00.000Z")
  const now = () => new Date(clockMs)

  const plans: ScriptedPlan[] = [
    { text: "Run 1 report: DeskFleet is on v0.24.0." },
    { text: "Run 2 report: DeskFleet has 3 new commits on main." },
    { text: "Run 3 report: DeskFleet released v0.24.1." },
    { text: "Run 4 report: Schedule still runs normally after prior run archives." },
  ]
  let planIdx = 0

  const makeHarness = () => openHarness(dir, {
    now,
    backend: makeAcpToolBackend(() => plans[planIdx++] ?? { text: "Fallback output" }),
    triageModel: () => async packet => ({
      kind: "deliver_result",
      summary: `结论：${String(packet.outputText ?? "").slice(0, 80)}`,
      reason: "Test run summary",
    }),
  })

  const h1 = await makeHarness()
  let h2: Awaited<ReturnType<typeof makeHarness>> | undefined
  t.after(async () => {
    await h2?.close().catch(() => {})
    await h1.close().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })

  const wsId = (await h1.catalog.native.createWorkspace("DeskFleetSA", [{ path: project }])).id
  const provider = (await h1.providers.create({ template: "codex", name: "Codex", env: {} })).id
  await h1.enableAuth(userA, "mac-run-archive")

  const task = await h1.operations.handle("scheduleCreate", {
    schedule: {
      title: "检查 deskfleet 更新",
      prompt: "检查 DeskFleet 更新状态",
      workspaceId: wsId,
      enabled: true,
      target: { kind: "new", provider, context: "directory" },
      trigger: { kind: "manual" },
    },
  }, userA) as ScheduledTask
  await h1.frontDesk.handle("_deskfleet/super-agent/followUpUpdateSource", {
    workspaceId: wsId, sourceKind: "schedule", sourceId: task.id, enabled: true, deliveryPolicy: "every_run",
  }, userA)

  const triggerAndAwaitRun = async (harness: typeof h1) => {
    const run = await harness.operations.handle("scheduleRun", { scheduleId: task.id }, userA) as ScheduleRun
    const snap = await eventually(async () => {
      await harness.followUp.drainScheduleEvents()
      return harness.frontDesk.handle("_deskfleet/super-agent/snapshot", { workspaceId: wsId }, userA) as Promise<SuperSnapshot>
    }, s => (s.followUpRuns ?? []).some(r => r.runId === run.id && r.status === "completed"))
    return { run, snap }
  }

  clockMs = Date.parse("2026-11-26T00:08:00.000Z")
  await triggerAndAwaitRun(h1)
  clockMs = Date.parse("2026-11-27T00:08:00.000Z")
  await triggerAndAwaitRun(h1)
  clockMs = Date.parse("2026-11-28T00:09:00.000Z")
  const { snap: beforeArchive } = await triggerAndAwaitRun(h1)

  assert.equal(beforeArchive.supportsFollowUpRunArchive, true)
  const allThree = (beforeArchive.followUpRuns ?? []).filter(r => r.scheduleId === task.id)
  assert.equal(allThree.length, 3)
  assert.ok(allThree.every(r => r.scheduleTitle === "检查 deskfleet 更新"))
  assert.ok(allThree.every(r => !r.archiveState))

  // Sort by createdAt ascending so recOldest = Nov 26, recMiddle = Nov 27, recNewest = Nov 28.
  const [recOldest, recMiddle, recNewest] = [...allThree].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) as [
    typeof allThree[number],
    typeof allThree[number],
    typeof allThree[number],
  ]

  // 1. Archive ONLY recNewest first at T1 = 10:00:00Z.
  clockMs = Date.parse("2026-11-28T10:00:00.000Z")
  const afterFirstArchive = await h1.frontDesk.handle("_deskfleet/super-agent/archiveFollowUpRun", {
    workspaceId: wsId,
    runRecordId: recNewest.id,
    archived: true,
  }, userA) as SuperSnapshot

  const r1AfterFirst = afterFirstArchive.followUpRuns?.find(r => r.id === recNewest.id)
  const r2AfterFirst = afterFirstArchive.followUpRuns?.find(r => r.id === recMiddle.id)
  const r3AfterFirst = afterFirstArchive.followUpRuns?.find(r => r.id === recOldest.id)
  assert.equal(r1AfterFirst?.archiveState, "archived")
  assert.equal(r1AfterFirst?.archivedAt, "2026-11-28T10:00:00.000Z")
  assert.equal(r2AfterFirst?.archiveState, undefined)
  assert.equal(r3AfterFirst?.archiveState, undefined)

  // Schedule settings, follow-up subscription, and all underlying execution sessions remain active & untouched.
  const scheduleAfterFirst = h1.schedules.inspectTask(task.id)
  assert.equal(scheduleAfterFirst?.task.enabled, true)
  assert.equal(scheduleAfterFirst?.task.title, "检查 deskfleet 更新")
  assert.equal(scheduleAfterFirst?.task.runs.length, 3)
  const sourceAfterFirst = h1.followUpStore.getSource(userA.userId!, wsId, "schedule", task.id)
  assert.equal(sourceAfterFirst?.state.enabled, true)
  for (const rec of [recOldest, recMiddle, recNewest]) {
    if (rec.sessionId) {
      assert.equal((await h1.agents.journal.read(rec.sessionId)).session.archiveState, "active")
    }
  }

  // Cross-user isolation: another user cannot archive or restore userA's run record.
  await assert.rejects(
    h1.frontDesk.handle("_deskfleet/super-agent/archiveFollowUpRun", {
      workspaceId: wsId,
      runRecordId: recNewest.id,
      archived: false,
    }, userB),
    /Unknown follow-up run/,
  )

  // 2. Archive recOldest (older execution date!) LATER at T2 = 10:05:00Z.
  clockMs = Date.parse("2026-11-28T10:05:00.000Z")
  const afterSecondArchive = await h1.frontDesk.handle("_deskfleet/super-agent/archiveFollowUpRun", {
    workspaceId: wsId,
    runRecordId: recOldest.id,
    archived: true,
  }, userA) as SuperSnapshot

  const rOldAfterSecond = afterSecondArchive.followUpRuns?.find(r => r.id === recOldest.id)
  const rNewAfterSecond = afterSecondArchive.followUpRuns?.find(r => r.id === recNewest.id)
  const rMidAfterSecond = afterSecondArchive.followUpRuns?.find(r => r.id === recMiddle.id)
  assert.equal(rOldAfterSecond?.archiveState, "archived")
  assert.equal(rOldAfterSecond?.archivedAt, "2026-11-28T10:05:00.000Z")
  assert.equal(rNewAfterSecond?.archiveState, "archived")
  assert.equal(rNewAfterSecond?.archivedAt, "2026-11-28T10:00:00.000Z")
  assert.equal(rMidAfterSecond?.archiveState, undefined)

  // 3. Full daemon restart / refresh against the same SQLite database.
  await h1.close()
  h2 = await makeHarness()

  const refreshed = await h2.frontDesk.handle("_deskfleet/super-agent/snapshot", { workspaceId: wsId }, userA) as SuperSnapshot
  assert.equal(refreshed.supportsFollowUpRunArchive, true)
  const persistedRuns = (refreshed.followUpRuns ?? []).filter(r => r.scheduleId === task.id)
  assert.equal(persistedRuns.length, 3)

  const persistedArchived = persistedRuns
    .filter(r => r.archiveState === "archived")
    .sort((a, b) => Date.parse(b.archivedAt ?? "") - Date.parse(a.archivedAt ?? ""))
  assert.deepEqual(persistedArchived.map(r => r.id), [recOldest.id, recNewest.id])
  assert.equal(persistedArchived[0]?.archivedAt, "2026-11-28T10:05:00.000Z")
  assert.equal(persistedArchived[1]?.archivedAt, "2026-11-28T10:00:00.000Z")
  assert.deepEqual(persistedRuns.filter(r => !r.archiveState).map(r => r.id), [recMiddle.id])

  // 4. The original scheduled task continues operating normally and produces a 4th active run.
  clockMs = Date.parse("2026-11-28T11:00:00.000Z")
  const { run: run4, snap: afterRun4 } = await triggerAndAwaitRun(h2)
  const rec4 = afterRun4.followUpRuns?.find(r => r.runId === run4.id)
  assert.ok(rec4)
  assert.equal(rec4.archiveState, undefined)
  assert.equal(afterRun4.followUpRuns?.find(r => r.id === recOldest.id)?.archiveState, "archived")
  assert.equal(afterRun4.followUpRuns?.find(r => r.id === recNewest.id)?.archiveState, "archived")

  // 5. Restoring recOldest removes its archive state while leaving recNewest archived.
  clockMs = Date.parse("2026-11-28T11:05:00.000Z")
  const afterRestore = await h2.frontDesk.handle("_deskfleet/super-agent/archiveFollowUpRun", {
    workspaceId: wsId,
    runRecordId: recOldest.id,
    archived: false,
  }, userA) as SuperSnapshot
  assert.equal(afterRestore.followUpRuns?.find(r => r.id === recOldest.id)?.archiveState, undefined)
  assert.equal(afterRestore.followUpRuns?.find(r => r.id === recOldest.id)?.archivedAt, undefined)
  assert.equal(afterRestore.followUpRuns?.find(r => r.id === recNewest.id)?.archiveState, "archived")
  assert.equal(afterRestore.followUpRuns?.find(r => r.id === recNewest.id)?.archivedAt, "2026-11-28T10:00:00.000Z")
})
