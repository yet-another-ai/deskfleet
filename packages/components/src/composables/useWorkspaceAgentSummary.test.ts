import { getClient } from "@deskfleet/client/platform"
import { remoteMachineClient } from "@deskfleet/client/remote"
import type { SuperMachineSummary } from "@deskfleet/protocol/super-agent"
import { flushPromises } from "@vue/test-utils"
import { effectScope } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { fakeCentral, machineFixture } from "../test/central.ts"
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
