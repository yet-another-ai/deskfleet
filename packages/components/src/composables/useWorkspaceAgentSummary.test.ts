import type { LocalChannelEvent, LocalChannelsApi } from "@deskfleet/client/local-channels"
import { getClient } from "@deskfleet/client/platform"
import { remoteMachineClient } from "@deskfleet/client/remote"
import { RegistrationSync } from "@deskfleet/client/registration-sync"
import { reportingCentral } from "@deskfleet/client/reporting-central"
import { CentralRequestError } from "@deskfleet/client/request-diagnostics"
import type { SuperMachineSummary } from "@deskfleet/protocol/super-agent"
import { flushPromises } from "@vue/test-utils"
import { effectScope } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { fakeCentral, machineFixture } from "../test/central.ts"
import { agentPermission, agentSnapshot } from "../test/agent.ts"
import { deferred } from "../test/desktop-media.ts"
import { mockSuperAgentApi } from "../test/super-agent.ts"
import { createAccountSession } from "./useAccountSession.ts"
import { createWorkspaceAgentSummary } from "./useWorkspaceAgentSummary.ts"

const machine = machineFixture("machine", "team-1", "First")
const hint = { type: "catalogChanged", teamId: machine.teamId, machineId: machine.id } as const
const summary = (id: string): SuperMachineSummary => ({ workspaces: [], privateWorkspaceId: id, generatedAt: "now" })
const cleanup: (() => void)[] = []

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
  useWorkspaceAgentMode().value = false
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function fixture(machines = [machine]) {
  const { central, emit } = fakeCentral({ machines })
  const session = createAccountSession(central)
  const scope = effectScope()
  cleanup.push(() => scope.stop(), () => session.dispose())
  await flushPromises()
  useWorkspaceAgentMode().value = true
  const store = scope.run(() => createWorkspaceAgentSummary({ session }))!
  return { central, emit, scope, store, session }
}

test("an opened machine reads once per catalog burst and follows a pending read with one fresh summary", async () => {
  const { central, emit, scope, store } = await fixture()
  const remote = remoteMachineClient(getClient(), central, machine)
  cleanup.push(() => remote.dispose())
  const read = vi.fn(async () => summary("initial"))
  const api = mockSuperAgentApi({ summary: read })
  const stop = scope.run(() => store.observeMachine(() => machine.id, () => ({
    online: true, unopened: false, api, catalogOnChanged: remote.api.catalog.onChanged,
  })))!
  await flushPromises()
  emit({ ...hint, teamId: "other" })
  await flushPromises()
  expect(read).toHaveBeenCalledOnce()
  read.mockClear()

  const first = deferred<SuperMachineSummary>()
  read.mockReturnValueOnce(first.promise).mockResolvedValue(summary("fresh"))
  for (let i = 0; i < 100; i++) emit(hint)
  await flushPromises()
  expect(read).toHaveBeenCalledOnce()
  emit(hint)
  await flushPromises()
  emit(hint)
  await flushPromises()
  expect(read).toHaveBeenCalledOnce()
  first.resolve(summary("stale"))
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(2)
  expect(store.machineState(machine.id)?.privateWorkspaceId).toBe("fresh")

  const late = deferred<SuperMachineSummary>()
  read.mockReturnValueOnce(late.promise)
  emit(hint)
  await flushPromises()
  emit(hint)
  stop()
  late.resolve(summary("late"))
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(3)
  expect(store.machineState(machine.id)?.privateWorkspaceId).toBe("fresh")
})

test("unopened machines listen only for hints in their own Team", async () => {
  const { central, emit, scope, store } = await fixture()
  central.sessions = vi.fn(async () => [])
  scope.run(() => store.observeMachine(() => machine.id, () => ({ online: true, unopened: true, machine })))
  await flushPromises()
  emit({ ...hint, teamId: "other" })
  await flushPromises()
  expect(central.sessions).toHaveBeenCalledExactlyOnceWith(machine.teamId, machine.id)
  emit(hint)
  await flushPromises()
  expect(central.sessions).toHaveBeenCalledTimes(2)
})

test.each([true, false])("continuous hints publish each valid reply before a single follow-up read (scoped=%s)", async scoped => {
  const { central, emit, scope, store } = await fixture()
  const updates = Array.from({ length: 4 }, () => deferred<ReturnType<typeof agentSnapshot>[]>())
  const read = vi.fn().mockResolvedValueOnce([agentSnapshot()])
  for (const update of updates) read.mockReturnValueOnce(update.promise)
  central.sessions = read
  scope.run(() => store.observeMachine(() => machine.id, () => ({ online: true, unopened: true, machine })))
  await flushPromises()
  const notify = () => emit(scoped ? { ...hint, sessionId: "30" } : hint)
  notify()
  await flushPromises()
  for (const [index, update] of updates.entries()) {
    if (index < updates.length - 1) for (let count = 0; count < 100; count++) notify()
    const next = agentSnapshot()
    next.session.lastEventSeq = String(index + 1)
    next.session.lastCompletedSeq = String(index + 1)
    if (index % 2 === 0) next.permissions = [agentPermission()]
    update.resolve([next])
    await flushPromises()
    expect(store.machineState(machine.id)?.unopenedSessions).toMatchObject([
      { id: "30", lastCompletedSeq: String(index + 1), working: index % 2 === 0 ? "permission" : false },
    ])
  }
  expect(read).toHaveBeenCalledTimes(5)
  if (scoped) expect(read.mock.calls.slice(1).every(args => args[2] === "30")).toBe(true)
})

test("hidden observers pause and reconcile missed revisions on resume without polling or touching offline peers", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  const offline = machineFixture("offline", machine.teamId, "Offline", false)
  const { central, emit, scope, store } = await fixture([machine, offline])
  const read = vi.fn(async () => [agentSnapshot()])
  central.sessions = read
  for (const item of [machine, offline]) scope.run(() => store.observeMachine(() => item.id, () => ({
    online: item.online, unopened: true, machine: item,
  })))
  await flushPromises()
  expect(read).not.toHaveBeenCalled()
  const show = async (value: DocumentVisibilityState) => {
    visibility.mockReturnValue(value)
    document.dispatchEvent(new Event("visibilitychange"))
    await flushPromises()
  }
  await show("visible")
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledExactlyOnceWith(machine.teamId, machine.id)
  await show("hidden")
  emit({ ...hint, sessionId: "30" })
  emit({ ...hint, machineId: offline.id })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledOnce()
  const changed = agentSnapshot()
  changed.session.lastEventSeq = "9"
  changed.session.lastCompletedSeq = "8"
  changed.permissions = [agentPermission()]
  read.mockResolvedValueOnce([changed])
  await show("visible")
  expect(read).toHaveBeenCalledTimes(2)
  expect(store.machineState(machine.id)?.unopenedSessions).toMatchObject([{ working: "permission", lastCompletedSeq: "8" }])
  emit({ type: "connection", connected: false })
  emit({ type: "connection", connected: true })
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(3)
  expect(store.machineState(machine.id)?.unopenedSessions?.[0]?.lastEventSeq).toBe("9")
  window.dispatchEvent(new Event("pageshow"))
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(4)
})

test("a failed scoped hint retries only that Session and stops retrying after recovery", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
  const { central, emit, scope, store } = await fixture()
  const next = agentSnapshot()
  next.session.lastEventSeq = "5"
  const read = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([next])
  central.sessions = read
  scope.run(() => store.observeMachine(() => machine.id, () => ({ online: true, unopened: true, machine })))
  await flushPromises()
  emit({ ...hint, sessionId: "30" })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read.mock.calls).toEqual([
    [machine.teamId, machine.id], [machine.teamId, machine.id, "30"], [machine.teamId, machine.id, "30"],
  ])
  expect(store.machineState(machine.id)?.unopenedSessions?.[0]?.lastEventSeq).toBe("5")
})

test("unopened Session hints read one summary while the full inventory is pending", async () => {
  const { central, emit, scope, store } = await fixture()
  const fresh = agentSnapshot()
  fresh.session.lastEventSeq = "8"
  fresh.permissions = [agentPermission()]
  const other = agentSnapshot()
  other.session.id = "31"
  const full = Promise.withResolvers<typeof other[]>()
  const read = vi.fn().mockReturnValueOnce(full.promise).mockResolvedValueOnce([fresh]).mockResolvedValue([])
  central.sessions = read
  scope.run(() => store.observeMachine(() => machine.id, () => ({ online: true, unopened: true, machine })))
  await flushPromises()
  for (let i = 0; i < 12; i++) emit({ ...hint, sessionId: "30" })
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenLastCalledWith(machine.teamId, machine.id, "30")
  expect(store.machineState(machine.id)?.unopenedSessions).toMatchObject([{ id: "30", working: "permission" }])
  full.resolve([other])
  await flushPromises()
  emit({ ...hint, sessionId: "30" })
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(3)
  expect(store.machineState(machine.id)?.unopenedSessions).toMatchObject([{ id: "31" }, { id: "30", working: "permission" }])
})

test.each([
  { known: true, inventoryFirst: true, replyFirst: "hint" },
  { known: true, inventoryFirst: true, replyFirst: "inventory" },
  { known: true, inventoryFirst: false, replyFirst: "inventory" },
  { known: false, inventoryFirst: false, replyFirst: "inventory" },
  { known: false, inventoryFirst: false, replyFirst: "hint" },
  { known: false, inventoryFirst: true, replyFirst: "inventory" },
])("an inventory omission respects membership and request order (known=$known, inventory first=$inventoryFirst, first reply=$replyFirst)", async ({ known, inventoryFirst, replyFirst }) => {
  const { central, emit, scope, store } = await fixture()
  const inventory = Promise.withResolvers<ReturnType<typeof agentSnapshot>[]>()
  const scoped = Promise.withResolvers<ReturnType<typeof agentSnapshot>[]>()
  const fresh = agentSnapshot()
  fresh.session.lastEventSeq = "7"
  const read = vi.fn().mockResolvedValueOnce(known ? [agentSnapshot()] : [])
    .mockImplementation((_team, _machine, id) => id ? scoped.promise : inventory.promise)
  central.sessions = read
  scope.run(() => store.observeMachine(() => machine.id, () => ({ online: true, unopened: true, machine })))
  await flushPromises()
  const update = { ...hint, sessionId: fresh.session.id }
  emit(inventoryFirst ? hint : update)
  await flushPromises()
  emit(inventoryFirst ? update : hint)
  await flushPromises()
  expect(read).toHaveBeenCalledTimes(3)
  if (replyFirst === "hint") scoped.resolve([fresh])
  else inventory.resolve([])
  await flushPromises()
  if (replyFirst === "hint") inventory.resolve([])
  else scoped.resolve([fresh])
  await flushPromises()
  const rows = store.machineState(machine.id)?.unopenedSessions
  expect(rows?.map(row => row.id)).toEqual(!known && inventoryFirst ? ["30"] : [])
})

test("drops malformed persisted archive states and non-decimal delegated seqs instead of persisting them", async () => {
  localStorage.clear()
  const { scope, store } = await fixture()
  const scopeIdentity = ["https://fleet.example", "user-1", "team-1"]
  const archiveKey = JSON.stringify([...scopeIdentity, machine.id])
  const unreadKey = JSON.stringify([...scopeIdentity, machine.id, "ws-1"])

  localStorage.setItem("deskfleet.workspace-agent.archive-states", JSON.stringify({
    [archiveKey]: {
      "s-valid": { archiveState: "archived", lastEventSeq: "10" },
      "s-bad": { archiveState: "archived", lastEventSeq: "not-a-number" },
    },
  }))
  localStorage.setItem("deskfleet.workspace-agent.unread", JSON.stringify({
    [unreadKey]: {
      delegatedCompletedSeqs: { "w-good": "5", "w-corrupt": "bogus" },
    },
  }))

  const api = mockSuperAgentApi({
    summary: vi.fn(async (): Promise<SuperMachineSummary> => ({
      workspaces: [{
        workspaceId: "ws-1",
        working: false,
        saActive: false,
        activeDelegatedSessionIds: [],
        delegatedCompletedSeqs: { "w-good": "3", "w-incoming-bad": "NaN" },
      }],
      sessionArchiveStates: {
        "s-valid": { archiveState: "active", lastEventSeq: "5" },
        "s-bad": { archiveState: "active", lastEventSeq: "2" },
      },
      generatedAt: "now",
    })),
  })

  await scope.run(() => store.refreshMachine(machine.id, { online: true, unopened: false, api }))
  const state = store.machineState(machine.id)
  expect(state?.sessionArchiveStates).toEqual({
    "s-valid": { archiveState: "archived", lastEventSeq: "10" },
    "s-bad": { archiveState: "active", lastEventSeq: "2" },
  })
  expect(state?.workspaces["ws-1"]?.delegatedCompletedSeqs).toEqual({ "w-good": "5" })
  scope.stop()
  const savedUnread = JSON.parse(localStorage.getItem("deskfleet.workspace-agent.unread") ?? "{}") as Record<string, { delegatedCompletedSeqs?: Record<string, string> }>
  expect(savedUnread[unreadKey]?.delegatedCompletedSeqs).toEqual({ "w-good": "5" })
  localStorage.clear()
})

test("batches seen markers and merges newer reads and archive states from another window before teardown", async () => {
  const { scope, store } = await fixture()
  vi.useFakeTimers()
  const unread = "deskfleet.workspace-agent.unread"
  const archive = "deskfleet.workspace-agent.archive-states"
  const identity = ["https://fleet.example", "user-1", "team-1", machine.id]
  const key = JSON.stringify([...identity, "ws-1"])
  const machineKey = JSON.stringify(identity)
  const marker = (order: number) => ({ order, key: "k" + order, messageId: "m" + order })
  localStorage.clear()
  const writes = vi.spyOn(Storage.prototype, "setItem")
  try {
    await store.markVisibleSeen(machine.id, "ws-1", marker(1))
    await store.markVisibleSeen(machine.id, "ws-1", marker(2))
    expect(store.machineState(machine.id)?.workspaces["ws-1"]?.lastRead).toEqual(marker(2))
    expect(localStorage.getItem(unread)).toBeNull()
    vi.advanceTimersByTime(110)
    expect(JSON.parse(localStorage.getItem(unread)!)[key].lastRead).toEqual(marker(2))
    writes.mockClear()
    await store.markVisibleSeen(machine.id, "ws-1", marker(2))
    vi.advanceTimersByTime(110)
    expect(writes).not.toHaveBeenCalled()
    await store.markVisibleSeen(machine.id, "ws-1", marker(3))
    const api = mockSuperAgentApi({ summary: async () => ({
      ...summary("ws-1"), sessionArchiveStates: { s: { archiveState: "active", lastEventSeq: "4" } },
    }) })
    await store.refreshMachine(machine.id, { online: true, unopened: false, api })
    const newer = { s: { archiveState: "archived", lastEventSeq: "5" } }
    localStorage.setItem(unread, JSON.stringify({ [key]: { lastRead: marker(4) }, elsewhere: { lastRead: marker(6) } }))
    localStorage.setItem(archive, JSON.stringify({ [machineKey]: newer }))
    writes.mockClear()
    scope.stop()
    expect(writes).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(unread)!)).toEqual({ [key]: { lastRead: marker(4) }, elsewhere: { lastRead: marker(6) } })
    expect(JSON.parse(localStorage.getItem(archive)!)[machineKey]).toEqual(newer)
  } finally {
    scope.stop()
    localStorage.clear()
  }
})

test("changing Teams flushes the previous unread marker and preserves both identities", async () => {
  const { scope, session, store } = await fixture()
  vi.useFakeTimers()
  const storage = "deskfleet.workspace-agent.unread"
  const key = (team: string) => JSON.stringify(["https://fleet.example", "user-1", team, machine.id, "ws-1"])
  const marker = (order: number) => ({ order, key: "k" + order, messageId: "m" + order })
  localStorage.clear()
  try {
    await store.markVisibleSeen(machine.id, "ws-1", marker(3))
    session.teamId.value = "team-2"
    store.resetScope()
    expect(JSON.parse(localStorage.getItem(storage)!)[key("team-1")].lastRead).toEqual(marker(3))
    await store.markVisibleSeen(machine.id, "ws-1", marker(1))
    scope.stop()
    expect(JSON.parse(localStorage.getItem(storage)!)).toMatchObject({
      [key("team-1")]: { lastRead: marker(3) },
      [key("team-2")]: { lastRead: marker(1) },
    })
  } finally {
    scope.stop()
    localStorage.clear()
  }
})

test("unopened remote Super-Agent machines use Central RPC on mount and session state transitions without WebRTC dialing, 15s polling, or streaming storms", async () => {
  vi.useFakeTimers()
  const saMachines = [
    { ...machineFixture("m-sa-1", "team-1", "Remote Linux", true), capabilities: { superAgent: true } },
    { ...machineFixture("m-sa-2", "team-1", "Remote macOS", true), capabilities: { superAgent: true } },
  ]
  const { central } = fakeCentral({ machines: saMachines })
  const createPeer = vi.fn(async () => { throw new Error("Unopened machines must never dial WebRTC peers") })
  const rpcCalls: string[] = []
  let failNextRpcFor: string | undefined = "m-sa-2"
  const reportedTriggers: Array<string | undefined> = []
  const sessionStates = new Map<string, { seq: string; completedSeq?: string; running: boolean }>([["30", { seq: "1", completedSeq: "1", running: false }]])
  central.createPeer = createPeer
  central.sessions = vi.fn(async (_team, _machine, sid) => {
    const entries = sid ? (sessionStates.has(sid) ? [[sid, sessionStates.get(sid)!] as const] : []) : [...sessionStates.entries()]
    return entries.map(([id, item]) => {
      const snap = agentSnapshot()
      snap.session = { ...snap.session, id, lastEventSeq: item.seq, lastCompletedSeq: item.completedSeq }
      snap.turns = item.running ? [{ id: "t-1", state: "running", startedAt: "2026-12-30T00:00:00Z" }] as never : []
      return snap
    })
  })
  central.rpc = vi.fn(async (_teamId: string, machineId: string, method: string) => {
    rpcCalls.push(`${machineId}:${method}`)
    if (failNextRpcFor === machineId) {
      failNextRpcFor = undefined
      throw new CentralRequestError("Offline", {
        method: "POST", route: "/api/teams/:id/machines/:id/rpc", rpcMethod: method,
        elapsedMs: 5, causes: [], kind: "http", transport: "browser_fetch", phase: "fetch", status: 503,
      })
    }
    return summary(`priv-${machineId}-${rpcCalls.length}`) as never
  }) as typeof central.rpc

  const cursors = new Map(saMachines.map(item => [item.id, "1"]))
  let activeDeltaSessionId = "30"
  const sync = new RegistrationSync(async (_team, machineId, position) => {
    const cursor = cursors.get(machineId) ?? "1"
    const changes = position ? Array.from({ length: Number(cursor) - Number(position.after) }, (_, i) => ({
      seq: String(Number(position.after) + i + 1), sessionId: activeDeltaSessionId,
    })) : []
    return { epoch: "e-1", cursor, through: cursor, changes }
  }, () => "account-scope")
  cleanup.push(() => sync.dispose())

  const session = createAccountSession(reportingCentral(central, error => { reportedTriggers.push(error.diagnostics.trigger) }))
  session.sync = sync
  await flushPromises()
  useWorkspaceAgentMode().value = true
  const host = { ...getClient(), platform: "darwin" as const, remoteWorkspaceAgent: true }
  const scope = effectScope()
  cleanup.push(() => scope.stop(), () => session.dispose())

  const store = scope.run(() => createWorkspaceAgentSummary({ host, session, opened: new Map() }))!
  for (const item of saMachines) scope.run(() => store.observeMachine(() => item.id, () => ({ online: true, unopened: true, machine: item })))
  await vi.advanceTimersByTimeAsync(50)
  await flushPromises()
  expect(createPeer).not.toHaveBeenCalled()
  expect(rpcCalls).toEqual(["m-sa-1:_deskfleet/super-agent/summary", "m-sa-2:_deskfleet/super-agent/summary"])
  expect(reportedTriggers).toEqual(["background"])
  expect(store.machineState("m-sa-2")?.status).toBe("error")

  // Bounded 1s retry recovers transient mount RPC failure; 60s idle fires zero timer polls
  await vi.advanceTimersByTimeAsync(1_000)
  await flushPromises()
  expect(rpcCalls.length).toBe(3)
  expect(store.machineState("m-sa-2")?.status).toBe("ready")
  await vi.advanceTimersByTimeAsync(60_000)
  await flushPromises()
  expect(rpcCalls.length).toBe(3)

  const pushDelta = async (sid: string, seq: string, completedSeq: string | undefined, running: boolean) => {
    activeDeltaSessionId = sid
    sessionStates.set(sid, { seq, completedSeq, running })
    cursors.set("m-sa-1", seq)
    sync.hint("team-1", "m-sa-1")
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
  }

  // Worker turn start -> refreshes summary; 4x/sec streaming chunks -> ZERO summary RPCs
  await pushDelta("30", "2", "1", true)
  expect(rpcCalls.length).toBe(4)
  for (const seq of ["3", "4", "5"]) await pushDelta("30", seq, "1", true)
  expect(rpcCalls.length).toBe(4)

  // Worker turn completion and brand-new session appearance -> refresh summary immediately
  await pushDelta("30", "6", "6", false)
  expect(rpcCalls.length).toBe(5)
  expect(store.machineState("m-sa-1")?.privateWorkspaceId).toBe("priv-m-sa-1-5")
  await pushDelta("31", "7", undefined, true)
  expect(rpcCalls.length).toBe(6)
  expect(createPeer).not.toHaveBeenCalled()
})

test("unopened local desktop machine preserves in-process localChannels IPC without Central RPC or WebRTC dialing", async () => {
  const localMachine = machineFixture("local-mac", "team-1", "This Mac", true)
  const { central } = fakeCentral({
    machines: [localMachine],
    enrollment: {
      configured: true, connected: true, revoked: false, machineName: "This Mac",
      serverUrl: "https://fleet.example", teamId: "team-1", machineId: "local-mac",
      identity: { originId: localMachine.originId, machineId: localMachine.localMachineId },
    },
  })
  const createPeer = vi.fn(async () => { throw new Error("Local machine must never dial WebRTC") })
  const centralRpc = vi.fn(async () => { throw new Error("Local machine with localChannels must not depend on Central HTTP/WS RPC") })
  Object.assign(central, { createPeer, rpc: centralRpc, sessions: vi.fn(async () => []) })

  const listeners = new Set<(event: LocalChannelEvent) => void>()
  const localSummaryCalls: string[] = []
  const localChannels: LocalChannelsApi = {
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    send: vi.fn(async (connectionId, raw) => {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
      for (const line of text.split("\n").filter(Boolean)) {
        const msg = JSON.parse(line) as { id?: unknown; method?: string }
        if (msg.id === undefined) continue
        if (msg.method === "_deskfleet/super-agent/summary") localSummaryCalls.push(connectionId)
        const result = msg.method === "initialize" ? { protocolVersion: 1 } : summary("local-ipc-priv")
        const frame = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n")
        queueMicrotask(() => {
          for (const listener of listeners) listener({ connectionId, kind: "message", data: frame })
        })
      }
    }),
  }

  const session = createAccountSession(central)
  await flushPromises()
  useWorkspaceAgentMode().value = true
  const scope = effectScope()
  cleanup.push(() => scope.stop(), () => session.dispose())
  const store = scope.run(() => createWorkspaceAgentSummary({ host: { ...getClient(), platform: "darwin", localChannels }, session, opened: new Map() }))!
  scope.run(() => store.observeMachine(() => localMachine.id, () => ({ online: true, unopened: true, machine: localMachine })))
  await vi.waitFor(() => expect(store.machineState("local-mac")?.status).toBe("ready"))
  expect(localSummaryCalls).toHaveLength(1)
  expect(store.machineState("local-mac")?.privateWorkspaceId).toBe("local-ipc-priv")
  expect(centralRpc).not.toHaveBeenCalled()
  expect(createPeer).not.toHaveBeenCalled()
})
