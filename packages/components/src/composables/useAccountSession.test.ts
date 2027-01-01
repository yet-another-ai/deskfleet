import { flushPromises } from "@vue/test-utils"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { LocalEnrollment, Machine } from "@deskfleet/client/central"
import { centralRequestFailure } from "@deskfleet/client/request-diagnostics"
import { reportingCentral } from "@deskfleet/client/reporting-central"
import { fakeCentral, machineFixture } from "../test/central.ts"
import { router } from "../router/index.ts"
import { createAccountSession, type AccountSession } from "./useAccountSession.ts"
import { onReplicaEvent } from "./useRegistrationSync.ts"
import { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } from "@deskfleet/client/app-foreground"
import { captureAnalyticsContext, identifyAnalytics, trackEvent } from "../services/analytics.ts"

vi.mock("../services/analytics.ts", () => {
  const trackEvent = vi.fn()
  return { trackEvent, captureAnalyticsContext: vi.fn(() => trackEvent), identifyAnalytics: vi.fn() }
})

let session: AccountSession | undefined
beforeEach(() => { vi.mocked(trackEvent).mockClear(); vi.mocked(identifyAnalytics).mockClear() })
afterEach(() => { session?.dispose(); session = undefined; vi.restoreAllMocks() })
const enrollment = (value: Partial<LocalEnrollment> = {}): LocalEnrollment => ({
  configured: false, connected: false, revoked: false, identity: { originId: "local-origin", machineId: "1" }, machineName: "This Mac", ...value,
})

test("the last commit reaches the viewer and the roster even if every socket hint is lost", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    let cursor = "0"
    const syncWatermarks = vi.fn(async () => ({ machines: fake.state.machines.map(row =>
      ({ machineId: row.id, name: row.name, online: row.online, epoch: "r1", cursor, rosterSeq: "0" })) }))
    const syncChanges = vi.fn(async (_team: string, _machine: string, position?: { after: string }) => ({
      epoch: "r1", cursor, through: cursor,
      changes: position?.after === "0" && cursor === "1" ? [{ seq: "1", sessionId: "17" }] : [],
    }))
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges }))
    await flushPromises()
    const applied: string[] = []
    const pins = vi.fn(), catalogs = vi.fn()
    const stopPins = onReplicaEvent(session, pins, true)
    const stopCatalogs = onReplicaEvent(session, catalogs)
    session.sync?.watch("team-1", "one", async batch => { applied.push(...batch.sessionIds) })
    await vi.advanceTimersByTimeAsync(100)
    pins.mockClear()
    catalogs.mockClear()
    cursor = "1"
    fake.state.machines.push(machineFixture("two", "team-1", "Two"))
    await vi.advanceTimersByTimeAsync(4_500)
    expect(applied).toEqual(["17"])
    expect(pins).toHaveBeenCalledExactlyOnceWith({ type: "catalogChanged", teamId: "team-1", machineId: "one", sessionId: "17" })
    expect(catalogs).not.toHaveBeenCalled()
    expect(session.machines.value.map(row => row.id)).toEqual(["one", "two"])
    const reads = syncChanges.mock.calls.length
    await vi.advanceTimersByTimeAsync(9_000)
    expect(syncChanges).toHaveBeenCalledTimes(reads)
    expect(syncWatermarks.mock.calls.length).toBeGreaterThan(2)
    stopPins()
    stopCatalogs()
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("a superseded roster cannot acknowledge a capability update if the newer read also fails", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    let rosterSeq = "0"
    const syncWatermarks = async () => ({ machines: [{
      machineId: machine.id, name: machine.name, online: machine.online, epoch: "e", cursor: rosterSeq, rosterSeq,
    }] })
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges: vi.fn() }))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(3100)
    const first = Promise.withResolvers<Machine[]>()
    fake.central.machines.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("second read failed"))
    fake.state.machines[0] = { ...machine, capabilities: { superAgent: true } }
    rosterSeq = "1"
    await vi.advanceTimersByTimeAsync(3000)
    await session.refreshMachines()
    first.resolve(fake.state.machines)
    await flushPromises()
    expect(session.machines.value[0]?.capabilities?.superAgent).not.toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(session.machines.value[0]?.capabilities?.superAgent).toBe(true)
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("foreground probes repair a lost capability update and suppress redundant roster reads", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    let rosterSeq = "0"
    const syncWatermarks = vi.fn(async () => ({ machines: [{
      machineId: machine.id, name: machine.name, online: machine.online, epoch: "e", cursor: "1", rosterSeq,
    }] }))
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges: vi.fn() }))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(3100)
    window.dispatchEvent(new Event(APP_BACKGROUND_EVENT))
    fake.state.machines[0] = { ...machine, capabilities: { superAgent: true } }
    rosterSeq = "1"
    await vi.advanceTimersByTimeAsync(9000)
    expect(syncWatermarks).toHaveBeenCalledTimes(1)
    const reads = fake.central.machines.mock.calls.length
    window.dispatchEvent(new Event(APP_FOREGROUND_EVENT))
    await flushPromises()
    expect(session.machines.value[0]?.capabilities?.superAgent).toBe(true)
    await vi.advanceTimersByTimeAsync(9000)
    expect(fake.central.machines).toHaveBeenCalledTimes(reads + 1)
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("watermark probes back off after failures and recover immediately on online or foreground", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    const ok = { machines: [{ machineId: machine.id, name: machine.name, online: machine.online, epoch: "e", cursor: "0", rosterSeq: "0" }] }
    let fail = true
    const syncWatermarks = vi.fn(async () => {
      if (fail) throw new Error("timeout")
      return ok
    })
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges: vi.fn() }))
    await flushPromises()

    // First scheduled probe at 3s fails -> backs off 6s (next attempt at 9s).
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(1)

    // Second failure at 9s -> backs off 12s (skips 12s, 15s, 18s; next attempt at 21s).
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(3)

    // Network recovery bypasses backoff immediately and restores the 3s cadence once healthy.
    fail = false
    window.dispatchEvent(new Event("online"))
    await flushPromises()
    expect(syncWatermarks).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(5)
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("a roster refresh failure does not trigger watermark probe backoff", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    const syncWatermarks = vi.fn(async () => ({ machines: [{
      machineId: machine.id, name: machine.name, online: machine.online, epoch: "e", cursor: "1", rosterSeq: "1",
    }] }))
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges: vi.fn() }))
    await flushPromises()

    fake.central.machines.mockRejectedValueOnce(new Error("roster failed"))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(1)

    // Because syncWatermarks itself succeeded, the next scheduled probe still runs at 3s.
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(2)
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("a recovery signal arriving while a watermark probe is in flight retries immediately after it fails", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "setInterval", "clearInterval"] })
  try {
    const machine = machineFixture("one", "team-1", "One")
    const fake = fakeCentral({ machines: [machine] })
    const ok = { machines: [{ machineId: machine.id, name: machine.name, online: machine.online, epoch: "e", cursor: "0", rosterSeq: "0" }] }
    const inflight = Promise.withResolvers<typeof ok>()
    const syncWatermarks = vi.fn<() => Promise<typeof ok>>()
      .mockReturnValueOnce(inflight.promise)
      .mockResolvedValue(ok)
    session = createAccountSession(Object.assign(fake.central, { syncWatermarks, syncChanges: vi.fn() }))
    await flushPromises()

    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(1)

    // Recovery arrives before the stale in-flight request rejects.
    window.dispatchEvent(new Event("online"))
    inflight.reject(new Error("stale timeout"))
    await flushPromises()
    expect(syncWatermarks).toHaveBeenCalledTimes(2)

    // Regular 3s cadence remains active afterwards.
    await vi.advanceTimersByTimeAsync(3_000)
    expect(syncWatermarks).toHaveBeenCalledTimes(3)
  } finally {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  }
})

test("Super Agent availability fails closed and ignores a late response from the previous Team", async () => {
  const oldTeam = Promise.withResolvers<{ enabled: boolean }>()
  const fake = fakeCentral({ teams: [
    { id: "one", name: "One", role: "admin" }, { id: "two", name: "Two", role: "admin" },
  ] })
  fake.central.superAgentAvailability.mockReturnValueOnce(oldTeam.promise).mockResolvedValueOnce({ enabled: true })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.superAgentEnabled.value).toBeUndefined()
  await session.selectTeam("two")
  expect(session.superAgentEnabled.value).toBe(true)
  oldTeam.resolve({ enabled: false })
  await flushPromises()
  expect(session.superAgentEnabled.value).toBe(true)
  fake.central.superAgentAvailability.mockRejectedValueOnce(new Error("Unavailable"))
  await session.refreshSuperAgentAvailability()
  expect(session.superAgentEnabled.value).toBe(false)
})

test("automatic reload failures and explicit sign-in failures retain different triggers", async () => {
  const fake = fakeCentral()
  const report = vi.fn()
  const failure = () => centralRequestFailure(new TypeError("fetch failed"), { method: "GET", path: "/api/me", elapsedMs: 10 })
  vi.mocked(fake.central.status).mockRejectedValueOnce(failure())
  session = createAccountSession(reportingCentral(fake.central, report))
  await flushPromises()
  expect(session.notice.value).toBe("fetch failed")
  expect(report.mock.calls[0]![0].diagnostics.trigger).toBe("background")
  vi.mocked(fake.central.login).mockRejectedValueOnce(failure())
  await expect(session.signIn()).rejects.toThrow("fetch failed")
  expect(report.mock.calls[1]![0].diagnostics.trigger).toBe("user")
})

test("a Team list captured before logout cannot reselect the old Team", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  const delayed = Promise.withResolvers<typeof fake.state.teams>()
  fake.central.teams.mockReturnValueOnce(delayed.promise)
  const refreshing = session.reload()
  await flushPromises()
  await session.signOut()
  const rosterReads = fake.central.machines.mock.calls.length
  delayed.resolve(fake.state.teams)
  await refreshing
  expect(session.account.value.user).toBeUndefined()
  expect(session.teamId.value).toBeUndefined()
  expect(session.teams.value).toEqual([])
  expect(session.members.value).toEqual([])
  expect(fake.central.machines).toHaveBeenCalledTimes(rosterReads)
})

test("opens this computer's Team and machine before any other", async () => {
  const fake = fakeCentral({
    teams: [{ id: "other", name: "Other", role: "member" }, { id: "home", name: "Home", role: "member" }],
    machines: [machineFixture("remote", "home", "Remote"), machineFixture("mine", "home", "Mine", false)],
    enrollment: enrollment({ configured: true, serverUrl: "https://fleet.example", teamId: "home", machineId: "mine" }),
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.ready.value).toBe(true)
  expect(session.team.value?.name).toBe("Home")
  expect(session.machine.value?.name).toBe("Mine")
  expect(session.localMachineId.value).toBe("mine")
})

test("otherwise opens a reachable machine, and presence updates it in place", async () => {
  const fake = fakeCentral({ machines: [machineFixture("a", "team-1", "Offline box", false), machineFixture("b", "team-1", "Online box")] })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.machineId.value).toBe("b")
  fake.emit({ type: "presence", teamId: "team-1", machineId: "a", online: true } as never)
  expect(session.machines.value.find(machine => machine.id === "a")?.online).toBe(true)
})

test("navigating to a machine-qualified route selects that Machine and rejects unknown machines", async () => {
  const fake = fakeCentral({ machines: [machineFixture("a", "team-1", "First"), machineFixture("b", "team-1", "Second", false)] })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.machineId.value).toBe("a")

  await router.push({ name: "session", params: { sessionId: "30" }, query: { machine: "b", team: "team-1" } })
  expect(session.machineId.value).toBe("b")
  expect(router.currentRoute.value.fullPath).toBe("/sessions/30?machine=b&team=team-1")

  await router.push({ name: "session", params: { sessionId: "30" }, query: { machine: "unknown", team: "team-1" } })
  expect(session.machineId.value).toBe("b")
  expect(router.currentRoute.value.fullPath).toBe("/sessions/30?machine=b&team=team-1")
  await router.replace("/")
})

test("search state survives a cross-machine result and resets when the Team changes", async () => {
  const fake = fakeCentral({
    teams: [{ id: "team-1", name: "First", role: "member" }, { id: "team-2", name: "Second", role: "member" }],
    machines: [machineFixture("a", "team-1", "First"), machineFixture("b", "team-1", "Second", false)],
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  session.searchPath.value = "/search?q=review&kind=chat"
  await router.push({ name: "session", params: { sessionId: "30" }, query: { entry: "message-8", machine: "b", team: "team-1" } })
  expect(session.machineId.value).toBe("b")
  expect(session.searchPath.value).toBe("/search?q=review&kind=chat")
  await session.selectTeam("team-2")
  expect(session.searchPath.value).toBe("/search")
  await router.replace("/")
})

test("explicit selectMachine resets a previous machine's resource route to home", async () => {
  const fake = fakeCentral({ machines: [machineFixture("a", "team-1", "First"), machineFixture("b", "team-1", "Second")] })
  session = createAccountSession(fake.central)
  await flushPromises()
  await router.push({ name: "session", params: { sessionId: "30" }, query: { machine: "a", team: "team-1" } })
  expect(session.machineId.value).toBe("a")
  session.selectMachine("b")
  await flushPromises()
  expect(session.machineId.value).toBe("b")
  expect(router.currentRoute.value.fullPath).toBe("/")
})

test("Team roster notifications add, rename and remove machines without replacing a valid selection", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  fake.state.machines.push(machineFixture("a", "team-1", "New machine", false))
  fake.emit({ type: "machinesChanged", teamId: "another-team" })
  await flushPromises()
  expect(fake.central.machines).toHaveBeenCalledTimes(1)
  expect(session.machines.value).toEqual([])

  fake.emit({ type: "machinesChanged", teamId: "team-1" })
  await flushPromises()
  expect(session.machineId.value).toBe("a")
  fake.state.machines.push(machineFixture("b", "team-1", "Second machine"))
  fake.state.machines[0]!.name = "Renamed machine"
  fake.emit({ type: "machinesChanged", teamId: "team-1" })
  await flushPromises()
  expect(session.machines.value.map(machine => machine.name)).toEqual(["Renamed machine", "Second machine"])
  expect(session.machineId.value).toBe("a")

  fake.state.machines = fake.state.machines.filter(machine => machine.id !== "a")
  fake.emit({ type: "machinesChanged", teamId: "team-1" })
  await flushPromises()
  expect(session.machineId.value).toBe("b")
  fake.state.machines = []
  fake.emit({ type: "machinesChanged", teamId: "team-1" })
  await flushPromises()
  expect(session.machine.value).toBeUndefined()
  expect(session.machines.value).toEqual([])
})

test("reconnecting refreshes missed roster changes and this computer's enrollment", async () => {
  const fake = fakeCentral({
    machines: [machineFixture("mine", "team-1", "This computer"), machineFixture("other", "team-1", "Other machine")],
    enrollment: enrollment({ configured: true, serverUrl: "https://fleet.example", teamId: "team-1", machineId: "mine" }),
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.machineId.value).toBe("mine")
  fake.emit({ type: "connection", connected: false })
  fake.state.machines = fake.state.machines.filter(machine => machine.id !== "mine")
  fake.state.enrollment = { ...fake.state.enrollment!, revoked: true }
  fake.emit({ type: "connection", connected: true })
  await flushPromises()
  expect(session.machineId.value).toBe("other")
  expect(session.localMachineId.value).toBeUndefined()
  expect(session.canEnrollLocal.value).toBe(true)
})

test("a roster from before reconnect cannot complete reconciliation while the new reload is pending", async () => {
  const original = machineFixture("mine", "team-1", "This computer")
  const fake = fakeCentral({ machines: [original] })
  session = createAccountSession(fake.central)
  await flushPromises()
  const version = session.machineRosterVersion.value
  const stale = Promise.withResolvers<Machine[]>()
  vi.mocked(fake.central.machines).mockReturnValueOnce(stale.promise)
  const oldRefresh = session.refreshMachines()
  await flushPromises()
  const status = await fake.central.status()
  const pendingStatus = Promise.withResolvers<typeof status>()
  vi.mocked(fake.central.status).mockReturnValueOnce(pendingStatus.promise)
  fake.emit({ type: "connection", connected: false })
  fake.emit({ type: "connection", connected: true })
  stale.resolve([{ ...original, name: "Stale name" }])
  await oldRefresh
  expect(session.machineRosterVersion.value).toBeUndefined()
  expect(session.machine.value?.name).toBe(original.name)

  original.online = false
  pendingStatus.resolve(status)
  await flushPromises()
  expect(session.machineRosterVersion.value).toBeGreaterThan(version!)
  expect(session.machine.value?.online).toBe(false)
})

test("a slow machine list for a Team the user already left is discarded", async () => {
  const fake = fakeCentral({
    teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }],
    machines: [machineFixture("first-machine", "first", "First machine"), machineFixture("second-machine", "second", "Second machine")],
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  fake.central.machines.mockImplementationOnce(async teamId => {
    await held
    return fake.state.machines.filter(machine => machine.teamId === teamId)
  })
  const abandoned = session.selectTeam("second")
  await session.selectTeam("first")
  release()
  await abandoned
  expect(session.teamId.value).toBe("first")
  expect(session.machines.value.map(machine => machine.id)).toEqual(["first-machine"])
  expect(session.machine.value?.name).toBe("First machine")
})

test("member identities follow the selected Team, discard a late response after switching and clear on sign-out", async () => {
  const fake = fakeCentral({ teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }] })
  fake.central.members.mockImplementation(async teamId => [{ userId: teamId, name: `${teamId} member`, role: "member" }])
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.members.value.map(member => member.name)).toEqual(["first member"])
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  fake.central.members.mockImplementationOnce(async teamId => {
    await held
    return [{ userId: teamId, name: `${teamId} member`, role: "member" }]
  })
  const abandoned = session.selectTeam("second")
  expect(session.members.value).toEqual([])
  await session.selectTeam("first")
  release()
  await abandoned
  expect(session.members.value.map(member => member.name)).toEqual(["first member"])
  await session.signOut()
  expect(session.members.value).toEqual([])
})

test("connecting this computer selects its new machine; removing a machine reselects", async () => {
  const fake = fakeCentral({ machines: [machineFixture("server", "team-1", "Server")], enrollment: enrollment() })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.canEnrollLocal.value).toBe(true)
  await session.enrollLocal("Studio Mac")
  expect(fake.central.enrollLocal).toHaveBeenCalledExactlyOnceWith("team-1", "Studio Mac")
  expect(session.machine.value?.name).toBe("Studio Mac")
  expect(session.canEnrollLocal.value).toBe(false)
  await session.removeMachine(session.machineId.value!)
  expect(session.machine.value?.name).toBe("Server")
  expect(session.enrollment.value?.revoked).toBe(true)
  expect(session.canEnrollLocal.value).toBe(true)
})

test("renaming keeps the open machine selected and rejects for its caller on failure", async () => {
  const fake = fakeCentral({ machines: [machineFixture("a", "team-1", "build-01"), machineFixture("b", "team-1", "laptop")] })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.machineId.value).toBe("a")
  await session.renameMachine("a", "GPU runner")
  expect(fake.central.renameMachine).toHaveBeenCalledExactlyOnceWith("team-1", "a", "GPU runner")
  expect(session.machineId.value).toBe("a")
  expect(session.machine.value?.name).toBe("GPU runner")
  expect(session.machines.value.map(machine => machine.name)).toEqual(["GPU runner", "laptop"])
  fake.central.renameMachine.mockRejectedValueOnce(new Error("access denied"))
  await expect(session.renameMachine("b", "Taken")).rejects.toThrow("access denied")
  expect(session.machines.value[1]!.name).toBe("laptop")
})

test("user actions reject for their caller while background refreshes report a notice", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  fake.central.createTeam.mockRejectedValueOnce(new Error("Name taken"))
  await expect(session.createTeam("Design team")).rejects.toThrow("Name taken")
  expect(session.notice.value).toBeUndefined()
  fake.central.machines.mockRejectedValueOnce(new Error("Server unavailable"))
  await session.refreshMachines()
  expect(session.notice.value).toBe("Server unavailable")
})

test.each(["replacement", "signed-out"] as const)("creating a Team does not record it for a %s account", async change => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  const created = Promise.withResolvers<{ id: string; name: string; role: "owner" }>()
  fake.central.createTeam.mockReturnValueOnce(created.promise)
  const operation = session.createTeam("Platform")
  session.account.value = change === "signed-out"
    ? { serverUrl: session.account.value.serverUrl, siteAdmin: false }
    : { ...session.account.value, user: { id: "user-2", name: "Bea", email: "bea@example.test" } }
  created.resolve({ id: "team-9", name: "Platform", role: "owner" })
  await operation
  expect(identifyAnalytics).not.toHaveBeenCalled()
  expect(trackEvent).not.toHaveBeenCalled()
  expect(session.team.value?.id).toBe("team-1")
})

test("creating a Team identifies that Team before the event is recorded", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.team.value?.id).toBe("team-1")
  await session.createTeam("Platform")
  expect(identifyAnalytics).toHaveBeenCalledWith("user-1", { id: "team-2", role: "owner" }, "ada@example.test")
  expect(vi.mocked(identifyAnalytics).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(trackEvent).mock.invocationCallOrder.at(-1)!)
  expect(trackEvent).toHaveBeenCalledWith("team_created", {})
  expect(session.team.value?.id).toBe("team-2")
})

test("creating and joining Teams select them; signing out clears every selection", async () => {
  const fake = fakeCentral({ teams: [] })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.team.value).toBeUndefined()
  await session.createTeam("Platform")
  expect(session.team.value?.name).toBe("Platform")
  await session.joinTeam("code")
  expect(fake.central.acceptInvite).toHaveBeenCalledExactlyOnceWith("code")
  expect(identifyAnalytics).toHaveBeenCalledWith("user-1", { id: "team-1", role: "owner" }, "ada@example.test")
  expect(vi.mocked(identifyAnalytics).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(trackEvent).mock.invocationCallOrder[0]!)
  expect(vi.mocked(trackEvent).mock.calls).toEqual([
    ["team_created", {}],
    ["team_joined", { outcome: "attempt" }],
    ["team_joined", { outcome: "success" }],
  ])
  expect(session.team.value?.name).toBe("Invited team")
  expect(session.teams.value).toHaveLength(2)
  await session.signOut()
  expect(session.account.value.user).toBeUndefined()
  expect(session.teams.value).toEqual([])
  expect(session.teamId.value).toBeUndefined()
})

test("deleting the selected Team opens the next one and clears its selection", async () => {
  const fake = fakeCentral({ teams: [
    { id: "one", name: "One", role: "owner" },
    { id: "two", name: "Two", role: "admin" },
  ] })
  session = createAccountSession(fake.central)
  await flushPromises()
  await session.deleteTeam()
  expect(fake.central.deleteTeam).toHaveBeenCalledExactlyOnceWith("one")
  expect(session.teams.value.map(team => team.id)).toEqual(["two"])
  expect(session.teamId.value).toBe("two")
  expect(session.team.value?.name).toBe("Two")
  expect(session.machineId.value).toBeUndefined()
  expect(session.machines.value).toEqual([])
})

test("deleting the last Team opens onboarding and keeps a failed deletion selected", async () => {
  const push = vi.spyOn(router, "push").mockResolvedValue(undefined)
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  fake.central.deleteTeam.mockRejectedValueOnce(new Error("team still owns machine records"))
  await expect(session.deleteTeam()).rejects.toThrow("team still owns machine records")
  expect(session.teamId.value).toBe("team-1")
  expect(push).not.toHaveBeenCalled()
  await session.deleteTeam()
  expect(session.teams.value).toEqual([])
  expect(session.teamId.value).toBeUndefined()
  expect(push).toHaveBeenCalledWith({ name: "new-session" })
})

test("a rejected invitation acceptance records failure without the code or server message", async () => {
  const fake = fakeCentral()
  fake.central.acceptInvite.mockRejectedValueOnce(new Error("Private invitation details"))
  session = createAccountSession(fake.central)
  await flushPromises()
  await expect(session.joinTeam("private-token")).rejects.toThrow("Private invitation details")
  expect(vi.mocked(trackEvent).mock.calls).toEqual([
    ["team_joined", { outcome: "attempt" }],
    ["team_joined", { outcome: "failure" }],
  ])
})

test("join completion uses the context captured before accepting the invite", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  const captured = vi.fn()
  vi.mocked(captureAnalyticsContext).mockReturnValueOnce(captured)
  const response = Promise.withResolvers<{ id: string; name: string; role: "member" }>()
  fake.central.acceptInvite.mockReturnValueOnce(response.promise)
  const operation = session.joinTeam("private-token")
  response.resolve({ id: "joined", name: "Joined", role: "member" })
  await operation
  expect(trackEvent).not.toHaveBeenCalled()
  expect(captured.mock.calls).toEqual([
    ["team_joined", { outcome: "attempt" }],
    ["team_joined", { outcome: "success" }],
  ])
})

test("accepted membership remains successful when its subsequent roster refresh fails", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  fake.central.teams.mockRejectedValueOnce(new Error("Roster unavailable"))
  await expect(session.joinTeam("private-token")).rejects.toThrow("Roster unavailable")
  expect(vi.mocked(trackEvent).mock.calls).toEqual([
    ["team_joined", { outcome: "attempt" }],
    ["team_joined", { outcome: "success" }],
  ])
})

test("account refresh updates site privileges and creation policy even without a Team", async () => {
  const fake = fakeCentral({ teams: [], siteAdmin: true })
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.account.value.siteAdmin).toBe(true)
  expect(session.site.value?.allowTeamCreation).toBe(true)
  fake.state.siteAdmin = false
  fake.state.site = { ...fake.state.site, siteName: "Changed site", announcement: "News", allowTeamCreation: false }
  fake.emit({ type: "connection", connected: true })
  await flushPromises()
  expect(session.account.value.siteAdmin).toBe(false)
  expect(session.site.value).toEqual(fake.state.site)
  const previous = session.site.value
  let finishSite!: (value: NonNullable<typeof previous>) => void
  fake.central.site.mockImplementationOnce(() => new Promise(resolve => { finishSite = resolve }))
  const refreshing = session.reload()
  await flushPromises()
  expect(session.site.value).toEqual(previous)
  finishSite({ siteName: "Still here", announcement: "", allowTeamCreation: true, telemetryEnabled: false, termsOfServiceUrl: "", privacyTermsUrl: "" })
  await refreshing
  expect(session.site.value).toEqual({ siteName: "Still here", announcement: "", allowTeamCreation: true, telemetryEnabled: false, termsOfServiceUrl: "", privacyTermsUrl: "" })
  fake.central.site.mockRejectedValueOnce(new Error("Site unavailable"))
  await expect(session.reload()).rejects.toThrow("Site unavailable")
  expect(session.site.value).toEqual({ siteName: "Still here", announcement: "", allowTeamCreation: true, telemetryEnabled: false, termsOfServiceUrl: "", privacyTermsUrl: "" })
})

test("the same local Machine selects the current Team's registration and revocation state", async () => {
  const fake = fakeCentral({
    teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }],
    machines: [machineFixture("shared", "first", "First machine"), machineFixture("shared", "second", "Second machine")],
    enrollment: enrollment(),
  })
  const registrations = [
    enrollment({ configured: true, connected: true, serverUrl: "https://fleet.example", teamId: "first", machineId: "shared", identity: { originId: "first-origin", machineId: "1" } }),
    enrollment({ configured: true, connected: true, serverUrl: "https://fleet.example", teamId: "second", machineId: "shared", identity: { originId: "second-origin", machineId: "1" } }),
  ]
  fake.central.localEnrollment!.mockImplementation(async () => ({ machineName: "Host", registrations: structuredClone(registrations) }))
  session = createAccountSession(fake.central)
  await flushPromises()
  expect(session.teamId.value).toBe("first")
  expect(session.localMachineId.value).toBe("shared")
  expect(session.enrollment.value?.identity.originId).toBe("first-origin")
  expect(session.canEnrollLocal.value).toBe(false)
  await session.selectTeam("second")
  expect(session.localMachineId.value).toBe("shared")
  expect(session.enrollment.value?.identity.originId).toBe("second-origin")
  expect(session.machine.value?.name).toBe("Second machine")
  expect(session.canEnrollLocal.value).toBe(false)
  fake.emit({ type: "presence", teamId: "first", machineId: "shared", online: false })
  expect(session.machine.value?.online).toBe(true)

  registrations[0]!.revoked = true
  await session.refreshMachines()
  expect(session.canEnrollLocal.value).toBe(false)
  await session.selectTeam("first")
  expect(session.localMachineId.value).toBeUndefined()
  expect(session.enrollment.value?.identity.originId).toBe("first-origin")
  expect(session.canEnrollLocal.value).toBe(true)
  await session.selectTeam("second")
  expect(session.localMachineId.value).toBe("shared")
  expect(fake.central.enrollLocal).not.toHaveBeenCalled()
})

test.each(["team", "account"] as const)("a pending rename cannot change the same Machine ID after a %s switch", async change => {
  const fake = fakeCentral({
    teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }],
    machines: [machineFixture("shared", "first", "First machine"), machineFixture("shared", "second", "Second machine")],
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  const response = Promise.withResolvers<ReturnType<typeof machineFixture>>()
  fake.central.renameMachine.mockReturnValueOnce(response.promise)
  const renaming = session.renameMachine("shared", "A's new name")
  if (change === "team") await session.selectTeam("second")
  else {
    fake.central.status.mockResolvedValueOnce({ ...session.account.value, user: { id: "user-2", name: "Bob", email: "bob@example.test" } })
    await session.reload()
  }
  const selected = session.machine.value!.name
  response.resolve(machineFixture("shared", "first", "A's new name"))
  await renaming
  expect(fake.central.renameMachine).toHaveBeenCalledExactlyOnceWith("first", "shared", "A's new name")
  expect(session.machine.value!.name).toBe(selected)
})

test("removing a Team's registration cannot reset another Team's selection after switching", async () => {
  const fake = fakeCentral({
    teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }],
    machines: [machineFixture("shared", "first", "First machine"), machineFixture("other", "second", "Other machine"), machineFixture("shared", "second", "Second machine")],
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  const response = Promise.withResolvers<void>()
  fake.central.removeMachine.mockReturnValueOnce(response.promise)
  const removing = session.removeMachine("shared")
  await session.selectTeam("second")
  session.selectMachine("shared")
  const reads = fake.central.machines.mock.calls.length
  response.resolve()
  await removing
  expect(session.machineId.value).toBe("shared")
  expect(session.machine.value!.name).toBe("Second machine")
  expect(fake.central.machines).toHaveBeenCalledTimes(reads)
})

test("local enrollment completion keeps the selection made after changing Teams", async () => {
  const fake = fakeCentral({
    teams: [{ id: "first", name: "First", role: "admin" }, { id: "second", name: "Second", role: "admin" }],
    machines: [machineFixture("shared", "second", "Second machine"), machineFixture("other", "second", "Other machine")],
    enrollment: enrollment(),
  })
  session = createAccountSession(fake.central)
  await flushPromises()
  const response = Promise.withResolvers<LocalEnrollment>()
  fake.central.enrollLocal!.mockReturnValueOnce(response.promise)
  const enrolling = session.enrollLocal("First machine")
  await session.selectTeam("second")
  session.selectMachine("other")
  response.resolve(enrollment({ configured: true, serverUrl: "https://fleet.example", teamId: "first", machineId: "shared" }))
  await enrolling
  expect(session.machineId.value).toBe("other")
  expect(session.machine.value!.name).toBe("Other machine")
})

test("on iOS a single compatible computer opens even with an old host listed first", async () => {
  const old = machineFixture("old", "team-1", "Mac")
  const development = { ...machineFixture("dev", "team-1", "Mac"), capabilities: { superAgent: true } }
  const f = fakeCentral({ machines: [old, development] })
  session = createAccountSession(f.central, undefined, true)
  await flushPromises()
  expect(session.machineId.value).toBe("dev")
  f.emit({ type: "presence", teamId: development.teamId, machineId: development.id, online: false })
  expect(session.machineId.value).toBe("dev")
})

test("iOS asks which compatible computer to open and remembers an explicit selection per Team", async () => {
  const computer = (id: string, teamId: string) => ({ ...machineFixture(id, teamId, "Mac"), capabilities: { superAgent: true } })
  const f = fakeCentral({
    teams: [{ id: "one", name: "One", role: "admin" }, { id: "two", name: "Two", role: "admin" }],
    machines: [computer("one-a", "one"), computer("one-b", "one"), computer("two-a", "two"), computer("two-b", "two")],
  })
  localStorage.removeItem("deskfleet.workspace-agent.recent-machines")
  session = createAccountSession(f.central, undefined, true)
  await flushPromises()
  expect(session.machineId.value).toBeUndefined()
  session.selectMachine("one-b")
  await session.selectTeam("two")
  expect(session.machineId.value).toBeUndefined()
  session.selectMachine("two-a")
  await session.selectTeam("one")
  expect(session.machineId.value).toBe("one-b")
  await flushPromises()
  session.dispose()
  f.state.machines.find(machine => machine.id === "one-b")!.online = false
  session = createAccountSession(f.central, undefined, true)
  await flushPromises()
  expect(session.machineId.value).toBe("one-b")
  expect(session.machine.value?.online).toBe(false)
  localStorage.removeItem("deskfleet.workspace-agent.recent-machines")
})

test.each([
  ["/workspaces/17/agent?team=team-1&machine=b", "b"],
  ["/sessions/17?team=team-1&superMachine=b&superFrom=17", "b"],
  ["/workspaces/17/agent?team=stranger&machine=b", undefined],
  ["/workspaces/17/agent?team=team-1&machine=removed", undefined],
])("an iOS workspace or Worker link selects only its authorized registration: %s", async (path, expected) => {
  const priorPath = router.currentRoute.value.fullPath
  try {
    await router.replace(path!)
    const f = fakeCentral({ machines: ["a", "b"].map(id => ({ ...machineFixture(id, "team-1", "Mac"), capabilities: { superAgent: true } })) })
    session = createAccountSession(f.central, undefined, true)
    await flushPromises()
    expect(session.machineId.value).toBe(expected)
  } finally { await router.replace(priorPath) }
})

test("a sign-out waiting for cleanup leaves a replacement account signed in", async () => {
  const fake = fakeCentral()
  session = createAccountSession(fake.central)
  await flushPromises()
  const cleanup = Promise.withResolvers<void>()
  session.onBeforeSignOut?.(() => cleanup.promise)
  const signingOut = session.signOut()
  const replacement = { serverUrl: "https://fleet.example", siteAdmin: false, user: { id: "user-2", name: "Bea", email: "bea@example.test" } }
  fake.central.status.mockResolvedValue(replacement)
  fake.emit({ type: "accountChanged" })
  await flushPromises()
  cleanup.resolve()
  await signingOut
  expect(fake.central.logout).not.toHaveBeenCalled()
  expect(session.account.value.user?.id).toBe("user-2")
})
