import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { defineComponent, h, ref } from "vue"
import { createMemoryHistory, createRouter, RouterView } from "vue-router"
import { windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import { accountSessionKey } from "../composables/account-session-context.ts"
import { i18n } from "../i18n/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { agentSnapshot } from "../test/agent.ts"
import { billingFixture } from "../test/central.ts"
import { deferred } from "../test/desktop-media.ts"
import SessionView from "./SessionView.vue"
import SessionWorkspaceView from "./SessionWorkspaceView.vue"

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  await flushPromises()
})

test.each([
  { compact: false, switchRoute: false },
  { compact: false, switchRoute: true },
  { compact: true, switchRoute: false },
  { compact: true, switchRoute: true },
  { compact: true, switchRoute: true, returnToSource: true },
])("a delayed quota check only restores the selected Session ($compact, $switchRoute, $returnToSource)", async ({ compact, switchRoute, returnToSource = false }) => {
  i18n.global.locale.value = "en-US"
  const pinia = createPinia()
  setActivePinia(pinia)
  cleanup.push(() => disposePinia(pinia))
  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "open").mockResolvedValue()
  vi.spyOn(agents, "attend").mockResolvedValue(false)
  vi.spyOn(agents, "leave").mockResolvedValue()
  const restore = vi.spyOn(agents, "restore").mockResolvedValue()
  const fleet = useFleetStore(pinia)
  fleet.localDesktopTarget.online = true
  for (const id of ["30", "31"]) {
    const snapshot = agentSnapshot()
    snapshot.session = { ...snapshot.session, id, title: `Archived ${id}`, workspaceId: undefined, context: "directory", archiveState: "archived" }
    agents.sessions[id] = snapshot.session
    agents.views[id] = { snapshot, events: [], loading: false, error: null, historySeq: "1", snapshotSeq: "1" }
  }
  const gate = deferred<void>()
  const usage = (activeSessionCount: number) => {
    const b = billingFixture({ relayedBytes: "0", activeSessionCount, memberCount: 1 })
    return { ...b, limits: { ...b.limits, maxActiveSessions: 3 } }
  }
  const billing = vi.fn().mockResolvedValue(usage(3))
  const account = {
    account: ref({ user: { id: "U" } }), team: ref({ id: "T", role: "owner" }), teamId: ref("T"),
    machines: ref([]), localMachineId: ref(fleet.targetId), machineId: ref(fleet.targetId), central: { billing },
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionWorkspaceView, props: route => ({ sessionId: route.params.sessionId, compact }) }] })
  await router.push("/sessions/30")
  const view = mount(defineComponent({ render: () => h(RouterView) }), {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: { [windowHeaderActionsTargetKey as symbol]: null, [accountSessionKey as symbol]: account },
      stubs: { ReadingSpotlight: true, AgentOutline: true },
    },
  })
  cleanup.push(() => view.unmount())
  await flushPromises()
  await vi.waitFor(() => expect(view.findComponent(SessionView).exists()).toBe(true))
  expect(billing).toHaveBeenCalled()
  billing.mockClear().mockImplementation(async () => { await gate.promise; return usage(0) })
  const button = view.findAll("button").find(item => item.text() === i18n.global.t("agent.restore"))
  expect(button?.exists(), view.text()).toBe(true)
  expect(button!.attributes("disabled")).toBeUndefined()
  await button!.trigger("click")
  await button!.trigger("click")
  await flushPromises()
  expect(billing).toHaveBeenCalledTimes(1)
  expect(restore).not.toHaveBeenCalled()
  if (switchRoute) await router.push("/sessions/31")
  await flushPromises()
  const component = view.getComponent(SessionView)
  expect(component.props("sessionId")).toBe(switchRoute ? "31" : "30")
  if (returnToSource) {
    await router.push("/sessions/30")
    await flushPromises()
    expect(component.props("sessionId")).toBe("30")
  }
  gate.resolve()
  await flushPromises()
  if (switchRoute) expect(restore).not.toHaveBeenCalled()
  else expect(restore).toHaveBeenCalledExactlyOnceWith("30")
})
