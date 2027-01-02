import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import type { AgentActor, AgentCommand, AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ScheduleInput, ScheduleRun, ScheduledTask } from "@deskfleet/protocol/schedule"
import { ScheduledTasks } from "./scheduled-tasks.ts"
import { buildHostedReport, hostedSubscription, reportedOutcome } from "./hosted-reports.ts"

async function until(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) return
    await delay(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const actor: AgentActor = { kind: "user", userId: "user-1", deviceId: "login-1" }
const input: ScheduleInput = { title: "Review changes", prompt: "Review yesterday's commits", workspaceId: "1", enabled: true,
  target: { kind: "new", provider: "codex", context: "directory", configuration: { model: "model-a", mode: "readonly", configValues: { "fast-mode": false, collaboration_mode: "plan" } } }, trigger: { kind: "interval", minutes: 5 } }

function snapshot(id: string, workspaceId = "1"): AgentSnapshot {
  return { session: { id, workspaceId, title: "Scheduled", provider: "codex", context: "directory", lifecycle: "ready", archiveState: "active", lastEventSeq: "0", createdAt: "2026-10-26T00:00:00Z", updatedAt: "2026-10-26T00:00:00Z" },
    inputs: [], turns: [], runs: [], permissions: [], elicitations: [] }
}

async function waitUntil(ready: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await ready()) return
    if (Date.now() >= deadline) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function fixture(t: { after(action: () => unknown): void }) {
  const directory = await mkdtemp(join(tmpdir(), "df-schedules-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let time = new Date("2026-10-26T00:00:00Z")
  let authorized = true
  let loseSubmissionResponse = false
  let nextSessionId = 3
  let nextInputId = 10
  const snapshots = new Map<string, AgentSnapshot>([["1", snapshot("1")], ["2", snapshot("2", "2")]])
  const commands = new Map<string, AgentCommand>()
  const calls: { method: string; params: Record<string, unknown>; actor: AgentActor }[] = []
  const authorizations: AgentActor[] = []
  const listeners = new Set<(event: AgentEvent) => void>()
  const dependencies = {
    now: () => time,
    authorize: async (actor: AgentActor) => { authorizations.push(actor); if (!authorized) throw new Error("Team membership was removed"); return actor },
    catalog: {
      native: { snapshot: async () => ({ workspaces: [{ id: "1", worktrees: [{ directories: [{ path: directory }] }] }, { id: "2" }] }) },
      sessionWorktreePreferences: async () => ({ cleanup: { archived: true, keepLocalChanges: "protect" as const } }),
      inspectSessionWorktreeCleanup: async () => ({ hasCheckouts: true, protected: false, repositories: [] }),
    },
    providers: { get: (id: string) => { if (id !== "codex") throw new Error("Provider unavailable"); return { id } } },
    agents: {
      journal: {
        list: async () => [...snapshots.values()].map(value => structuredClone(value.session)),
        // Yield so concurrent auto-archive re-entry after archive events can race like production I/O.
        read: async (id: string) => {
          await Promise.resolve()
          const value = snapshots.get(id)
          if (!value) throw new Error("Unknown Session")
          return structuredClone(value)
        },
        command: async (id: string) => commands.get(id),
      },
      onEvent: (listener: (event: AgentEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      handle: async (method: string, params: Record<string, unknown>, actor: AgentActor) => {
        calls.push({ method, params, actor })
        if (method === "_deskfleet/session/create") {
          const result = snapshot(String(nextSessionId++), params.workspaceId as string)
          if (params.yolo === true) {
            result.session.yolo = true
            result.session.yoloActor = actor
          }
          snapshots.set(result.session.id, result)
          return result
        }
        if (method === "_deskfleet/session/yolo") {
          const value = snapshots.get(params.sessionId as string)
          assert.ok(value, "YOLO target Session must exist")
          value.session = params.enabled
            ? { ...value.session, yolo: true, yoloActor: actor }
            : { ...value.session, yolo: false, yoloActor: undefined }
          return structuredClone(value)
        }
        if (method === "_deskfleet/input/withdraw") {
          const value = snapshots.get(params.sessionId as string)!
          const target = value.inputs.find(item => item.id === params.inputId)!
          assert.ok(target.state === "pending" || target.state === "failed")
          target.state = "withdrawn"
          for (const listener of listeners) listener({ sessionId: value.session.id, kind: "input" } as AgentEvent)
          return { sessionId: value.session.id, inputId: target.id, operationId: params.operationId, commandId: "21" }
        }
        if (method === "_deskfleet/turn/cancel") {
          const value = snapshots.get(params.sessionId as string)!
          const turn = value.turns.find(item => item.id === params.turnId)!
          if (["starting", "running"].includes(turn.state)) turn.state = "cancelling"
          for (const listener of listeners) listener({ sessionId: value.session.id, kind: "turn" } as AgentEvent)
          return { sessionId: value.session.id, operationId: params.operationId, commandId: "22" }
        }
        if (method === "_deskfleet/session/archive") {
          const value = snapshots.get(params.sessionId as string)!
          value.session = { ...value.session, archiveState: "archived", updatedAt: time.toISOString() }
          // Match AgentSessions: archive commits a session event that can re-enter the scheduler.
          for (const listener of listeners) listener({ sessionId: value.session.id, kind: "session" } as AgentEvent)
          return { session: structuredClone(value.session) }
        }
        assert.equal(method, "_deskfleet/input/submit")
        const value = snapshots.get(params.sessionId as string)!
        const inputId = String(nextInputId++)
        value.inputs.push({ id: inputId, sessionId: value.session.id, submissionCommandId: "20", author: actor, content: params.content as never,
          acceptedSeq: "1", state: "pending", requestedDelivery: "backlog", createdAt: time.toISOString() })
        const receipt = { sessionId: value.session.id, inputId, operationId: params.operationId, commandId: "20" }
        commands.set(params.operationId as string, { status: "completed", result: receipt } as AgentCommand)
        if (loseSubmissionResponse) throw new Error("Submission response was lost")
        return receipt
      },
    },
  } as unknown as ConstructorParameters<typeof ScheduledTasks>[1]
  const scheduler = new ScheduledTasks(directory, dependencies)
  t.after(() => scheduler.close())
  await scheduler.init()
  const list = () => scheduler.handle("scheduleList", {}, actor) as Promise<ScheduledTask[]>
  const create = (changes: Partial<ScheduleInput> = {}) => scheduler.handle("scheduleCreate", { schedule: { ...input, ...changes } }, actor) as Promise<ScheduledTask>
  return { directory, dependencies, scheduler, list, create, snapshots, calls, commands, authorizations,
    setTime: (value: string) => { time = new Date(value) }, revoke: () => { authorized = false },
    loseSubmissionResponse: () => { loseSubmissionResponse = true },
    emit: (sessionId: string) => { for (const listener of listeners) listener({ sessionId, kind: "turn" } as AgentEvent) } }
}

test("worktree schedules preflight Git and resolve the selected branch on every occurrence", async t => {
  const f = await fixture(t)
  const git = (...args: string[]) => execFileSync("git", ["-C", f.directory, ...args], { stdio: "pipe" })
  const target = { kind: "new", provider: "codex", context: "worktree", baseBranch: "main" } as const
  await assert.rejects(f.create({ target: { ...target, context: "directory" } }), /requires a new worktree/)
  await assert.rejects(f.create({ target }), /committed HEAD/)
  git("init", "-b", "feature")
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "fixture", "--allow-empty", "--no-gpg-sign")
  await assert.rejects(f.create({ target }), /branch main was not found/)
  git("branch", "main")
  const task = await f.create({ target })
  const run = () => f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as Promise<ScheduleRun>
  git("branch", "-D", "main")
  assert.match((await run()).error!, /branch main was not found/)
  assert.equal(f.calls.length, 0)
  git("branch", "main")
  await run()
  assert.equal(f.calls[0]?.params.baseBranch, "main")
})

async function createHosted(f: Awaited<ReturnType<typeof fixture>>, notifyOn?: ScheduledTask["notifyOn"]) {
  execFileSync("git", ["-C", f.directory, "init", "-b", "main"])
  execFileSync("git", ["-C", f.directory, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "fixture", "--allow-empty", "--no-gpg-sign"])
  const id = crypto.randomUUID()
  const schedule = { ...input, notifyOn, target: { kind: "new", provider: "codex", context: "worktree" } }
  const task = await f.scheduler.handle("scheduleCreate", {
    schedule, scheduleId: id, operationId: id, [hostedSubscription]: "private-route",
  }, actor) as ScheduledTask
  f.dependencies.allowHostedReports = async () => true
  return task
}

test("exceptions-only reports skip successful turns and preserve failures, blockers and uncertain results", async t => {
  const f = await fixture(t)
  const task = await createHosted(f, "exceptions_only")
  assert.equal(task.notifyOn, "exceptions_only")
  const edit = (notifyOn: string) => f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { notifyOn } }, actor)
  await assert.rejects(edit("sometimes"), /notification policy/)
  const posts: unknown[] = []
  async function finish(answer: string, changePolicy = false) {
    const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
    const state = f.snapshots.get(run.sessionId!)!
    state.inputs[0]!.state = "delivered"
    state.inputs[0]!.turnId = "30"
    state.session.lastEventSeq = "3"
    state.turns.push({ id: "30", sessionId: state.session.id, initialInputId: run.inputId!, dispatchCommandId: "20",
      runGeneration: 1, state: "completed", startedAt: run.startedAt, endedAt: run.startedAt })
    f.dependencies.agents.journal.history = async () => [
      { seq: "2", sessionId: state.session.id, turnId: "30", kind: "acp", payload: { sessionId: "p", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer },
      } } },
      { seq: "3", sessionId: state.session.id, turnId: "30", kind: "turn", payload: state.turns[0] },
    ] as AgentEvent[]
    f.emit(state.session.id)
    assert.equal((await f.list())[0]!.lastRun!.reportDelivery, "pending")
    if (changePolicy) await edit("every_run")
    await f.scheduler.flushHostedReports(async (_, value) => { posts.push(value); return { delivered: true } })
    return f.scheduler.snapshot()[0]!.lastRun!
  }
  const passed = "All checks passed\nDeskFleet outcome: success"
  assert.partialDeepStrictEqual(await finish(passed), { outcome: "reported_success", reportDelivery: "not_requested" })
  assert.equal(posts.length, 0)
  for (const result of ["DeskFleet outcome: failure", "DeskFleet outcome: blocked", "No status"]) {
    assert.equal((await finish(result)).reportDelivery, "delivered")
  }
  assert.equal((await finish(passed, true)).reportDelivery, "not_requested")
  assert.equal((await finish(passed)).reportDelivery, "delivered")
  assert.equal(posts.length, 4)
})

test("bounded failure reports remain valid Unicode at a split emoji", async t => {
  const f = await fixture(t)
  const prefix = "a".repeat(1023)
  const facts = await buildHostedReport(f.dependencies.agents.journal, {
    id: "run", state: "failed", startedAt: "", scheduledFor: "", error: prefix + "🚨",
  }, "Title\ud800", "user-1")
  assert.equal(facts.error, prefix + "\ufffd")
  assert.equal(facts.title, "Title\ufffd")
})

test("hosted delivery survives restart, distinguishes failed checks, and never replicates chat text or routing", async t => {
  const f = await fixture(t)
  const task = await createHosted(f)
  assert.equal(task.reportsToChat, true)
  assert.equal(task.notifyOn, "every_run")
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  state.inputs[0]!.state = "delivered"
  state.inputs[0]!.turnId = "30"
  state.session.lastEventSeq = "3"
  state.turns.push({ id: "30", sessionId: state.session.id, initialInputId: "10", dispatchCommandId: "20", runGeneration: 1, state: "completed", startedAt: "2026-10-26T00:05:00Z", endedAt: "2026-10-26T00:06:00Z" })
  const tail = "Three tests failed\nDeskFleet outcome: failure".padStart(5999, "a")
  const answer = "🚨" + tail
  f.dependencies.agents.journal.history = async () => [
    { seq: "2", sessionId: state.session.id, turnId: "30", kind: "acp", payload: { sessionId: "p", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer },
    } } },
    { seq: "3", sessionId: state.session.id, turnId: "30", kind: "turn", payload: state.turns[0] },
  ] as AgentEvent[]
  f.emit(state.session.id)
  assert.equal((await f.list())[0]!.lastRun!.reportDelivery, "pending")
  const posts: unknown[] = []
  await assert.rejects(f.scheduler.flushHostedReports(async (path, value) => {
    assert.equal(path, "/api/daemon/schedule-report")
    posts.push(value)
    throw new Error("lost response")
  }), /pending retry/)
  assert.partialDeepStrictEqual(posts[0], { facts: { report: "\ufffd" + tail } })
  const data = await f.list()
  assert.equal(data[0]!.lastRun!.state, "completed")
  assert.equal(data[0]!.lastRun!.outcome, "reported_failure")
  assert.doesNotMatch(JSON.stringify(data), /Three tests|private-route/)
  await f.scheduler.close()
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const send = () => reopened.flushHostedReports(async (_, value) => { posts.push(value); return { delivered: true } })
  await send()
  await send()
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1], posts[0])
  assert.equal(reopened.snapshot()[0]!.lastRun!.reportDelivery, "delivered")
  await reopened.handle("scheduleRun", { scheduleId: task.id }, actor)
  for (let i = 0; i < 51; i += 1) await reopened.handle("scheduleRun", { scheduleId: task.id }, actor)
  const history = reopened.snapshot()[0]!.runs
  assert.equal(history.length, 51, "50 recent runs and the active overlap anchor")
  assert.ok(history.some(item => item.state === "running"))
  await send()
  assert.equal(posts.length, 53, "an evicted run still delivers its report")
  f.dependencies.allowHostedReports = async () => false
  await reopened.handle("scheduleRun", { scheduleId: task.id }, actor)
  await send()
  assert.equal(posts.length, 53, "revoked host consent prevents a skipped run notification")
  assert.equal(reopened.snapshot()[0]!.lastRun!.reportDelivery, "unavailable")
  const adopted = await reopened.handle("scheduleUpdate", { scheduleId: task.id, changes: { enabled: false } },
    { ...actor, userId: "another-owner" }) as ScheduledTask
  assert.equal(adopted.reportsToChat, undefined)
  assert.equal(reportedOutcome("Tests failed"), "unverified")
  assert.equal(reportedOutcome("DeskFleet outcome: success\nnot finished yet"), "unverified")
})

test("a retried remote schedule command replays one receipt, including across restart", async t => {
  const f = await fixture(t)
  const create = { operationId: crypto.randomUUID(), schedule: input }
  const submit = () => f.scheduler.handle("scheduleCreate", create, actor) as Promise<ScheduledTask>
  const [first, retry] = await Promise.all([submit(), submit()])
  assert.equal(first.id, retry.id)
  assert.equal((await f.list()).length, 1)
  await assert.rejects(f.scheduler.handle("scheduleCreate", {
    ...create, schedule: { ...input, prompt: "Different" },
  }, actor), /different parameters/)
  const run = { scheduleId: first.id, operationId: crypto.randomUUID() }
  const start = () => f.scheduler.handle("scheduleRun", run, actor) as Promise<ScheduleRun>
  const [a, b] = await Promise.all([start(), start()])
  assert.equal(a.id, b.id)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/input/submit").length, 1)
  await f.scheduler.close()
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const replay = await reopened.handle("scheduleRun", run, actor) as ScheduleRun
  assert.equal(replay.id, a.id)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/input/submit").length, 1)
})

test("scheduled dispatch persists configuration, queues the prompt, and records actual completion", async t => {
  const f = await fixture(t)
  const task = await f.create()
  assert.equal(task.nextRunAt, "2026-10-26T00:05:00.000Z")
  f.setTime("2026-10-26T00:05:00Z")
  await Promise.all([f.scheduler.tick(), f.scheduler.tick()])
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0]!.params.model, "model-a")
  assert.equal(f.calls[0]!.params.mode, "readonly")
  assert.deepEqual(f.calls[0]!.params.configValues, { "fast-mode": false, collaboration_mode: "plan" })
  assert.deepEqual(f.calls[1]!.params.content, [{ type: "text", text: input.prompt }])
  assert.equal(f.calls[1]!.params.delivery, "backlog")
  assert.equal(f.authorizations.length, 1)
  let result = (await f.list())[0]!
  assert.equal(result.runs.length, 1)
  assert.equal(result.lastRun?.state, "running")
  assert.equal(result.nextRunAt, "2026-10-26T00:10:00.000Z")
  const state = f.snapshots.get(result.lastRun!.sessionId!)!
  state.inputs[0]!.state = "delivered"
  state.turns.push({ id: "30", sessionId: state.session.id, initialInputId: "10", dispatchCommandId: "20", runGeneration: 1, state: "completed", startedAt: "2026-10-26T00:05:00Z", endedAt: "2026-10-26T00:06:00Z" })
  f.emit(state.session.id)
  result = (await f.list())[0]!
  assert.equal(result.lastRun?.state, "completed")
  assert.equal(result.lastRun?.finishedAt, "2026-10-26T00:06:00Z")
  assert.ok(!JSON.stringify(result).includes("login-1"))
  assert.ok(!JSON.stringify(result).includes("OperationId"))
  const replicated = f.scheduler.snapshot()
  assert.deepEqual(replicated, await f.list(), "Replication uses the same public task shape as authenticated reads")
  assert.ok(!JSON.stringify(replicated).includes("user-1"))
  assert.ok(!JSON.stringify(replicated).includes("login-1"))
  assert.ok(!JSON.stringify(replicated).includes("OperationId"))
  replicated[0]!.title = "Mutated outside scheduler"
  assert.equal(f.scheduler.snapshot()[0]!.title, task.title)
})

test("overlap is skipped and a long active run survives bounded history", async t => {
  const f = await fixture(t)
  const task = await f.create({ trigger: { kind: "manual" } })
  await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor)
  for (let i = 0; i < 55; i += 1) {
    const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
    assert.equal(skipped.state, "skipped")
  }
  assert.equal(f.calls.length, 2)
  const result = (await f.list())[0]!
  assert.ok(result.runs.some(run => run.state === "running"))
  assert.ok(result.runs.length <= 51)
})

test("archiving a retained pending run releases manual and automatic scheduled dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const first = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(first.sessionId!)!
  for (let i = 0; i < 50; i += 1) await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor)
  assert.ok((await f.list())[0]!.runs.some(run => run.id === first.id))

  state.session.archiveState = "archiving"
  f.emit(first.sessionId!)
  const closing = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(closing.state, "skipped", "Archive must finish closing resources before releasing overlap")
  state.session.archiveState = "archived"
  f.emit(first.sessionId!)
  assert.equal((await f.list())[0]!.runs.find(run => run.id === first.id)?.state, "interrupted")
  const manual = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(manual.state, "running")
  assert.notEqual(manual.sessionId, first.sessionId)
  assert.equal(state.inputs[0]!.state, "pending", "Archive preserves the original backlog")
  assert.ok((await f.list())[0]!.runs.some(run => run.id === first.id), "Archived pending input stays an overlap anchor")

  f.snapshots.get(manual.sessionId!)!.session.archiveState = "archived"
  f.emit(manual.sessionId!)
  f.setTime(task.nextRunAt!)
  await f.scheduler.tick()
  const automatic = (await f.list())[0]!.lastRun!
  assert.equal(automatic.state, "running")
  assert.notEqual(automatic.sessionId, manual.sessionId)
  assert.equal(f.calls.length, 6)
})

test("restoring an archived Session with pending input prevents overlapping scheduled dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  state.session.archiveState = "archived"
  f.emit(run.sessionId!)
  assert.equal((await f.list())[0]!.lastRun?.state, "interrupted")
  state.session.archiveState = "active"
  f.emit(run.sessionId!)
  const next = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "skipped")
  assert.equal(f.calls.length, 2)
})

test("startup releases a running run whose session journal is missing", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  await f.scheduler.close()
  f.snapshots.delete(run.sessionId!)
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const released = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(released[0]!.lastRun?.state, "interrupted")
  assert.match(released[0]!.lastRun!.error!, /no longer available/u)
  const next = await reopened.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "running")
  assert.notEqual(next.sessionId, run.sessionId)
})

test("startup keeps an unreadable active session blocking without aborting", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  await f.scheduler.close()
  const journal = f.dependencies.agents.journal
  const read = journal.read.bind(journal)
  journal.read = async (id: string) => {
    if (id === run.sessionId) throw new Error("Snapshot is unavailable")
    return read(id)
  }
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const listed = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(listed[0]!.lastRun?.state, "running")
  const skipped = await reopened.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(skipped.state, "skipped")
})

test("archived pending input remains an overlap anchor after history eviction", async t => {
  const f = await fixture(t)
  const task = await f.create({ target: { kind: "existing", sessionId: "1" } })
  const first = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get("1")!
  state.session.archiveState = "archived"
  f.emit("1")
  assert.equal((await f.list())[0]!.runs.find(run => run.id === first.id)?.state, "interrupted")
  for (let i = 0; i < 50; i += 1) {
    const failed = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
    assert.equal(failed.state, "failed")
    assert.match(failed.error!, /active and ready/u)
  }
  assert.ok((await f.list())[0]!.runs.some(run => run.id === first.id))
  assert.equal(state.inputs.length, 1)

  state.session.archiveState = "active"
  f.emit("1")
  const restored = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(restored.state, "skipped")
  assert.equal(state.inputs.length, 1, "Restoring a retained pending input does not accept a second backlog input")
  assert.equal(f.calls.length, 1)
})

test("a finished archived run is not retained past the history cap", async t => {
  const f = await fixture(t)
  const task = await f.create({ trigger: { kind: "manual" } })
  const first = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(first.sessionId!)!
  state.inputs[0]!.state = "delivered"
  state.turns.push({ id: "30", sessionId: state.session.id, initialInputId: "10", dispatchCommandId: "20", runGeneration: 1, state: "completed", startedAt: "2026-10-26T00:00:00Z", endedAt: "2026-10-26T00:01:00Z" })
  f.emit(state.session.id)
  state.session.archiveState = "archived"
  f.emit(state.session.id)
  const second = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(second.state, "running")
  for (let i = 0; i < 55; i += 1) {
    const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
    assert.equal(skipped.state, "skipped")
  }
  const runs = (await f.list())[0]!.runs
  assert.equal(runs.some(run => run.id === first.id), false)
  assert.ok(runs.some(run => run.id === second.id))
  assert.ok(runs.length <= 51)
})

test("unreadable active Sessions block overlap but missing Sessions do not", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const journal = f.dependencies.agents.journal
  const read = journal.read.bind(journal)
  const list = journal.list.bind(journal)
  journal.read = async id => {
    if (id === run.sessionId) throw new Error("Snapshot is unavailable")
    return read(id)
  }
  const unreadable = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(unreadable.state, "skipped")
  journal.list = async () => { throw new Error("Journal is unavailable") }
  const unavailable = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(unavailable.state, "skipped")
  journal.list = list
  f.snapshots.delete(run.sessionId!)
  const next = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "running")
  assert.notEqual(next.sessionId, run.sessionId)
  assert.equal(f.calls.length, 4)
})

for (const delivery of ["delivered", "lost response"] as const) test(`retried scheduled inputs report the latest turn (previous receipt: ${delivery})`, async t => {
  const f = await fixture(t)
  const task = await createHosted(f)
  f.dependencies.agents.journal.history = async () => []
  const posts: unknown[] = []
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  const scheduledInput = state.inputs[0]!
  scheduledInput.state = "failed"
  scheduledInput.turnId = "30"
  scheduledInput.error = "Agent stopped before delivery"
  state.turns.push({ id: "30", sessionId: state.session.id, initialInputId: scheduledInput.id, dispatchCommandId: "20", runGeneration: 1,
    state: "interrupted", startedAt: "2026-10-26T00:00:00Z", endedAt: "2026-10-26T00:00:01Z", error: scheduledInput.error })
  f.emit(state.session.id)
  let result = (await f.list())[0]!.lastRun!
  assert.equal(result.state, "interrupted")
  assert.equal(result.error, scheduledInput.error)
  assert.equal(result.finishedAt, "2026-10-26T00:00:01Z")
  const first = f.scheduler.flushHostedReports(async (_, value) => {
    posts.push(value)
    if (delivery === "lost response") throw new Error("lost response")
    return { delivered: true }
  })
  if (delivery === "lost response") await assert.rejects(first, /pending retry/)
  else await first
  assert.equal((await f.list())[0]!.lastRun!.reportDelivery, delivery === "delivered" ? "delivered" : "pending")

  scheduledInput.state = "dispatching"
  scheduledInput.turnId = "31"
  scheduledInput.error = undefined
  state.turns.push({ id: "31", sessionId: state.session.id, initialInputId: scheduledInput.id, dispatchCommandId: "21", runGeneration: 2,
    state: "running", startedAt: "2026-10-26T00:01:00Z" })
  let scheduler = f.scheduler
  if (delivery === "lost response") {
    // Crash after the input retry commits, before the scheduler sees the event.
    await scheduler.close()
    scheduler = new ScheduledTasks(f.directory, f.dependencies)
    t.after(() => scheduler.close())
    await scheduler.init()
  } else f.emit(state.session.id)
  const lastRun = async () => (await scheduler.handle("scheduleList", {}, actor) as ScheduledTask[])[0]!.lastRun!
  result = await lastRun()
  assert.equal(result.state, "running")
  assert.equal(result.error, undefined)
  assert.equal(result.finishedAt, undefined)
  assert.equal(result.reportDelivery, undefined)

  scheduledInput.state = "delivered"
  state.turns[1]!.state = "completed"
  state.turns[1]!.endedAt = "2026-10-26T00:02:00Z"
  f.emit(state.session.id)
  result = await lastRun()
  assert.equal(result.state, "completed")
  assert.equal(result.error, undefined)
  assert.equal(result.finishedAt, "2026-10-26T00:02:00Z")
  assert.equal(result.reportDelivery, "pending")
  await scheduler.flushHostedReports(async (_, value) => { posts.push(value); return { delivered: true } })
  assert.equal(posts.length, 2)
  assert.partialDeepStrictEqual(posts[0], { runId: run.id, facts: { turnId: "30", state: "interrupted" } })
  assert.partialDeepStrictEqual(posts[1], { runId: run.id, facts: { turnId: "31", state: "completed", outcome: "unverified" } })
  assert.equal((await lastRun()).reportDelivery, "delivered")
})

test("a late receipt for the first interruption cannot acknowledge a second interrupted turn", async t => {
  const f = await fixture(t)
  const task = await createHosted(f)
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  const interrupt = async (id: string) => {
    const scheduled = state.inputs[0]!
    scheduled.state = "failed"
    scheduled.turnId = id
    state.turns.push({ id, sessionId: state.session.id, initialInputId: scheduled.id, dispatchCommandId: id,
      runGeneration: state.turns.length + 1, state: "interrupted",
      startedAt: "2026-10-26T00:00:00Z", endedAt: "2026-10-26T00:00:01Z" })
    f.emit(state.session.id)
    assert.equal((await f.list())[0]!.lastRun!.turnId, id)
  }
  await interrupt("30")
  await f.scheduler.flushHostedReports(async () => {
    await interrupt("31")
    return { delivered: true }
  })
  assert.equal((await f.list())[0]!.lastRun!.reportDelivery, "pending")
  const posts: unknown[] = []
  await f.scheduler.flushHostedReports(async (_, value) => { posts.push(value); return { delivered: true } })
  assert.partialDeepStrictEqual(posts[0], { runId: run.id, facts: { turnId: "31", state: "interrupted" } })
  assert.equal((await f.list())[0]!.lastRun!.reportDelivery, "delivered")
})

test("every dispatch revalidates Team membership and failures are not retried", async t => {
  const f = await fixture(t)
  await f.create()
  f.revoke()
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  await f.scheduler.tick()
  const task = (await f.list())[0]!
  assert.equal(task.lastRun?.state, "failed")
  assert.match(task.lastRun!.error!, /membership/u)
  assert.equal(task.nextRunAt, "2026-10-26T00:10:00.000Z")
  assert.equal(f.calls.length, 0)
  assert.equal(f.authorizations.length, 1)
})

test("restart records missed deadlines outside grace and never replays a claimed dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create()
  await f.scheduler.close()
  const path = join(f.directory, "scheduled-tasks.json")
  const saved = JSON.parse(await readFile(path, "utf8"))
  saved.tasks[0].runs = [{ id: "interrupted-run", state: "claimed", scheduledFor: task.nextRunAt, startedAt: task.nextRunAt, createOperationId: "create-op", inputOperationId: "input-op" }]
  await writeFile(path, JSON.stringify(saved))
  f.setTime("2026-10-27T00:00:00Z")
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  await reopened.tick()
  const result = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(result[0]!.runs[0]!.state, "skipped")
  assert.match(result[0]!.runs[0]!.error!, /Missed schedule deadline/u)
  assert.equal(result[0]!.runs[0]!.scheduledFor, task.nextRunAt)
  assert.equal(result[0]!.runs.find(run => run.id === "interrupted-run")?.state, "interrupted")
  assert.equal(result[0]!.nextRunAt, "2026-10-27T00:05:00.000Z")
  assert.equal(f.calls.length, 0)
})

test("restart inside misfire grace keeps the due run and dispatches it once", async t => {
  const f = await fixture(t)
  const task = await f.create()
  await f.scheduler.close()
  f.setTime("2026-10-26T00:07:00Z")
  const reopened = new ScheduledTasks(f.directory, { ...f.dependencies, misfireGraceMs: 5 * 60_000 })
  t.after(() => reopened.close())
  await reopened.init()
  const before = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(before[0]!.nextRunAt, task.nextRunAt)
  assert.equal(before[0]!.runs.length, 0)
  await reopened.tick()
  const after = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(after[0]!.lastRun?.state, "running")
  assert.equal(after[0]!.lastRun?.scheduledFor, task.nextRunAt)
  assert.equal(after[0]!.nextRunAt, "2026-10-26T00:12:00.000Z")
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 1)
})

test("sleep-wake past misfire grace records a missed run instead of bursting late work", async t => {
  const f = await fixture(t)
  const task = await f.create()
  f.setTime("2026-10-26T01:00:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.lastRun?.state, "skipped")
  assert.match(listed[0]!.lastRun!.error!, /Missed schedule deadline/u)
  assert.equal(listed[0]!.lastRun?.scheduledFor, task.nextRunAt)
  assert.equal(listed[0]!.nextRunAt, "2026-10-26T01:05:00.000Z")
  assert.equal(f.calls.length, 0)
})

test("sleep-wake inside misfire grace still dispatches the due occurrence", async t => {
  const f = await fixture(t)
  const task = await f.create()
  f.setTime("2026-10-26T00:08:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.lastRun?.state, "running")
  assert.equal(listed[0]!.lastRun?.scheduledFor, task.nextRunAt)
  assert.equal(listed[0]!.nextRunAt, "2026-10-26T00:13:00.000Z")
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 1)
})

test("directory schedules skip when another busy directory Session holds the Workspace", async t => {
  const f = await fixture(t)
  const busy = snapshot("busy-dir")
  busy.turns.push({
    id: "turn-busy", sessionId: "busy-dir", initialInputId: "user-1", dispatchCommandId: "1",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.snapshots.set("busy-dir", busy)
  const task = await f.create({ trigger: { kind: "manual" } })
  const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(skipped.state, "skipped")
  assert.match(skipped.error!, /already has active directory Session\(s\): busy-dir/u)
  assert.equal(f.calls.length, 0)

  busy.turns[0]!.state = "completed"
  busy.turns[0]!.endedAt = "2026-10-26T00:01:00Z"
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(run.state, "running", run.error)
  assert.equal(f.calls[0]!.method, "_deskfleet/session/create")
  assert.equal(f.calls[0]!.params.context, "directory")
})

test("directory schedules skip when a sibling schedule already claimed the Workspace", async t => {
  const f = await fixture(t)
  const first = await f.create({ title: "First", trigger: { kind: "manual" } })
  const second = await f.create({ title: "Second", trigger: { kind: "manual" } })
  let releaseCreate!: () => void
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
  const agents = f.dependencies.agents as {
    handle: (method: string, params: Record<string, unknown>, actor: AgentActor) => Promise<unknown>
  }
  const originalHandle = agents.handle.bind(agents)
  agents.handle = async (method, params, handleActor) => {
    if (method === "_deskfleet/session/create") await createGate
    return originalHandle(method, params, handleActor)
  }
  const firstRun = f.scheduler.handle("scheduleRun", { scheduleId: first.id }, actor) as Promise<ScheduleRun>
  await until(async () => {
    const listed = await f.list()
    return listed.find(task => task.id === first.id)?.runs.some(run => run.state === "claimed") === true
  }, "first schedule claim")
  const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: second.id }, actor) as ScheduleRun
  assert.equal(skipped.state, "skipped")
  assert.match(skipped.error!, /already has active directory Session\(s\)/u)
  releaseCreate()
  const finished = await firstRun
  assert.equal(finished.state, "running", finished.error)
})

test("sibling idle running runs do not block later directory schedules", async t => {
  const f = await fixture(t)
  const first = await f.create({ title: "First", trigger: { kind: "manual" } })
  const second = await f.create({ title: "Second", trigger: { kind: "manual" } })
  const firstRun = await f.scheduler.handle("scheduleRun", { scheduleId: first.id }, actor) as ScheduleRun
  assert.equal(firstRun.state, "running")
  // Clear pending work so the Session is idle while the schedule run is still "running".
  const state = f.snapshots.get(firstRun.sessionId!)!
  state.inputs[0]!.state = "delivered"
  assert.equal(state.turns.length, 0)
  const secondRun = await f.scheduler.handle("scheduleRun", { scheduleId: second.id }, actor) as ScheduleRun
  assert.equal(secondRun.state, "running", secondRun.error)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 2)
})

test("due tick runs directory siblings one at a time so a finished Session clears before the next claim", async t => {
  const f = await fixture(t)
  const agents = f.dependencies.agents as {
    handle: (method: string, params: Record<string, unknown>, actor: AgentActor) => Promise<unknown>
  }
  const originalHandle = agents.handle.bind(agents)
  agents.handle = async (method, params, handleActor) => {
    const result = await originalHandle(method, params, handleActor)
    if (method === "_deskfleet/input/submit") {
      const state = f.snapshots.get(params.sessionId as string)!
      state.inputs.at(-1)!.state = "delivered"
    }
    return result
  }
  await f.create({ title: "First" })
  await f.create({ title: "Second" })
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  const first = listed.find(task => task.title === "First")!
  const second = listed.find(task => task.title === "Second")!
  assert.equal(first.lastRun?.state, "running", first.lastRun?.error)
  assert.equal(second.lastRun?.state, "running", second.lastRun?.error)
  assert.notEqual(first.lastRun?.sessionId, second.lastRun?.sessionId)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 2)
})

test("due tick defers a sibling while an active directory turn holds the Workspace, then retries after start()", async t => {
  const f = await fixture(t)
  let releaseTurn!: () => void
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve })
  let gatedFirstTurn = false
  const agents = f.dependencies.agents as {
    handle: (method: string, params: Record<string, unknown>, actor: AgentActor) => Promise<unknown>
  }
  const originalHandle = agents.handle.bind(agents)
  agents.handle = async (method, params, handleActor) => {
    const result = await originalHandle(method, params, handleActor)
    if (method === "_deskfleet/input/submit") {
      const state = f.snapshots.get(params.sessionId as string)!
      const submitted = state.inputs.at(-1)!
      submitted.state = "delivered"
      if (!gatedFirstTurn) {
        gatedFirstTurn = true
        state.turns.push({
          id: "turn-active", sessionId: state.session.id, initialInputId: submitted.id,
          dispatchCommandId: "1", runGeneration: 1, state: "running", startedAt: "2026-10-26T00:05:00Z",
        })
        void turnGate.then(() => {
          const turn = state.turns[0]!
          turn.state = "completed"
          turn.endedAt = "2026-10-26T00:05:01Z"
          f.emit(state.session.id)
        })
      }
    }
    return result
  }
  await f.create({ title: "First" })
  await f.create({ title: "Second" })
  f.setTime("2026-10-26T00:05:00Z")
  f.scheduler.start()
  await until(async () => {
    const listed = await f.list()
    return listed.find(task => task.title === "First")?.lastRun?.state === "running"
  }, "first schedule running")
  assert.equal((await f.list()).find(task => task.title === "Second")?.runs.length ?? 0, 0)
  releaseTurn()
  await until(async () => {
    const listed = await f.list()
    return listed.find(task => task.title === "Second")?.lastRun?.state === "running"
  }, "second schedule after turn clear")
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 2)
})

test("restart preserves a directory deferredHold past misfire grace", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const due = task.nextRunAt!
  await f.scheduler.close()
  const path = join(f.directory, "scheduled-tasks.json")
  const saved = JSON.parse(await readFile(path, "utf8"))
  saved.tasks[0].deferredHold = due
  await writeFile(path, JSON.stringify(saved))
  f.setTime("2026-10-26T00:20:00Z")
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const listed = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(listed[0]!.runs.length, 0)
  assert.equal(listed[0]!.nextRunAt, due)
})

test("retargeting clears deferredHold so a past-grace due is recorded as missed", async t => {
  const f = await fixture(t)
  execFileSync("git", ["-C", f.directory, "init", "-b", "main"])
  execFileSync("git", ["-C", f.directory, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "fixture", "--allow-empty", "--no-gpg-sign"])
  const busy = snapshot("busy-retarget")
  busy.turns.push({
    id: "turn-retarget", sessionId: "busy-retarget", initialInputId: "user-1", dispatchCommandId: "1",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.snapshots.set("busy-retarget", busy)
  const task = await f.create()
  const due = task.nextRunAt!
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  assert.equal((await f.list())[0]!.nextRunAt, due)
  await f.scheduler.handle("scheduleUpdate", {
    scheduleId: task.id,
    changes: { target: { kind: "new", provider: "codex", context: "worktree", baseBranch: "main" } },
  }, actor)
  f.setTime("2026-10-26T00:20:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  assert.ok(listed[0]!.runs.some(run => run.state === "skipped" && run.error?.includes("Missed schedule deadline")))
  assert.notEqual(listed[0]!.nextRunAt, due)
})

test("directory configuration edits keep a matching deferredHold past grace", async t => {
  const f = await fixture(t)
  const busy = snapshot("busy-config-hold")
  busy.turns.push({
    id: "turn-config-hold", sessionId: "busy-config-hold", initialInputId: "user-1", dispatchCommandId: "1",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.snapshots.set("busy-config-hold", busy)
  const task = await f.create()
  const due = task.nextRunAt!
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  await f.scheduler.handle("scheduleUpdate", {
    scheduleId: task.id,
    changes: {
      target: {
        kind: "new", provider: "codex", context: "directory",
        configuration: { model: "model-b", mode: "readonly", configValues: { "fast-mode": true } },
      },
    },
  }, actor)
  f.setTime("2026-10-26T00:20:00Z")
  await f.scheduler.tick()
  const stillHeld = await f.list()
  assert.equal(stillHeld[0]!.nextRunAt, due)
  assert.ok(!stillHeld[0]!.runs.some(run => run.error?.includes("Missed schedule deadline")))
  busy.turns[0]!.state = "completed"
  busy.turns[0]!.endedAt = "2026-10-26T00:20:00Z"
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.lastRun?.state, "running", listed[0]!.lastRun?.error)
  assert.equal(listed[0]!.lastRun?.scheduledFor, due)
})

test("restart drops deferredHold that no longer targets a directory Session", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const due = task.nextRunAt!
  await f.scheduler.close()
  const path = join(f.directory, "scheduled-tasks.json")
  const saved = JSON.parse(await readFile(path, "utf8"))
  saved.tasks[0].deferredHold = due
  saved.tasks[0].target = { kind: "new", provider: "codex", context: "worktree", baseBranch: "main" }
  await writeFile(path, JSON.stringify(saved))
  f.setTime("2026-10-26T00:20:00Z")
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const listed = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.ok(listed[0]!.runs.some(run => run.state === "skipped" && run.error?.includes("Missed schedule deadline")))
  assert.notEqual(listed[0]!.nextRunAt, due)
})

test("manual directory conflict skip keeps an automatic deferredHold on the same nextRunAt", async t => {
  const f = await fixture(t)
  const busy = snapshot("busy-manual-hold")
  busy.turns.push({
    id: "turn-manual-hold", sessionId: "busy-manual-hold", initialInputId: "user-1", dispatchCommandId: "1",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.snapshots.set("busy-manual-hold", busy)
  const task = await f.create()
  const due = task.nextRunAt!
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  assert.equal((await f.list())[0]!.nextRunAt, due)
  const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(skipped.state, "skipped")
  f.setTime("2026-10-26T00:20:00Z")
  await f.scheduler.tick()
  const stillHeld = await f.list()
  assert.equal(stillHeld[0]!.nextRunAt, due)
  assert.ok(!stillHeld[0]!.runs.some(run => run.error?.includes("Missed schedule deadline")))
  // The same hold must survive a manual claim that only loses the reservation after authorization.
  f.snapshots.delete(busy.session.id)
  f.dependencies.authorize = async actor => {
    f.snapshots.set(busy.session.id, busy)
    return actor
  }
  const late = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(late.state, "skipped")
  assert.match(late.error!, /busy-manual-hold/)
  busy.turns[0]!.state = "completed"
  busy.turns[0]!.endedAt = "2026-10-26T00:20:00Z"
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.lastRun?.state, "running", listed[0]!.lastRun?.error)
  assert.equal(listed[0]!.lastRun?.scheduledFor, due)
})

test("late automatic directory race marks the claim skipped and restores nextRunAt", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const due = task.nextRunAt!
  let lists = 0
  const journal = f.dependencies.agents.journal as {
    list: () => Promise<AgentSnapshot["session"][]>
  }
  const originalList = journal.list.bind(journal)
  journal.list = async () => {
    lists++
    if (lists >= 2) {
      const busy = snapshot("busy-auto-late")
      busy.turns.push({
        id: "turn-auto-late", sessionId: "busy-auto-late", initialInputId: "user-1", dispatchCommandId: "1",
        runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
      })
      f.snapshots.set("busy-auto-late", busy)
    }
    return originalList()
  }
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.nextRunAt, due)
  assert.equal(listed[0]!.lastRun?.state, "skipped")
  assert.match(listed[0]!.lastRun!.error!, /already has active directory Session\(s\): busy-auto-late/u)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 0)
})

test("a late directory conflict preserves a trigger edit made during dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create()
  f.dependencies.authorize = async actor => {
    await f.scheduler.handle("scheduleUpdate", {
      scheduleId: task.id, changes: { trigger: { kind: "interval", minutes: 30 } },
    }, actor)
    const busy = snapshot("late-holder")
    busy.turns.push({
      id: "turn", sessionId: busy.session.id, initialInputId: "user-1", dispatchCommandId: "1",
      runGeneration: 1, state: "running", startedAt: "2026-10-26T00:05:00Z",
    })
    f.snapshots.set(busy.session.id, busy)
    return actor
  }
  f.setTime(task.nextRunAt!)
  await f.scheduler.tick()
  const [edited] = await f.list()
  assert.equal(edited!.lastRun?.state, "skipped")
  assert.equal(edited!.nextRunAt, "2026-10-26T00:35:00.000Z")
})

test("due tick defers directory work while another Session is busy without consuming nextRunAt", async t => {
  const f = await fixture(t)
  const busy = snapshot("busy-ext")
  busy.turns.push({
    id: "turn-ext", sessionId: "busy-ext", initialInputId: "user-1", dispatchCommandId: "1",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.snapshots.set("busy-ext", busy)
  const task = await f.create()
  const due = task.nextRunAt!
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  const blocked = await f.list()
  assert.equal(blocked[0]!.runs.length, 0)
  assert.equal(blocked[0]!.nextRunAt, due)
  // Past grace while still deferred must not record a missed run.
  f.setTime("2026-10-26T00:20:00Z")
  await f.scheduler.tick()
  const stillDeferred = await f.list()
  assert.equal(stillDeferred[0]!.runs.length, 0)
  assert.equal(stillDeferred[0]!.nextRunAt, due)
  busy.turns[0]!.state = "completed"
  busy.turns[0]!.endedAt = "2026-10-26T00:20:00Z"
  await f.scheduler.tick()
  const listed = await f.list()
  assert.equal(listed[0]!.lastRun?.state, "running", listed[0]!.lastRun?.error)
  assert.equal(listed[0]!.lastRun?.scheduledFor, due)
  assert.ok(!listed[0]!.runs.some(run => run.error?.includes("Missed schedule deadline")))
})

test("due tick freezes misfire grace at observation time across serial dispatch", async t => {
  const f = await fixture(t)
  const agents = f.dependencies.agents as {
    handle: (method: string, params: Record<string, unknown>, actor: AgentActor) => Promise<unknown>
  }
  const originalHandle = agents.handle.bind(agents)
  let creates = 0
  agents.handle = async (method, params, handleActor) => {
    const result = await originalHandle(method, params, handleActor)
    if (method === "_deskfleet/session/create") {
      creates += 1
      if (creates === 1) f.setTime("2026-10-26T00:15:00Z")
    }
    if (method === "_deskfleet/input/submit") {
      const state = f.snapshots.get(params.sessionId as string)!
      state.inputs.at(-1)!.state = "delivered"
    }
    return result
  }
  await f.create({ title: "First" })
  await f.create({ title: "Second" })
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  const listed = await f.list()
  const first = listed.find(task => task.title === "First")!
  const second = listed.find(task => task.title === "Second")!
  assert.equal(first.lastRun?.state, "running", first.lastRun?.error)
  assert.equal(second.lastRun?.state, "running", second.lastRun?.error)
  assert.ok(!second.lastRun?.error?.includes("Missed schedule deadline"))
  assert.equal(creates, 2)
})

test("re-entrant tick while a pass is active waits for that pass and does not skip later siblings", async t => {
  const f = await fixture(t)
  let releaseCreate!: () => void
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
  const agents = f.dependencies.agents as {
    handle: (method: string, params: Record<string, unknown>, actor: AgentActor) => Promise<unknown>
  }
  const originalHandle = agents.handle.bind(agents)
  agents.handle = async (method, params, handleActor) => {
    if (method === "_deskfleet/session/create") await createGate
    const result = await originalHandle(method, params, handleActor)
    if (method === "_deskfleet/input/submit") {
      const state = f.snapshots.get(params.sessionId as string)!
      state.inputs.at(-1)!.state = "delivered"
    }
    return result
  }
  await f.create({ title: "First" })
  await f.create({ title: "Second" })
  f.setTime("2026-10-26T00:05:00Z")
  const pass = f.scheduler.tick()
  await until(async () => {
    const listed = await f.list()
    return listed.find(task => task.title === "First")?.runs.some(run => run.state === "claimed") === true
  }, "first schedule claim")
  const overlapping = f.scheduler.tick()
  releaseCreate()
  await Promise.all([pass, overlapping])
  const listed = await f.list()
  const first = listed.find(task => task.title === "First")!
  const second = listed.find(task => task.title === "Second")!
  assert.equal(first.lastRun?.state, "running", first.lastRun?.error)
  assert.equal(second.lastRun?.state, "running", second.lastRun?.error)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 2)
})

test("late directory conflict after claim skips instead of failing the run", async t => {
  const f = await fixture(t)
  const task = await f.create({ trigger: { kind: "manual" } })
  let lists = 0
  const journal = f.dependencies.agents.journal as {
    list: () => Promise<AgentSnapshot["session"][]>
  }
  const originalList = journal.list.bind(journal)
  journal.list = async () => {
    lists++
    if (lists >= 2) {
      const busy = snapshot("busy-late")
      busy.turns.push({
        id: "turn-late", sessionId: "busy-late", initialInputId: "user-1", dispatchCommandId: "1",
        runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
      })
      f.snapshots.set("busy-late", busy)
    }
    return originalList()
  }
  const skipped = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(skipped.state, "skipped", skipped.error)
  assert.match(skipped.error!, /already has active directory Session\(s\): busy-late/u)
  assert.equal(f.calls.filter(call => call.method === "_deskfleet/session/create").length, 0)
})

test("missed-deadline history rotation retains overlap anchors", async t => {
  const f = await fixture(t)
  await f.create()
  await f.scheduler.close()
  const path = join(f.directory, "scheduled-tasks.json")
  const saved = JSON.parse(await readFile(path, "utf8"))
  const filler = Array.from({ length: 50 }, (_, index) => ({
    id: `old-${index}`,
    createOperationId: `create-${index}`,
    inputOperationId: `input-${index}`,
    ownerUserId: "user-1",
    state: "completed",
    scheduledFor: `2026-10-25T00:${String(index).padStart(2, "0")}:00.000Z`,
    startedAt: `2026-10-25T00:${String(index).padStart(2, "0")}:00.000Z`,
    finishedAt: `2026-10-25T00:${String(index).padStart(2, "0")}:01.000Z`,
    sessionId: "1",
    inputId: `old-input-${index}`,
  }))
  saved.tasks[0].runs = [
    ...filler,
    {
      id: "keep-claimed",
      createOperationId: "create-keep",
      inputOperationId: "input-keep",
      ownerUserId: "user-1",
      state: "claimed",
      scheduledFor: "2026-10-25T01:00:00.000Z",
      startedAt: "2026-10-25T01:00:00.000Z",
    },
  ]
  await writeFile(path, JSON.stringify(saved))
  f.setTime("2026-10-27T00:00:00Z")
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const listed = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(listed[0]!.runs[0]!.state, "skipped")
  assert.match(listed[0]!.runs[0]!.error!, /Missed schedule deadline/u)
  assert.ok(listed[0]!.runs.some(run => run.id === "keep-claimed"), "overlap claim must survive missed-run rotation")
})

test("changing configuration with cancelPrevious retires the previous target run", async t => {
  const f = await fixture(t)
  const task = await f.create({ trigger: { kind: "manual" } })
  const first = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(first.state, "running")
  const state = f.snapshots.get(first.sessionId!)!
  state.inputs[0]!.state = "dispatching"
  state.inputs[0]!.turnId = "31"
  state.turns.push({
    id: "31", sessionId: first.sessionId!, initialInputId: first.inputId!, dispatchCommandId: "20",
    runGeneration: 1, state: "running", startedAt: "2026-10-26T00:00:00Z",
  })
  f.emit(first.sessionId!)
  await f.scheduler.handle("scheduleUpdate", {
    scheduleId: task.id,
    changes: {
      target: {
        kind: "new",
        provider: "codex",
        context: "directory",
        configuration: { model: "model-b", mode: "agent", configValues: { "fast-mode": true, collaboration_mode: "plan" } },
      },
    },
    cancelPrevious: true,
  }, actor)
  assert.equal(state.turns[0]!.state, "cancelling")
  assert.equal(f.calls.some(call => call.method === "_deskfleet/turn/cancel"), true)
})

test("targets are scoped to an immutable Workspace and latest author owns future runs", async t => {
  const f = await fixture(t)
  await assert.rejects(f.create({ target: { kind: "existing", sessionId: "2" } }), /selected Workspace/u)
  const task = await f.create({ target: { kind: "existing", sessionId: "1" } })
  await assert.rejects(f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { workspaceId: "2" } }, actor), /cannot be changed/u)
  const editor: AgentActor = { kind: "user", userId: "user-2", deviceId: "login-2" }
  await f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { title: "New title" } }, editor)
  f.setTime("2026-10-26T00:05:00Z")
  await f.scheduler.tick()
  assert.deepEqual(f.authorizations, [editor])
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0]!.method, "_deskfleet/input/submit")
  assert.equal(f.calls[0]!.params.sessionId, "1")
})

test("restart recovers a committed input receipt without resubmitting it", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  await f.scheduler.close()
  const path = join(f.directory, "scheduled-tasks.json")
  const saved = JSON.parse(await readFile(path, "utf8"))
  const pending = saved.tasks[0].runs[0]
  pending.state = "claimed"
  delete pending.inputId
  f.commands.set(pending.inputOperationId, { result: { sessionId: run.sessionId, inputId: run.inputId } } as AgentCommand)
  await writeFile(path, JSON.stringify(saved))
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const recovered = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(recovered[0]!.lastRun?.inputId, run.inputId)
  assert.equal(recovered[0]!.lastRun?.state, "running")
  const next = await reopened.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "skipped")
  assert.equal(f.calls.length, 2)
})

test("provider startup failure is visible while its pending input prevents duplicate dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const value = f.snapshots.get(run.sessionId!)!
  value.runs.push({ sessionId: run.sessionId!, generation: 1, state: "failed", startedAt: "2026-10-26T00:00:00Z", error: "Provider credentials expired" })
  f.emit(run.sessionId!)
  assert.equal((await f.list())[0]!.lastRun?.state, "failed")
  assert.match((await f.list())[0]!.lastRun!.error!, /credentials/u)
  const next = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "skipped")
  assert.equal(f.calls.length, 2)
})

test("a lost input submission response recovers its receipt and prevents overlapping dispatch", async t => {
  const f = await fixture(t)
  const task = await f.create({ target: { kind: "existing", sessionId: "1" } })
  f.loseSubmissionResponse()
  const accepted = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(accepted.state, "running")
  assert.equal(accepted.inputId, "10")
  const next = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(next.state, "skipped")
  assert.equal(f.calls.length, 1)
})

test("pause persists and manual runs use the requesting actor", async t => {
  const f = await fixture(t)
  const task = await f.create()
  await f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { enabled: false } }, actor)
  f.setTime("2026-10-26T02:00:00Z")
  await f.scheduler.tick()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.list())[0]!.nextRunAt, undefined)
  const caller: AgentActor = { kind: "user", userId: "user-3", deviceId: "login-3" }
  await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, caller)
  assert.deepEqual(f.authorizations, [caller])
  await f.scheduler.handle("scheduleDelete", { scheduleId: task.id }, actor)
  assert.deepEqual(await f.list(), [])
  assert.equal(f.snapshots.size, 3, "Deleting a schedule preserves its Sessions")
})

test("YOLO schedules create Sessions with auto-approve and clear via explicit false", async t => {
  const f = await fixture(t)
  const task = await f.create({ yolo: true, trigger: { kind: "manual" } })
  assert.equal(task.yolo, true)
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(run.state, "running")
  assert.equal(f.calls[0]!.method, "_deskfleet/session/create")
  assert.equal(f.calls[0]!.params.yolo, true)
  assert.equal(f.snapshots.get(run.sessionId!)!.session.yolo, true)
  const cleared = await f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { yolo: false } }, actor) as ScheduledTask
  assert.equal(cleared.yolo, undefined)
  const paused = await f.scheduler.handle("scheduleUpdate", { scheduleId: task.id, changes: { enabled: false } }, actor) as ScheduledTask
  assert.equal(paused.yolo, undefined, "Partial updates without yolo keep the cleared state")
})

test("YOLO on an existing Session target enables Session YOLO before submit", async t => {
  const f = await fixture(t)
  const task = await f.create({ yolo: true, target: { kind: "existing", sessionId: "1" }, trigger: { kind: "manual" } })
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(run.state, "running")
  assert.equal(f.calls[0]!.method, "_deskfleet/session/yolo")
  assert.equal(f.calls[0]!.params.sessionId, "1")
  assert.equal(f.calls[0]!.params.enabled, true)
  assert.equal(f.calls[1]!.method, "_deskfleet/input/submit")
  assert.equal(f.snapshots.get("1")!.session.yolo, true)
})

test("legacy scheduled-tasks.json without yolo keeps manual approval on dispatch", async t => {
  const f = await fixture(t)
  const legacy = {
    tasks: [{
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      title: "Legacy review",
      prompt: "Review without YOLO",
      workspaceId: "1",
      enabled: true,
      target: { kind: "new", provider: "codex", context: "directory" },
      trigger: { kind: "manual" },
      actor,
      createdAt: "2026-10-26T00:00:00.000Z",
      updatedAt: "2026-10-26T00:00:00.000Z",
      runs: [],
    }],
  }
  await writeFile(join(f.directory, "scheduled-tasks.json"), JSON.stringify(legacy))
  const reopened = new ScheduledTasks(f.directory, f.dependencies)
  t.after(() => reopened.close())
  await reopened.init()
  const listed = await reopened.handle("scheduleList", {}, actor) as ScheduledTask[]
  assert.equal(listed.length, 1)
  assert.equal(listed[0]!.yolo, undefined)
  const run = await reopened.handle("scheduleRun", { scheduleId: listed[0]!.id }, actor) as ScheduleRun
  assert.equal(run.state, "running")
  assert.equal(f.calls[0]!.method, "_deskfleet/session/create")
  assert.equal(f.calls[0]!.params.yolo, false)
  assert.equal(f.snapshots.get(run.sessionId!)!.session.yolo, undefined)
  const saved = JSON.parse(await readFile(join(f.directory, "scheduled-tasks.json"), "utf8")) as { tasks: ScheduledTask[] }
  assert.equal("yolo" in saved.tasks[0]!, false)
})

test("create omits YOLO by default and unknown clients can still send the optional flag", async t => {
  const f = await fixture(t)
  const plain = await f.create({ trigger: { kind: "manual" } })
  assert.equal(plain.yolo, undefined)
  const raw = JSON.parse(await readFile(join(f.directory, "scheduled-tasks.json"), "utf8")) as { tasks: Array<Record<string, unknown>> }
  assert.equal("yolo" in raw.tasks[0]!, false)
  const accepted = await f.scheduler.handle("scheduleCreate", {
    schedule: { ...input, yolo: true, trigger: { kind: "manual" }, title: "YOLO from newer client" },
  }, actor) as ScheduledTask
  assert.equal(accepted.yolo, true)
})

test("an uncertain input only blocks while its associated turn is still active", async t => {
  const f = await fixture(t)
  const task = await f.create({ target: { kind: "existing", sessionId: "1" }, trigger: { kind: "manual" } })
  const first = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get("1")!
  state.inputs[0]!.state = "uncertain"
  state.inputs[0]!.turnId = "30"
  state.turns.push({ id: "30", sessionId: "1", initialInputId: first.inputId!, dispatchCommandId: "20", runGeneration: 1,
    state: "running", startedAt: "2026-10-26T00:00:00Z" })
  f.emit("1")
  assert.equal((await f.list())[0]!.lastRun?.turnId, "30")
  const whileRunning = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(whileRunning.state, "skipped")

  state.turns[0]!.state = "interrupted"
  state.turns[0]!.endedAt = "2026-10-26T00:01:00Z"
  f.emit("1")
  const afterInterrupt = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(afterInterrupt.state, "running")
  assert.notEqual(afterInterrupt.inputId, first.inputId)
})

test("switching targets retires pending scheduled inputs, cancels only scheduled turns on request, and unblocks the new target", async t => {
  const f = await fixture(t)
  f.snapshots.set("3", snapshot("3", "1"))
  f.snapshots.set("4", snapshot("4", "1"))

  // 1. Unrelated active user turn + queued pending scheduled input: withdraws scheduled input, never touches user turn.
  const s1 = f.snapshots.get("1")!
  s1.turns.push({ id: "90", sessionId: "1", initialInputId: "user-msg", dispatchCommandId: "99", runGeneration: 1,
    state: "running", startedAt: "2026-10-26T00:00:00Z" })
  const task = await f.create({ target: { kind: "existing", sessionId: "1" }, trigger: { kind: "manual" } })
  const queuedRun = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(queuedRun.turnId, undefined)
  await f.scheduler.handle("scheduleUpdate", {
    scheduleId: task.id, changes: { target: { kind: "existing", sessionId: "3" } }, cancelPrevious: true,
  }, actor)
  assert.equal(s1.inputs.find(item => item.id === queuedRun.inputId)?.state, "withdrawn")
  assert.equal(s1.turns[0]!.state, "running", "Unrelated user turn must not be cancelled")
  assert.equal(f.calls.some(call => call.method === "_deskfleet/turn/cancel"), false)

  // 2. Active scheduled turn on Session 3: switching to Session 4 with cancelPrevious cancels that turn and dispatches cleanly.
  const activeRun = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(activeRun.state, "running")
  const s3 = f.snapshots.get("3")!
  s3.inputs[0]!.state = "dispatching"
  s3.inputs[0]!.turnId = "31"
  s3.turns.push({ id: "31", sessionId: "3", initialInputId: activeRun.inputId!, dispatchCommandId: "20", runGeneration: 1,
    state: "running", startedAt: "2026-10-26T00:02:00Z" })
  f.emit("3")
  assert.equal((await f.list())[0]!.lastRun?.turnId, "31")
  await f.scheduler.handle("scheduleUpdate", {
    scheduleId: task.id, changes: { target: { kind: "existing", sessionId: "4" } }, cancelPrevious: true,
  }, actor)
  assert.equal(s3.turns[0]!.state, "cancelling")
  const nextRun = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  assert.equal(nextRun.state, "running")
  assert.equal(nextRun.sessionId, "4")
})

test("completed new-Session runs auto-archive when the worktree is clean unless opted out", async t => {
  const f = await fixture(t)
  const task = await f.create()
  assert.equal(task.archiveCompleted, undefined)
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  state.inputs[0]!.state = "delivered"
  state.inputs[0]!.turnId = "30"
  state.turns.push({
    id: "30", sessionId: state.session.id, initialInputId: run.inputId!, dispatchCommandId: "20",
    runGeneration: 1, state: "completed", startedAt: run.startedAt, endedAt: run.startedAt,
  })
  f.emit(state.session.id)
  await waitUntil(() => state.session.archiveState === "archived")
  assert.equal(state.session.archiveState, "archived")
  assert.ok(f.calls.some(call => call.method === "_deskfleet/session/archive" && call.params.sessionId === state.session.id))

  const kept = await f.create({ title: "Keep open", archiveCompleted: false })
  assert.equal(kept.archiveCompleted, false)
  const keptRun = await f.scheduler.handle("scheduleRun", { scheduleId: kept.id }, actor) as ScheduleRun
  const keptState = f.snapshots.get(keptRun.sessionId!)!
  keptState.inputs[0]!.state = "delivered"
  keptState.inputs[0]!.turnId = "40"
  keptState.turns.push({
    id: "40", sessionId: keptState.session.id, initialInputId: keptRun.inputId!, dispatchCommandId: "20",
    runGeneration: 1, state: "completed", startedAt: keptRun.startedAt, endedAt: keptRun.startedAt,
  })
  f.emit(keptState.session.id)
  await waitUntil(() => f.calls.some(call => call.method === "_deskfleet/session/archive" && call.params.sessionId === keptState.session.id), 200)
  assert.equal(keptState.session.archiveState, "active")

  const reenabled = await f.scheduler.handle("scheduleUpdate", {
    scheduleId: kept.id, changes: { archiveCompleted: true },
  }, actor) as ScheduledTask
  assert.equal(reenabled.archiveCompleted, undefined)
  assert.equal((await f.list()).find(item => item.id === kept.id)?.archiveCompleted, undefined)
})

test("auto-archive waits for later Session follow-up activity", async t => {
  const f = await fixture(t)
  const task = await f.create()
  const run = await f.scheduler.handle("scheduleRun", { scheduleId: task.id }, actor) as ScheduleRun
  const state = f.snapshots.get(run.sessionId!)!
  state.inputs[0]!.state = "delivered"
  state.inputs[0]!.turnId = "30"
  state.turns.push({
    id: "30", sessionId: state.session.id, initialInputId: run.inputId!, dispatchCommandId: "20",
    runGeneration: 1, state: "completed", startedAt: run.startedAt, endedAt: run.startedAt,
  })
  state.inputs.push({
    id: "99", sessionId: state.session.id, submissionCommandId: "21", author: actor,
    content: [{ type: "text", text: "follow up" }] as never, acceptedSeq: "2", state: "pending",
    requestedDelivery: "backlog", createdAt: run.startedAt,
  })
  f.emit(state.session.id)
  await waitUntil(() => f.calls.some(call => call.method === "_deskfleet/session/archive" && call.params.sessionId === state.session.id), 200)
  assert.equal(state.session.archiveState, "active")
  assert.ok(!f.calls.some(call => call.method === "_deskfleet/session/archive" && call.params.sessionId === state.session.id))

  state.inputs[1]!.state = "delivered"
  state.inputs[1]!.turnId = "31"
  state.turns.push({
    id: "31", sessionId: state.session.id, initialInputId: "99", dispatchCommandId: "21",
    runGeneration: 1, state: "completed", startedAt: run.startedAt, endedAt: run.startedAt,
  })
  f.emit(state.session.id)
  await waitUntil(() => state.session.archiveState === "archived")
  assert.equal(state.session.archiveState, "archived")
  // Wait for durable autoArchived before restore; otherwise the restore emit can
  // race #markAutoArchived and start another archive. The flag is internal-only
  // (stripped by scheduleList), so read the on-disk catalog.
  await waitUntil(async () => {
    const saved = JSON.parse(await readFile(join(f.directory, "scheduled-tasks.json"), "utf8")) as {
      tasks: Array<{ id: string; runs: Array<{ id: string; autoArchived?: true }> }>
    }
    return saved.tasks.find(item => item.id === task.id)?.runs.find(item => item.id === run.id)?.autoArchived === true
  })

  const archivesBeforeRestore = f.calls.filter(call =>
    call.method === "_deskfleet/session/archive" && call.params.sessionId === state.session.id).length
  state.session = { ...state.session, archiveState: "active" }
  f.emit(state.session.id)
  // Give concurrent archive attempts time to misfire; they must not undo the restore.
  await delay(250)
  assert.equal(state.session.archiveState, "active", "restore must not be undone by scheduled auto-archive")
  assert.equal(
    f.calls.filter(call => call.method === "_deskfleet/session/archive" && call.params.sessionId === state.session.id).length,
    archivesBeforeRestore,
    "restore must not start another scheduled auto-archive",
  )
})
