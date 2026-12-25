import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AccountState, AgentSessionSummary, CentralEvent, Machine, Team } from "./central.ts"
import type { AgentElicitation, AgentPermission, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { TaskNotificationMonitor } from "./task-notification-monitor.ts"

const timestamp = "2026-10-25T10:00:00Z"
const watchStartedAt = "2026-10-25T09:59:59Z"
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(Date.parse(watchStartedAt)) })
afterEach(() => { vi.restoreAllMocks() })
const team: Team = { id: "team", name: "Engineering", role: "member" }
const machine = (id: string): Machine => ({ id, teamId: team.id, name: id, originId: `origin-${id}`, localMachineId: "1", online: true, capabilities: {} })
function snapshot(id = "1", seq = 1): AgentSnapshot {
  return {
    session: { id, workspaceId: "1", provider: "codex", title: `Task ${id}`, context: "directory", lifecycle: "ready", archiveState: "active", lastEventSeq: String(seq), createdAt: timestamp, updatedAt: timestamp },
    turns: [], runs: [], inputs: [], permissions: [], elicitations: [],
  }
}
function turn(id: string, state: AgentTurn["state"] = "completed"): AgentTurn {
  return { id, sessionId: "1", initialInputId: "input", dispatchCommandId: "command", runGeneration: 1, state, startedAt: timestamp, endedAt: state === "completed" ? timestamp : undefined }
}
function question(id: string, state: AgentElicitation["state"] = "pending"): AgentElicitation {
  return {
    id, sessionId: "1", runGeneration: 1, state, createdAt: timestamp,
    request: { sessionId: "provider-session", mode: "form", message: "Choose an approach", requestedSchema: { type: "object", properties: {} } },
  }
}
function permission(id: string): AgentPermission {
  return { id, sessionId: "1", runGeneration: 1, state: "pending", createdAt: timestamp, request: { sessionId: "provider-session", toolCall: { toolCallId: "tool" }, options: [] } }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function setup(initial: AgentSessionSummary[] = [snapshot()]) {
  const listeners = new Set<(event: CentralEvent) => void>()
  const state = {
    account: { siteAdmin: false, serverUrl: "https://deskfleet.example", user: { id: "user", name: "Ada" } } as AccountState,
    teams: [team], machines: [machine("local"), machine("remote")],
    snapshots: new Map<string, AgentSessionSummary[]>([["local", initial], ["remote", []]]),
  }
  const source = {
    status: vi.fn(async () => structuredClone(state.account)),
    teams: vi.fn(async () => structuredClone(state.teams)),
    machines: vi.fn(async (id: string) => structuredClone(state.machines.filter(value => value.teamId === id))),
    session: vi.fn(async (_teamId: string, _machineId: string, _sessionId: string) => ({ snapshot: snapshot(), lastObservedAt: timestamp, lastEventSeq: "1" })),
    sessions: vi.fn(async (_teamId: string, id: string, sessionId?: string) => structuredClone(
      (state.snapshots.get(id) ?? []).filter(value => sessionId === undefined || value.session.id === sessionId),
    )),
    onEvent(listener: (event: CentralEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const notify = vi.fn()
  const onError = vi.fn()
  const monitor = new TaskNotificationMonitor(source, notify, onError)
  return {
    state, source, notify, onError, monitor,
    emit(event: CentralEvent) { for (const listener of listeners) listener(event) },
    async refresh(machineId = "local") {
      const count = source.sessions.mock.calls.length
      for (const listener of listeners) listener({ type: "catalogChanged", teamId: "team", machineId })
      await vi.waitFor(() => expect(source.sessions.mock.calls.length).toBeGreaterThan(count))
    },
  }
}

test("initial history is a baseline; subsequent completed turns and pending questions notify once", async () => {
  const initial = snapshot()
  initial.turns = [turn("old"), turn("running", "running")]
  initial.elicitations = [question("old-question")]
  const f = setup([initial])
  await f.monitor.start()
  expect(f.notify).not.toHaveBeenCalled()

  const updated = snapshot("1", 2)
  updated.turns = [turn("old"), turn("running")]
  updated.elicitations = [question("old-question", "resolved"), question("new-question")]
  f.state.snapshots.set("local", [updated])
  await f.refresh()
  expect(f.notify.mock.calls.map(([notice]) => notice)).toEqual([
    { kind: "taskCompleted", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1" },
    { kind: "taskNeedsInput", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1", detail: "Choose an approach" },
  ])
  await f.refresh()
  updated.session.lastEventSeq = "3"
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(2)
  f.monitor.close()
})

test("remote machines and new sessions notify without a renderer subscription", async () => {
  const f = setup()
  await f.monitor.start()
  const updated = snapshot("remote-task", 8)
  updated.turns = [turn("finished")]
  f.state.snapshots.set("remote", [updated])
  await f.refresh("remote")
  expect(f.notify).toHaveBeenCalledExactlyOnceWith({ kind: "taskCompleted", teamId: "team", machineId: "remote", sessionId: "remote-task", title: "Task remote-task" })
  f.monitor.close()
})

test("session changes read only the affected lightweight summary and retain notice deduplication", async () => {
  const f = setup([snapshot("1"), snapshot("2")])
  await f.monitor.start()
  f.source.sessions.mockClear()
  const updated: AgentSessionSummary = {
    session: snapshot("1", 2).session,
    turns: [{ id: "completed", state: "completed", endedAt: timestamp }],
    permissions: [{ id: "approval", state: "pending", createdAt: timestamp }],
    elicitations: [],
  }
  const other: AgentSessionSummary = {
    session: snapshot("2", 2).session, turns: [{ id: "other", state: "completed", endedAt: timestamp }],
    permissions: [], elicitations: [],
  }
  f.state.snapshots.set("local", [updated, other])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(2))
  expect(f.source.sessions).toHaveBeenCalledExactlyOnceWith("team", "local", "1", "notifications")
  expect(f.notify.mock.calls.map(([notice]) => [notice.sessionId, notice.kind])).toEqual([
    ["1", "taskCompleted"], ["1", "taskNeedsInput"],
  ])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledTimes(2))
  expect(f.notify).toHaveBeenCalledTimes(2)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "2" })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(3))
  expect(f.source.sessions).toHaveBeenLastCalledWith("team", "local", "2", "notifications")
  f.monitor.close()
})

test("queued session changes coalesce and a full machine refresh supersedes targeted reads", async () => {
  const f = setup([snapshot("1"), snapshot("2"), snapshot("3")])
  await f.monitor.start()
  f.source.sessions.mockClear()
  const reading = deferred<AgentSessionSummary[]>()
  f.source.sessions.mockImplementationOnce(() => reading.promise)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "2" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "2" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "3" })
  reading.resolve([snapshot("1", 2)])
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledTimes(3))
  expect(f.source.sessions.mock.calls).toEqual([["team", "local", "1", "notifications"], ["team", "local", "2", "notifications"], ["team", "local", "3", "notifications"]])

  const next = deferred<AgentSessionSummary[]>()
  f.source.sessions.mockImplementationOnce(() => next.promise)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "2" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local" })
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "3" })
  next.resolve([snapshot("1", 3)])
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledTimes(5))
  expect(f.source.sessions).toHaveBeenLastCalledWith("team", "local", undefined, "notifications")
  f.monitor.close()
})

test("a failed targeted read recovers all missed sessions on the next change", async () => {
  const f = setup([snapshot("1"), snapshot("2")])
  await f.monitor.start()
  f.source.sessions.mockClear()
  const failure = new Error("Lost targeted response")
  f.source.sessions.mockRejectedValueOnce(failure)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  await vi.waitFor(() => expect(f.onError).toHaveBeenCalledWith(failure))
  const first = snapshot("1", 2), second = snapshot("2", 2)
  first.turns = [turn("first")]; second.turns = [turn("second")]
  f.state.snapshots.set("local", [first, second])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "2" })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(2))
  expect(f.source.sessions.mock.calls).toEqual([["team", "local", "1", "notifications"], ["team", "local", undefined, "notifications"]])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local", sessionId: "1" })
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledTimes(3))
  expect(f.source.sessions).toHaveBeenLastCalledWith("team", "local", "1", "notifications")
  expect(f.notify).toHaveBeenCalledTimes(2)
  f.monitor.close()
})

test("resolved questions, cancellation, failures, and archived sessions do not notify", async () => {
  const f = setup()
  await f.monitor.start()
  const updated = snapshot("1", 2)
  updated.turns = [turn("cancelled", "cancelled"), turn("interrupted", "interrupted"), turn("failed", "failed")]
  updated.elicitations = [question("resolved", "resolved"), question("cancelled", "cancelled")]
  const archived = snapshot("archived", 2)
  archived.session.archiveState = "archived"
  archived.turns = [turn("archived-completion")]
  f.state.snapshots.set("local", [updated, archived])
  await f.refresh()
  expect(f.notify).not.toHaveBeenCalled()
  f.monitor.close()
})

test("pending tool approvals use the input category and have separate request identities", async () => {
  const f = setup()
  await f.monitor.start()
  const updated = snapshot("1", 2)
  updated.permissions = [permission("shared-id")]
  updated.elicitations = [question("shared-id")]
  f.state.snapshots.set("local", [updated])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(2)
  expect(f.notify.mock.calls.every(([notice]) => notice.kind === "taskNeedsInput")).toBe(true)
  updated.session.lastEventSeq = "3"
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(2)
  f.monitor.close()
})

test("reconnection catches completed work without replaying delivered notices", async () => {
  const f = setup()
  await f.monitor.start()
  f.emit({ type: "connection", connected: false })
  const updated = snapshot("1", 2)
  updated.turns = [turn("completed-offline")]
  f.state.snapshots.set("local", [updated])
  f.emit({ type: "connection", connected: true })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce())
  const calls = f.source.sessions.mock.calls.length
  f.emit({ type: "connection", connected: true })
  await vi.waitFor(() => expect(f.source.sessions.mock.calls.length).toBeGreaterThan(calls))
  expect(f.notify).toHaveBeenCalledOnce()
  f.monitor.close()
})

test("a newly discovered machine establishes its own baseline", async () => {
  const f = setup()
  await f.monitor.start()
  f.state.machines.push(machine("new-machine"))
  const existing = snapshot()
  existing.turns = [turn("old-completion")]
  f.state.snapshots.set("new-machine", [existing])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "new-machine" })
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledWith("team", "new-machine", undefined, "notifications"))
  expect(f.notify).not.toHaveBeenCalled()
  existing.session.lastEventSeq = "2"
  existing.turns.push(turn("new-completion"))
  await f.refresh("new-machine")
  expect(f.notify).toHaveBeenCalledExactlyOnceWith({ kind: "taskCompleted", teamId: "team", machineId: "new-machine", sessionId: "1", title: "Task 1" })
  f.monitor.close()
})

test("late history after an empty machine baseline suppresses old events and keeps later transitions", async () => {
  const f = setup()
  await f.monitor.start()
  vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-25T11:00:00Z"))
  f.state.machines.push(machine("enrolled"))
  f.emit({ type: "machinesChanged", teamId: team.id })
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledWith("team", "enrolled", undefined, "notifications"))

  const history = snapshot("existing-task", 10)
  history.turns = [turn("old-completion")]
  history.elicitations = [question("old-question")]
  history.permissions = [permission("old-approval")]
  f.state.snapshots.set("enrolled", [history])
  await f.refresh("enrolled")
  expect(f.notify).not.toHaveBeenCalled()

  history.session.lastEventSeq = "11"
  history.turns.push({ ...turn("new-completion"), endedAt: "2026-10-25T11:00:01Z" })
  history.elicitations.push({ ...question("new-question"), createdAt: "2026-10-25T11:00:01Z" })
  await f.refresh("enrolled")
  expect(f.notify.mock.calls.map(([notice]) => notice.kind)).toEqual(["taskCompleted", "taskNeedsInput"])
  await f.refresh("enrolled")
  expect(f.notify).toHaveBeenCalledTimes(2)
  f.monitor.close()
})

test("unseen sessions use completion and question times, preserving work after observation began", async () => {
  const f = setup()
  await f.monitor.start()
  const old = "2026-10-25T09:00:00Z"
  const lateSession = snapshot("unseen-task", 20)
  lateSession.session.createdAt = old
  lateSession.turns = [
    { ...turn("historical"), endedAt: old },
    { ...turn("recent"), startedAt: old, endedAt: timestamp },
  ]
  lateSession.elicitations = [{ ...question("historical-question"), createdAt: old }, question("recent-question")]
  lateSession.permissions = [{ ...permission("historical-approval"), createdAt: old }, permission("recent-approval")]
  f.state.snapshots.set("remote", [lateSession])
  await f.refresh("remote")
  expect(f.notify.mock.calls.map(([notice]) => notice.kind)).toEqual(["taskCompleted", "taskNeedsInput", "taskNeedsInput"])
  expect(f.notify.mock.calls.every(([notice]) => notice.machineId === "remote")).toBe(true)
  f.monitor.close()
})

test("logout invalidates an in-flight task read and another account starts from a fresh baseline", async () => {
  const f = setup()
  await f.monitor.start()
  const read = deferred<AgentSnapshot[]>()
  f.source.sessions.mockImplementationOnce(() => read.promise)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local" })
  const updated = snapshot("1", 2)
  updated.turns = [turn("old-account-completion")]
  f.state.account = { siteAdmin: false, serverUrl: "https://deskfleet.example" }
  f.emit({ type: "accountChanged" })
  read.resolve([updated])
  await vi.waitFor(() => expect(f.source.status).toHaveBeenCalledTimes(2))
  expect(f.notify).not.toHaveBeenCalled()

  f.state.account = { siteAdmin: false, serverUrl: "https://other.example", user: { id: "other-user", name: "Bob" } }
  f.state.snapshots.set("local", [updated])
  const calls = f.source.sessions.mock.calls.length
  f.emit({ type: "accountChanged" })
  await vi.waitFor(() => expect(f.source.sessions.mock.calls.length).toBeGreaterThan(calls))
  expect(f.notify).not.toHaveBeenCalled()
  updated.session.lastEventSeq = "3"
  updated.turns.push(turn("new-account-completion"))
  await f.refresh()
  expect(f.notify).toHaveBeenCalledOnce()
  f.monitor.close()
})

test("a change received during a snapshot read schedules another read", async () => {
  const f = setup()
  await f.monitor.start()
  const read = deferred<AgentSnapshot[]>()
  f.source.sessions.mockImplementationOnce(() => read.promise)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local" })
  const updated = snapshot("1", 3)
  updated.turns = [turn("after-read")]
  f.state.snapshots.set("local", [updated])
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local" })
  read.resolve([snapshot("1", 2)])
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce())
  expect(f.source.sessions.mock.calls.filter(([, id]) => id === "local")).toHaveLength(3)
  f.monitor.close()
})

test("a delayed first snapshot reports work that happened after observation began", async () => {
  const f = setup([])
  const pending = new Map<string, ReturnType<typeof deferred<AgentSnapshot[]>>>()
  f.source.sessions.mockImplementation((_teamId: string, id: string) => {
    const read = deferred<AgentSnapshot[]>()
    pending.set(id, read)
    return read.promise
  })
  const starting = f.monitor.start()
  await vi.waitFor(() => expect(pending.has("local")).toBe(true))
  vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-25T10:05:00Z"))
  const late = snapshot()
  late.turns = [
    { ...turn("historical"), endedAt: "2026-10-25T09:00:00Z" },
    { ...turn("during-wait"), endedAt: "2026-10-25T10:04:00Z" },
  ]
  late.elicitations = [
    { ...question("old-question"), createdAt: "2026-10-25T09:00:00Z" },
    { ...question("new-question"), createdAt: "2026-10-25T10:04:00Z" },
  ]
  pending.get("local")!.resolve([late])
  pending.get("remote")!.resolve([])
  await starting
  expect(f.notify.mock.calls.map(([notice]) => notice.kind)).toEqual(["taskCompleted", "taskNeedsInput"])
  f.monitor.close()
})

test("a failed first snapshot does not swallow completions from the next read", async () => {
  const f = setup([])
  let localAttempts = 0
  f.source.sessions.mockImplementation(async (_teamId: string, id: string) => {
    if (id === "local" && localAttempts++ === 0) throw new Error("unavailable")
    return structuredClone(f.state.snapshots.get(id) ?? [])
  })
  await f.monitor.start()
  expect(f.onError).toHaveBeenCalled()
  expect(f.notify).not.toHaveBeenCalled()
  const updated = snapshot("1", 2)
  updated.turns = [
    { ...turn("historical"), endedAt: "2026-10-25T09:00:00Z" },
    { ...turn("fresh"), endedAt: timestamp },
  ]
  f.state.snapshots.set("local", [updated])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledExactlyOnceWith({ kind: "taskCompleted", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1" })
  f.monitor.close()
})

test("an invalidated first snapshot still reports work in the following read", async () => {
  const f = setup([])
  const reads: Array<{ id: string } & ReturnType<typeof deferred<AgentSnapshot[]>>> = []
  f.source.sessions.mockImplementation((_teamId: string, id: string) => {
    const read = deferred<AgentSnapshot[]>()
    reads.push({ id, ...read })
    return read.promise
  })
  const starting = f.monitor.start()
  await vi.waitFor(() => expect(reads.some(read => read.id === "local")).toBe(true))
  const firstCount = reads.length
  f.emit({ type: "machinesChanged", teamId: team.id })
  for (const read of reads.slice(0, firstCount)) read.resolve([])
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(firstCount))
  const during = snapshot("1", 4)
  during.turns = [{ ...turn("during-gap"), endedAt: timestamp }]
  for (const read of reads.slice(firstCount)) read.resolve(read.id === "local" ? [during] : [])
  await starting
  expect(f.notify).toHaveBeenCalledExactlyOnceWith({ kind: "taskCompleted", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1" })
  f.monitor.close()
})

test("failed reads preserve the baseline and retry on the next event", async () => {
  const f = setup()
  await f.monitor.start()
  const error = new Error("Server unavailable")
  f.source.sessions.mockRejectedValueOnce(error)
  await f.refresh()
  expect(f.onError).toHaveBeenCalledWith(error)
  const updated = snapshot("1", 2)
  updated.turns = [turn("after-error")]
  f.state.snapshots.set("local", [updated])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledOnce()
  f.monitor.close()
})

test("removed machines stop being observed and closing discards pending reads", async () => {
  const f = setup()
  await f.monitor.start()
  f.state.machines = [machine("local")]
  f.emit({ type: "machinesChanged", teamId: team.id })
  await vi.waitFor(() => expect(f.source.machines).toHaveBeenCalledTimes(2))
  const remoteCalls = f.source.sessions.mock.calls.filter(([, id]) => id === "remote").length
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "remote" })
  await vi.waitFor(() => expect(f.source.machines).toHaveBeenCalledTimes(3))
  expect(f.source.sessions.mock.calls.filter(([, id]) => id === "remote")).toHaveLength(remoteCalls)

  const read = deferred<AgentSnapshot[]>()
  f.source.sessions.mockImplementationOnce(() => read.promise)
  f.emit({ type: "catalogChanged", teamId: "team", machineId: "local" })
  f.monitor.close()
  const updated = snapshot("1", 2)
  updated.turns = [turn("after-close")]
  read.resolve([updated])
  await f.monitor.start()
  expect(f.notify).not.toHaveBeenCalled()
})

test("equal Machine, Session and turn IDs in two Teams have independent notifications", async () => {
  const f = setup()
  f.state.teams.push({ id: "other-team", name: "Other Team", role: "member" })
  f.state.machines = [machine("shared"), { ...machine("shared"), teamId: "other-team", originId: "other-origin" }]
  const snapshots = new Map<string, AgentSessionSummary[]>([[team.id, [snapshot()]], ["other-team", [snapshot()]]])
  f.source.sessions.mockImplementation(async (teamId, _machineId, sessionId) => structuredClone(
    (snapshots.get(teamId) ?? []).filter(value => sessionId === undefined || value.session.id === sessionId),
  ))
  await f.monitor.start()
  expect(f.notify).not.toHaveBeenCalled()
  f.source.sessions.mockClear()
  const a = snapshot("1", 2)
  a.session.title = "Team A task"
  a.turns = [turn("same-turn")]
  snapshots.set(team.id, [a])
  f.emit({ type: "catalogChanged", teamId: team.id, machineId: "shared", sessionId: "1" })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1))
  expect(f.source.sessions).toHaveBeenCalledExactlyOnceWith(team.id, "shared", "1", "notifications")
  expect(f.notify).toHaveBeenLastCalledWith({ kind: "taskCompleted", teamId: team.id, machineId: "shared", sessionId: "1", title: "Team A task" })

  f.source.sessions.mockClear()
  const b = snapshot("1", 2)
  b.session.title = "Team B task"
  b.turns = [turn("same-turn")]
  b.permissions = [permission("same-permission")]
  snapshots.set("other-team", [b])
  f.emit({ type: "catalogChanged", teamId: "other-team", machineId: "shared", sessionId: "1" })
  await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(3))
  expect(f.source.sessions).toHaveBeenCalledExactlyOnceWith("other-team", "shared", "1", "notifications")
  expect(f.notify.mock.calls.slice(1).map(([notice]) => notice)).toEqual([
    { kind: "taskCompleted", teamId: "other-team", machineId: "shared", sessionId: "1", title: "Team B task" },
    { kind: "taskNeedsInput", teamId: "other-team", machineId: "shared", sessionId: "1", title: "Team B task" },
  ])
  f.source.sessions.mockClear()
  f.emit({ type: "catalogChanged", teamId: team.id, machineId: "shared", sessionId: "1" })
  f.emit({ type: "catalogChanged", teamId: "other-team", machineId: "shared", sessionId: "1" })
  await vi.waitFor(() => expect(f.source.sessions).toHaveBeenCalledTimes(2))
  expect(f.notify).toHaveBeenCalledTimes(3)
  expect(f.onError).not.toHaveBeenCalled()
  f.monitor.close()
})

function credentialQuestion(id: string, requestId: string, state: AgentElicitation["state"] = "pending"): AgentElicitation {
  return {
    id, sessionId: "1", runGeneration: 0, state, createdAt: timestamp,
    request: {
      sessionId: "provider-session", mode: "form",
      message: "Enter passphrase for key '/home/dev/.ssh/id_ed25519':",
      requestedSchema: { type: "object", properties: { secret: { type: "string", _meta: { codex: { isSecret: true } } } }, required: ["secret"] },
      _meta: { deskfleet: { credentialRequest: {
        requestId, terminalId: "term-1", program: "ssh", operation: "git push origin main", turnId: "t1",
        kind: "secret",
      } } },
    },
  } as unknown as AgentElicitation
}

test("a credential prompt names the interrupted operation and deep-links to its machine and session", async () => {
  const f = setup()
  await f.monitor.start()
  const updated = snapshot("1", 2)
  updated.elicitations = [credentialQuestion("e1", "req-abc")]
  const { id, state, createdAt } = updated.elicitations[0]!
  f.state.snapshots.set("local", [{ ...updated, elicitations: [{ id, state, createdAt }] }])
  f.source.session.mockResolvedValue({ snapshot: updated, lastObservedAt: timestamp, lastEventSeq: "2" })
  await f.refresh()
  expect(f.notify.mock.calls.map(([notice]) => notice)).toEqual([{
    kind: "taskNeedsInput", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1",
    credential: { program: "ssh", operation: "git push origin main", promptSummary: "Enter passphrase for key '/home/dev/.ssh/id_ed25519':" },
    detail: "ssh · git push origin main · Enter passphrase for key '/home/dev/.ssh/id_ed25519':",
  }])
  f.monitor.close()
})

test("a compact baseline deduplicates credential rows in either order and keeps unrelated form content out of notifications", async () => {
  const f = setup()
  const full = snapshot("1")
  const original = credentialQuestion("e1", "req-abc")
  full.elicitations = [original]
  const project = () => ({ ...full, elicitations: full.elicitations.map(({ id, state, createdAt }) => ({ id, state, createdAt })) })
  f.state.snapshots.set("local", [project()])
  await f.monitor.start()
  expect(f.source.session).not.toHaveBeenCalled()
  full.session.lastEventSeq = "2"
  full.elicitations = [credentialQuestion("dup", "req-abc"), original, question("ordinary")]
  f.source.session.mockResolvedValue({ snapshot: full, lastObservedAt: timestamp, lastEventSeq: "2" })
  f.state.snapshots.set("local", [project()])
  await f.refresh()
  expect(f.notify.mock.calls.map(([notice]) => notice)).toEqual([
    { kind: "taskNeedsInput", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1" },
  ])
  f.monitor.close()
})

test("concurrent duplicate credential prompts notify once, and a retry after a wrong answer notifies again", async () => {
  const f = setup()
  await f.monitor.start()
  const first = snapshot("1", 2)
  first.elicitations = [credentialQuestion("e1", "req-abc")]
  f.state.snapshots.set("local", [first])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(1)

  // Two rows for one open question: the broker gives concurrent duplicate
  // prompts the same request ID, so they are a single thing to answer.
  const second = snapshot("1", 3)
  second.elicitations = [credentialQuestion("e1", "req-abc"), credentialQuestion("e2", "req-abc")]
  f.state.snapshots.set("local", [second])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(1)

  // The answer was wrong and the program re-prompted. The broker advances the
  // attempt, so this is a new request ID and the user must be told again --
  // otherwise a mistyped passphrase leaves the task silently stalled.
  const third = snapshot("1", 4)
  third.elicitations = [
    credentialQuestion("e1", "req-abc", "cancelled"),
    credentialQuestion("e2", "req-abc", "cancelled"),
    credentialQuestion("e3", "req-abc:1"),
  ]
  f.state.snapshots.set("local", [third])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(2)

  // A genuinely different operation still notifies.
  const fourth = snapshot("1", 5)
  fourth.elicitations = [credentialQuestion("e3", "req-abc:1"), credentialQuestion("e4", "req-xyz")]
  f.state.snapshots.set("local", [fourth])
  await f.refresh()
  expect(f.notify).toHaveBeenCalledTimes(3)
  f.monitor.close()
})

test("unknown and historical elicitation payloads keep their existing behavior", async () => {
  const f = setup()
  await f.monitor.start()
  const updated = snapshot("1", 2)
  // A payload shaped like a future variant must not crash or be treated as a credential.
  const unknown = question("future")
  ;(unknown.request as Record<string, unknown>)._meta = { deskfleet: { somethingElse: { id: 1 } } }
  updated.elicitations = [unknown]
  f.state.snapshots.set("local", [updated])
  await f.refresh()
  expect(f.notify.mock.calls.map(([notice]) => notice)).toEqual([
    { kind: "taskNeedsInput", teamId: "team", machineId: "local", sessionId: "1", title: "Task 1", detail: "Choose an approach" },
  ])
  f.monitor.close()
})
