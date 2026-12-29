import { flushPromises, mount } from "@vue/test-utils"
import { configureClient, getClient, getHost } from "@deskfleet/client/platform"
import type { HostApi } from "@deskfleet/client/desktop-api"
import { configureDefaultUiShell, createUiShellContainer, getActiveUiShell, uiShellInjectionKey, useUiShell, type UiShellHandle } from "../core/container.ts"
import type { Machine } from "@deskfleet/client/central"
import { RegistrationSync, type SyncBatch } from "@deskfleet/client/registration-sync"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia"
import { defineComponent, effectScope, h, nextTick } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import MachineSidebarContent from "../components/sidebar/MachineSidebarContent.vue"
import { useAppearanceStore } from "../stores/appearance.ts"
import { useMachineBatteries, useMachineBatteriesStore, type MachineBatteriesStore } from "../stores/machine-batteries.ts"
import { useOutlineAudioStore } from "../stores/outline-audio.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useTerminalsStore } from "../stores/terminals.ts"
import { agentSnapshot } from "../test/agent.ts"
import { fakeCentral, machineFixture } from "../test/central.ts"
import { createAccountSession } from "./useAccountSession.ts"
import { createMachineRuntimes, type MachineRuntime } from "./useMachineRuntimes.ts"
import { usePlatformClient } from "./usePlatformClient.ts"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

async function fixture(platform = getClient().platform, remoteWorkspaceAgent = false, mobile = false, sync?: RegistrationSync) {
  const first = machineFixture("m1", "team-1", "First", false)
  const second = machineFixture("m2", "team-1", "Second", false)
  const fake = fakeCentral({ machines: [first, second] })
  const createPeer = vi.fn(async (_teamId: string, machineId: string) => ({
    peerId: `peer-${machineId}`,
    authorization: { expiresAt: new Date(Date.now() + 60_000).toISOString() },
    iceServers: [],
  }))
  const closePeer = vi.fn(async (_id: string) => {})
  const catalog = vi.fn(async (_teamId: string, machineId: string) => ({
    machineId,
    lastObservedAt: "2026-10-29T00:00:00Z",
    snapshot: {
      teamId: "1", machineId: "1", machineName: machineId,
      workspaces: [{ id: "20", name: `Workspace ${machineId}`, worktrees: [{ id: "21", workspaceId: "20", directories: [{ path: "/code" }] }] }],
      sessions: [],
    },
  }))
  Object.assign(fake.central, { createPeer, closePeer, catalog, sessions: vi.fn(async () => []) })
  const session = createAccountSession(fake.central)
  if (sync) session.sync = sync
  await flushPromises()
  const state = createPinia()
  const scope = effectScope()
  const batteries = useMachineBatteriesStore(state)
  const runtimes = scope.run(() => createMachineRuntimes(
    { ...getClient(), platform, remoteWorkspaceAgent, mobile }, session, useAppearanceStore(state), useOutlineAudioStore(state), batteries,
  ))!
  cleanups.push(() => { scope.stop(); session.dispose(); disposePinia(state) })
  return { ...fake, first, second, session, scope, runtimes, batteries, createPeer, closePeer, catalog }
}

function mountFleet(runtime: MachineRuntime) {
  let fleet!: ReturnType<typeof useFleetStore>
  let api!: ReturnType<typeof usePlatformClient>
  const root = document.createElement("div")
  document.body.append(root)
  const unmount = runtime.mount(defineComponent({
    setup() {
      api = usePlatformClient()
      fleet = useFleetStore()
      return () => h("p", fleet.catalog?.machineName)
    },
  }), root)
  cleanups.push(() => { unmount(); root.remove() })
  return { fleet, api, root, unmount }
}

test.each(["darwin", "web"] as const)("only the selected registration enables remote agent on the project-aware %s host", async platform => {
  const f = await fixture(platform, platform === "web", platform === "web")
  expect(() => f.runtimes.open({ ...f.first, teamId: "another-team" })).toThrow("selected team")
  const first = f.runtimes.open(f.first)
  const second = f.runtimes.open(f.second)
  expect(first.api.superAgent).toBeUndefined()
  expect(first.api.filesystem.listDirectories).toBeTypeOf("function")
  f.state.machines = [{ ...f.first, capabilities: { superAgent: true } }, f.second]
  f.emit({ type: "catalogChanged", teamId: f.first.teamId, machineId: f.first.id })
  await flushPromises()
  const agent = first.api.superAgent!
  expect(agent.snapshot).toBeTypeOf("function")
  f.createPeer.mockRejectedValueOnce(new Error("Target unavailable"))
  await expect(agent.snapshot({ workspaceId: "20" })).rejects.toThrow("Target unavailable")
  expect(f.createPeer).toHaveBeenCalledExactlyOnceWith(f.first.teamId, f.first.id, "agent")
  expect(second.api.superAgent).toBeUndefined()
  expect(() => first.updateMachine({ ...f.first, teamId: "another-team" })).toThrow("registration")
  first.updateMachine({ ...f.first, capabilities: {} })
  expect(first.api.superAgent).toBeUndefined()
  await expect(agent.snapshot({ workspaceId: "20" })).rejects.toThrow("unavailable")

  expect(first.api.target?.local).toBe(false)
})

test.each([false, true])("a generic web adapter does not enable projects (mobile=%s)", async mobile => {
  const web = await fixture("web", false, mobile)
  expect(web.runtimes.open({ ...web.first, capabilities: { superAgent: true } }).api.superAgent).toBeUndefined()
})

test("one registration reader applies only changed Session IDs to opened and unopened offline Machines", async () => {
  vi.useFakeTimers()
  cleanups.push(() => { vi.useRealTimers() })
  let cursor = "1"
  const sync = new RegistrationSync(async (_team, _machine, position) => ({
    epoch: "e", cursor, through: cursor,
    changes: position ? Array.from({ length: Number(cursor) - Number(position.after) },
      (_, index) => ({ seq: String(Number(position.after) + index + 1), sessionId: "30" })) : [],
  }), () => "account")
  sync.pause(true)
  cleanups.push(() => sync.dispose())
  const f = await fixture("web", false, false, sync)
  const snapshot = () => {
    const value = agentSnapshot()
    value.session.lastEventSeq = cursor
    return value
  }
  const list = vi.fn(async (_team: string, _machine: string, _id?: string) => [snapshot()])
  f.central.sessions = list
  const detail = vi.fn(async () => { throw new Error("Unexpected detail read") })
  f.central.session = detail
  const opened = f.runtimes.open(f.first)
  mountFleet(opened)
  const another = mountFleet(opened)
  const agents = useAgentSessionsStore(opened.state)
  const unopened = () => f.runtimes.workspaceAgentSummary!.machineState("m2")?.unopenedSessions
  sync.pause(false)
  await vi.advanceTimersByTimeAsync(20)
  expect(list).toHaveBeenCalledTimes(2)
  expect(agents.sessions["30"]?.lastEventSeq).toBe("1")
  expect(unopened()?.[0]?.lastEventSeq).toBe("1")
  another.unmount()
  f.catalog.mockClear()
  list.mockClear()
  cursor = "2"
  for (const machine of [f.first, f.second]) {
    f.emit({ type: "catalogChanged", teamId: machine.teamId, machineId: machine.id, sessionId: "30" })
    sync.hint(machine.teamId, machine.id)
  }
  await vi.advanceTimersByTimeAsync(20)
  expect(list).toHaveBeenCalledTimes(2)
  for (const id of ["m1", "m2"]) expect(list).toHaveBeenCalledWith("team-1", id, "30")
  expect(agents.sessions["30"]?.lastEventSeq).toBe("2")
  expect(unopened()?.[0]?.lastEventSeq).toBe("2")
  expect(f.catalog).not.toHaveBeenCalled()
  expect(detail).not.toHaveBeenCalled()
  expect(agents.views).toEqual({})

  cursor = "3"
  list.mockClear()
  list.mockRejectedValueOnce(new HttpError(503, "Unavailable"))
  sync.hint("team-1", "m1")
  await vi.advanceTimersByTimeAsync(40)
  expect(agents.sessions["30"]?.lastEventSeq).toBe("2")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(agents.sessions["30"]?.lastEventSeq).toBe("3")
  expect(list).toHaveBeenCalledTimes(2)

  // Membership can arrive before a Session's sidebar row. Neither consumer
  // may acknowledge the missing projection as if it had observed deletion.
  const catalog = f.catalog.getMockImplementation()!
  f.catalog.mockImplementation(async (teamId, machineId) => {
    const result = await catalog(teamId, machineId)
    return { ...result, snapshot: { ...result.snapshot, sessionIds: ["30"] } }
  })
  cursor = "4"
  list.mockClear()
  list.mockResolvedValueOnce([]).mockResolvedValueOnce([])
  for (const machine of [f.first, f.second]) sync.hint(machine.teamId, machine.id)
  await vi.advanceTimersByTimeAsync(40)
  expect(list).toHaveBeenCalledTimes(2)
  expect(agents.sessions["30"]?.lastEventSeq).toBe("3")
  expect(unopened()?.[0]?.lastEventSeq).toBe("2")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(agents.sessions["30"]?.lastEventSeq).toBe("4")
  expect(unopened()?.[0]?.lastEventSeq).toBe("4")
  expect(list).toHaveBeenCalledTimes(4)
})

test("a retired batch cannot publish, an epoch reset can lower sequences, and inventory confirms deletion", async () => {
  const f = await fixture()
  const opened = f.runtimes.open(f.first)
  const { fleet } = mountFleet(opened)
  const store = useAgentSessionsStore(opened.state)
  let active = true
  const batch: SyncBatch = { epoch: "old", through: "5", baseline: true, reset: false, epochChanged: false,
    inventoryChanged: true, sessionIds: [], valid: () => active }
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "5"
  const pending = Promise.withResolvers<typeof snapshot[]>()
  const list = vi.fn().mockResolvedValueOnce([snapshot]).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce([agentSnapshot()]).mockResolvedValue([])
  f.central.sessions = list
  await fleet.syncRegistration(batch)
  expect(store.sessions["30"]?.lastEventSeq).toBe("5")
  const delta = { ...batch, baseline: false, inventoryChanged: false, sessionIds: ["30"] }
  const retired = fleet.syncRegistration(delta)
  active = false
  pending.resolve([{ ...snapshot, session: { ...snapshot.session, title: "Stale", lastEventSeq: "8" } }])
  await retired
  expect(store.sessions["30"]?.lastEventSeq).toBe("5")
  active = true
  await fleet.syncRegistration({ ...batch, epoch: "new", epochChanged: true, reset: true })
  expect(store.sessions["30"]?.lastEventSeq).toBe("0")
  f.catalog.mockClear()
  await fleet.syncRegistration({ ...delta, epoch: "new" })
  expect(f.catalog).toHaveBeenCalledOnce()
  expect(store.sessions["30"]).toBeUndefined()
})

test("child machine apps share the account battery cache", async () => {
  const f = await fixture()
  vi.spyOn(f.batteries, "forMachine").mockReturnValue({ percent: 68.4, state: "charging" })
  const root = document.createElement("div")
  document.body.append(root)
  let injected: MachineBatteriesStore | undefined
  const unmount = f.runtimes.open(f.first).mount(defineComponent({
    setup() {
      injected = useMachineBatteries()
      return () => h("p", injected!.forMachine("m1")?.percent)
    },
  }), root)
  cleanups.push(() => { unmount(); root.remove() })
  await nextTick()
  expect(injected).toBe(f.batteries)
  expect(root.textContent).toBe("68.4")
})

test("changing the selected machine retains each opened machine's stores, adapter, and peer", async () => {
  const f = await fixture()
  const first = f.runtimes.open(f.first)
  const view = mountFleet(first)
  await view.fleet.refreshLocal()
  view.fleet.toggleMachine("m1")
  await first.api.agent.prepare!("same-local-peer")

  view.unmount()
  f.session.selectMachine("m2")
  const second = f.runtimes.open(f.second)
  const next = mountFleet(second)
  await next.fleet.refreshLocal()
  await second.api.agent.prepare!("same-local-peer")

  expect(f.runtimes.opened.size).toBe(2)
  expect(view.api).toBe(first.api)
  expect(next.api).toBe(second.api)
  expect(next.api).not.toBe(view.api)
  expect(view.fleet.targetId).toBe("m1")
  expect(next.fleet.targetId).toBe("m2")
  expect(view.fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m1")
  expect(next.fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m2")
  expect(next.fleet.isCollapsed("m2")).toBe(false)
  expect(f.closePeer).not.toHaveBeenCalled()

  f.session.selectMachine("m1")
  expect(f.runtimes.open(f.first)).toBe(first)
  const restored = mountFleet(first)
  expect(restored.fleet).toBe(view.fleet)
  expect(restored.fleet.isCollapsed("m1")).toBe(true)
  expect(f.createPeer).toHaveBeenCalledTimes(2)
  expect(f.closePeer).not.toHaveBeenCalled()
})

test("a background catalog event refreshes its owning machine after another machine is selected", async () => {
  const f = await fixture()
  const first = mountFleet(f.runtimes.open(f.first))
  await first.fleet.refreshLocal()
  f.session.selectMachine("m2")
  const second = mountFleet(f.runtimes.open(f.second))
  await second.fleet.refreshLocal()
  f.catalog.mockClear()

  f.emit({ type: "catalogChanged", teamId: "team-1", machineId: "m1" })
  await flushPromises()

  expect(f.catalog).toHaveBeenCalledWith("team-1", "m1")
  expect(f.catalog.mock.calls.every(([, machineId]) => machineId === "m1")).toBe(true)
  expect(first.fleet.catalog?.machineName).toBe("m1")
  expect(second.fleet.catalog?.machineName).toBe("m2")
  expect(f.session.machineId.value).toBe("m2")
})

test("reconnect refreshes every retained catalog and conversation when roster metadata is unchanged", async () => {
  const f = await fixture()
  let revision = 0
  const snapshot = (machineId: string) => {
    const value = agentSnapshot()
    value.session.title = `Conversation ${machineId} revision ${revision}`
    return value
  }
  f.catalog.mockImplementation(async (_teamId, machineId) => ({
    machineId, lastObservedAt: "2026-10-29T00:00:00Z",
    snapshot: {
      teamId: "1", machineId: "1", machineName: machineId === "m1" ? f.first.name : f.second.name,
      workspaces: [{ id: "20", name: `Workspace ${machineId} revision ${revision}`, worktrees: [{ id: "21", workspaceId: "20", directories: [{ path: "/code" }] }] }],
      sessions: [],
    },
  }))
  f.central.sessions = async (_teamId, machineId) => [snapshot(machineId)]
  f.central.session = async (_teamId, machineId) => {
    const value = snapshot(machineId)
    return { snapshot: value, lastEventSeq: value.session.lastEventSeq, lastObservedAt: "2026-10-29T00:00:00Z" }
  }
  f.central.events = async () => ({ events: [], lastEventSeq: "0" })
  const first = f.runtimes.open(f.first)
  const firstView = mountFleet(first)
  const firstAgents = useAgentSessionsStore(first.state)
  await firstView.fleet.refreshLocal()
  await firstAgents.refresh()
  await firstAgents.open("30")
  expect(firstAgents.views["30"]?.snapshot?.session.title).toBe("Conversation m1 revision 0")
  firstAgents.drafts["30"] = "Keep this draft"
  await first.api.agent.prepare!("retained-peer")
  firstView.unmount()
  f.session.selectMachine("m2")
  const second = f.runtimes.open(f.second)
  const secondView = mountFleet(second)
  const secondAgents = useAgentSessionsStore(second.state)
  await secondView.fleet.refreshLocal()
  await secondAgents.refresh()
  await secondAgents.open("30")
  expect(secondAgents.views["30"]?.snapshot?.session.title).toBe("Conversation m2 revision 0")
  await second.api.agent.prepare!("retained-peer")

  f.emit({ type: "connection", connected: false })
  revision++
  f.catalog.mockClear()
  f.emit({ type: "connection", connected: true })
  await flushPromises()

  expect(f.catalog).toHaveBeenCalledWith("team-1", "m1")
  expect(f.catalog).toHaveBeenCalledWith("team-1", "m2")
  expect(firstView.fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m1 revision 1")
  expect(secondView.fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m2 revision 1")
  expect(firstAgents.sessions["30"]?.title).toBe("Conversation m1 revision 1")
  expect(secondAgents.sessions["30"]?.title).toBe("Conversation m2 revision 1")
  expect(firstAgents.views["30"]?.snapshot?.session.title).toBe("Conversation m1 revision 1")
  expect(secondAgents.views["30"]?.snapshot?.session.title).toBe("Conversation m2 revision 1")
  expect(firstAgents.drafts["30"]).toBe("Keep this draft")
  expect(f.session.machineId.value).toBe("m2")
  expect(f.runtimes.opened.get("m1")).toBe(first)
  expect(f.runtimes.opened.get("m2")).toBe(second)
  expect(f.createPeer).toHaveBeenCalledTimes(2)
  expect(f.closePeer).not.toHaveBeenCalled()
})

test.each([false, true])("reconnect waits for a fresh roster before refreshing terminals (online=%s)", async online => {
  const f = await fixture()
  f.first.online = true
  await f.session.refreshMachines()
  const shells = [{ id: "shell1", title: "shell", cwd: "/code", cols: 80, rows: 24, status: "running" }]
  const rpc = vi.fn(async (_team: string, _machine: string, method: string) => (method === "terminalList" ? shells : []))
  Object.assign(f.central, { rpc })
  const runtime = f.runtimes.open(f.first)
  mountFleet(runtime)
  const terminals = useTerminalsStore(runtime.state)
  await terminals.refresh()
  expect(terminals.sessions).toEqual(shells)
  rpc.mockClear()

  const roster = Promise.withResolvers<Machine[]>()
  vi.mocked(f.central.machines).mockReturnValueOnce(roster.promise)
  f.emit({ type: "connection", connected: false })
  f.emit({ type: "connection", connected: true })
  await flushPromises()
  // An unrelated presence update runs the runtime watcher too; it is not a fresh roster.
  f.emit({ type: "presence", teamId: "team-1", machineId: "m2", online: true })
  await flushPromises()
  await terminals.refresh()
  expect(rpc).not.toHaveBeenCalled()
  expect(terminals.sessions).toEqual(shells)

  f.first.online = online
  roster.resolve(f.state.machines.map(machine => ({ ...machine })))
  await flushPromises()
  const terminalCalls = rpc.mock.calls.filter(call => call[2] === "terminalList")
  expect(terminalCalls).toHaveLength(online ? 1 : 0)
  if (!online) expect(rpc).not.toHaveBeenCalled()
  if (online) expect(terminalCalls[0]).toEqual(["team-1", "m1", "terminalList", {}])
  expect(terminals.sessions).toEqual(shells)
  expect(terminals.error).toBeNull()
})

test("reconnect follows up a terminal list read started before disconnection", async () => {
  const f = await fixture()
  f.first.online = true
  await f.session.refreshMachines()
  const pending = Promise.withResolvers<never[]>()
  const shells = [{ id: "shell1", title: "shell", cwd: "/code", cols: 80, rows: 24, status: "running" }]
  const list = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(shells)
  Object.assign(f.central, { rpc: async (_team: string, _machine: string, method: string) => method === "terminalList" ? list() : [] })
  const runtime = f.runtimes.open(f.first)
  mountFleet(runtime)
  const terminals = useTerminalsStore(runtime.state)
  const refresh = terminals.refresh()
  await flushPromises()
  expect(list).toHaveBeenCalledOnce()
  f.emit({ type: "connection", connected: false })
  f.emit({ type: "connection", connected: true })
  await flushPromises()
  pending.resolve([])
  await refresh
  expect(list).toHaveBeenCalledTimes(2)
  expect(terminals.sessions).toEqual(shells)
})

test("a machine first opened during reconnect also waits for the fresh roster", async () => {
  const f = await fixture()
  f.second.online = true
  await f.session.refreshMachines()
  const rpc = vi.fn(async () => [])
  Object.assign(f.central, { rpc })
  const roster = Promise.withResolvers<Machine[]>()
  vi.mocked(f.central.machines).mockReturnValueOnce(roster.promise)
  f.emit({ type: "connection", connected: false })
  f.emit({ type: "connection", connected: true })
  await flushPromises()
  const runtime = f.runtimes.open(f.session.machines.value.find(machine => machine.id === "m2")!)
  mountFleet(runtime)
  await useTerminalsStore(runtime.state).refresh()
  expect(rpc).not.toHaveBeenCalled()

  f.second.online = false
  roster.resolve(f.state.machines.map(machine => ({ ...machine })))
  await flushPromises()
  expect(rpc).not.toHaveBeenCalled()
  expect(runtime.api.agent.history!.available()).toBe(false)
})

test("a failed reconnect roster keeps terminals cached until a later successful refresh", async () => {
  const f = await fixture()
  f.first.online = true
  await f.session.refreshMachines()
  const rpc = vi.fn(async (_team: string, _machine: string, _method: string, _params: unknown) => [])
  Object.assign(f.central, { rpc })
  const runtime = f.runtimes.open(f.first)
  mountFleet(runtime)
  vi.mocked(f.central.machines).mockRejectedValueOnce(new Error("Roster unavailable"))
  f.emit({ type: "connection", connected: false })
  f.emit({ type: "connection", connected: true })
  await flushPromises()
  await useTerminalsStore(runtime.state).refresh()
  expect(rpc).not.toHaveBeenCalled()
  expect(f.session.notice.value).toBe("Roster unavailable")

  await f.session.refreshMachines()
  await flushPromises()
  expect(rpc.mock.calls.filter(call => call[2] === "terminalList")).toEqual([["team-1", "m1", "terminalList", {}]])
  expect(f.session.notice.value).toBeUndefined()
})

test("a roster refresh reconciles an inactive machine after missed presence without closing its peer", async () => {
  const f = await fixture()
  const first = f.runtimes.open(f.first)
  const changed = vi.fn()
  first.api.catalog.onChanged(changed)
  await first.api.agent.prepare!("retained-peer")
  f.session.selectMachine("m2")
  f.runtimes.open(f.second)
  f.emit({ type: "connection", connected: false })
  Object.assign(f.state.machines[0]!, { online: true, name: "Renamed first", lastSeenAt: "2026-10-29T12:00:00Z" })
  f.emit({ type: "connection", connected: true })
  await flushPromises()

  expect(f.session.machineId.value).toBe("m2")
  expect(f.runtimes.opened.get("m1")).toBe(first)
  expect(first.api.agent.history!.available()).toBe(true)
  expect(await first.api.desktop.target()).toMatchObject({ name: "Renamed first", online: true })
  expect(first.api.target!.lastSeen).toBe("2026-10-29T12:00:00Z")
  expect(changed).toHaveBeenCalledOnce()
  expect(f.closePeer).not.toHaveBeenCalled()
  await f.session.refreshMachines()
  await flushPromises()
  expect(changed).toHaveBeenCalledOnce()

  // Both the direct event and the account's in-place roster update reach this
  // adapter, but the catalog needs only one refresh for the presence change.
  f.emit({ type: "presence", teamId: "team-1", machineId: "m1", online: false })
  await flushPromises()
  expect(first.api.agent.history!.available()).toBe(false)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(f.closePeer).not.toHaveBeenCalled()
})

test("removing an opened machine releases only its own peer and stores", async () => {
  const f = await fixture()
  const first = f.runtimes.open(f.first)
  const second = f.runtimes.open(f.second)
  await first.api.agent.prepare!("same-local-peer")
  await second.api.agent.prepare!("same-local-peer")

  await f.session.removeMachine("m1")
  await nextTick()

  expect([...f.runtimes.opened.keys()]).toEqual(["m2"])
  expect(f.closePeer).toHaveBeenCalledExactlyOnceWith("peer-m1")
  expect(f.runtimes.open(f.second)).toBe(second)
  const events = vi.fn()
  second.api.agent.onEvent(events)
  f.emit({ type: "peerRevoked", peerId: "peer-m2", reason: "revoked" })
  expect(events).toHaveBeenCalledWith({ sessionId: "same-local-peer", kind: "error", error: "revoked" })
})

test.each(["team", "sign-out", "shell"] as const)("leaving the %s scope releases all retained machine peers and views", async reason => {
  const f = await fixture()
  const first = f.runtimes.open(f.first)
  const second = f.runtimes.open(f.second)
  const firstView = mountFleet(first)
  const secondView = mountFleet(second)
  f.runtimes.sidebarScrollTop = 120
  await first.api.agent.prepare!("same-local-peer")
  await second.api.agent.prepare!("same-local-peer")

  if (reason === "team") await f.session.selectTeam("team-2")
  else if (reason === "sign-out") await f.session.signOut()
  else f.scope.stop()
  await flushPromises()

  expect(f.runtimes.opened.size).toBe(0)
  if (reason !== "shell") expect(f.runtimes.sidebarScrollTop).toBe(0)
  expect(firstView.root.childElementCount).toBe(0)
  expect(secondView.root.childElementCount).toBe(0)
  expect(f.closePeer.mock.calls.map(([id]) => id).sort()).toEqual(["peer-m1", "peer-m2"])
  const events = vi.fn()
  first.api.agent.onEvent(events)
  f.emit({ type: "peerRevoked", peerId: "peer-m1", reason: "revoked" })
  expect(events).not.toHaveBeenCalled()
})

test("propagates the outer app's injected UiShell into isolated machine apps without creating a fallback shell", async () => {
  const previousDefault = getActiveUiShell()
  const uiShell = createUiShellContainer({ plugins: [] })
  await uiShell.start()
  configureDefaultUiShell(undefined)
  const first = machineFixture("m1", "team-1", "First", false)
  const fake = fakeCentral({ machines: [first] })
  const session = createAccountSession(fake.central)
  await flushPromises()
  const state = createPinia()
  let observedShell: UiShellHandle | undefined
  let unmountChild: (() => void) | undefined
  const childRoot = document.createElement("div")
  document.body.append(childRoot)

  const Host = defineComponent({
    setup() {
      const runtimes = createMachineRuntimes(
        getClient(), session, useAppearanceStore(state), useOutlineAudioStore(state), useMachineBatteriesStore(state),
      )
      const runtime = runtimes.open(first)
      unmountChild = runtime.mount(defineComponent({
        setup() {
          observedShell = useUiShell()
          return () => h("div")
        },
      }), childRoot)
      return () => h("div")
    },
  })

  const hostWrapper = mount(Host, {
    global: {
      plugins: [state],
      provide: { [uiShellInjectionKey as symbol]: uiShell },
    },
  })
  try {
    expect(observedShell).toBe(uiShell)
    expect(getActiveUiShell()).toBeUndefined()
  } finally {
    unmountChild?.()
    childRoot.remove()
    hostWrapper.unmount()
    session.dispose()
    disposePinia(state)
    configureDefaultUiShell(previousDefault)
    await uiShell.dispose()
  }
})

test("binds an opened runtime's Pinia context before mount on an account-only web host", async () => {
  const previousHost = getHost()
  const f = await fixture("web", false, false)
  const webHost: HostApi = {
    platform: "web",
    central: f.central,
    settings: previousHost.settings,
    locale: previousHost.locale,
  }
  configureClient(webHost)
  const outerPinia = createPinia()
  setActivePinia(outerPinia)
  cleanups.push(() => {
    configureClient(previousHost)
    disposePinia(outerPinia)
  })

  const second = f.runtimes.open(f.second)
  expect(getActivePinia()).toBe(outerPinia)

  // Simulate a cross-machine reactive read (such as useSessionReference) running
  // after opened.set() and before MachineSidebarSurface's onMounted calls mount().
  const fleet = useFleetStore(second.state)
  const agents = useAgentSessionsStore(second.state)
  expect(fleet.targetId).toBe("m2")
  expect(fleet.localDesktopTarget.online).toBe(false)
  expect(fleet.findSession).toBeTypeOf("function")
  expect(fleet.refreshViews).toBeTypeOf("function")
  expect(agents.isWorking).toBeTypeOf("function")

  const root = document.createElement("div")
  document.body.append(root)
  const unmount = second.mount(MachineSidebarContent, root)
  cleanups.push(() => { unmount(); root.remove() })
  await flushPromises()

  expect(f.catalog).toHaveBeenCalledWith("team-1", "m2")
  expect(fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m2")
})

test("pre-mount store reads bind to the opened machine adapter rather than a machine-capable outer host", async () => {
  const f = await fixture()
  const second = f.runtimes.open(f.second)
  const fleet = useFleetStore(second.state)
  await fleet.refreshLocal()

  expect(fleet.targetId).toBe("m2")
  expect(f.catalog).toHaveBeenCalledWith("team-1", "m2")
  expect(fleet.findWorkspace("20")?.workspace.name).toBe("Workspace m2")
})
