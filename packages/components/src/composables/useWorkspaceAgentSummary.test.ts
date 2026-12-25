import { getClient } from "@deskfleet/client/platform"
import { remoteMachineClient } from "@deskfleet/client/remote"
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
})

async function fixture() {
  const { central, emit } = fakeCentral({ machines: [machine] })
  const session = createAccountSession(central)
  const scope = effectScope()
  cleanup.push(() => scope.stop(), () => session.dispose())
  await flushPromises()
  useWorkspaceAgentMode().value = true
  const store = scope.run(() => createWorkspaceAgentSummary({ session }))!
  return { central, emit, scope, store }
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
  const savedUnread = JSON.parse(localStorage.getItem("deskfleet.workspace-agent.unread") ?? "{}") as Record<string, { delegatedCompletedSeqs?: Record<string, string> }>
  expect(savedUnread[unreadKey]?.delegatedCompletedSeqs).toEqual({ "w-good": "5" })
  localStorage.clear()
})
