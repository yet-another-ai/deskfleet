import { DOMWrapper, flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import { i18n } from "../i18n/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import SessionView from "./SessionView.vue"

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  await flushPromises()
})

test.each([
  { archiveState: "active" as const, disabledActions: ["Rename session", "Archive session"] },
  { archiveState: "archived" as const, disabledActions: ["Restore session"] },
])("offline $archiveState session keeps ellipsis menu open for search while disabling mutating actions", async ({ archiveState, disabledActions }) => {
  i18n.global.locale.value = "en-US"
  const pinia = createPinia()
  setActivePinia(pinia)
  cleanup.push(() => disposePinia(pinia))

  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "open").mockResolvedValue()
  vi.spyOn(agents, "attend").mockResolvedValue(false)
  vi.spyOn(agents, "leave").mockResolvedValue()

  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, id: "30", archiveState }
  const input = agentInput({ id: "40", content: [{ type: "text", text: "Findable mobile needle" }], state: "delivered" })
  snapshot.inputs = [input]
  useFleetStore(pinia).localDesktopTarget.online = false
  agents.sessions["30"] = snapshot.session
  agents.views["30"] = { snapshot, events: [agentEvent(1, "input", input)], loading: false, error: null, historySeq: "1", snapshotSeq: "1" }

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }] })
  await router.push("/sessions/30")
  const view = mount(SessionView, {
    attachTo: document.body,
    props: { sessionId: "30" },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [windowHeaderActionsTargetKey as symbol]: null },
      stubs: { ReadingSpotlight: true, AgentOutline: true, AgentContent: { props: ["content"], template: "<div>{{ content.map(b => b.text ?? '').join('\\n') }}</div>" } },
    },
  })
  cleanup.push(() => view.unmount())
  await flushPromises()

  const trigger = view.get('button[aria-label="Session actions"]')
  expect(trigger.attributes("disabled")).toBeUndefined()
  await trigger.trigger("click")
  await flushPromises()

  const page = new DOMWrapper(document.body)
  const searchItem = page.get('[data-session-action="search"]')
  expect(searchItem.text()).toBe("Find in session")
  expect(searchItem.attributes("aria-disabled")).toBeUndefined()
  for (const label of disabledActions) {
    expect(page.findAll('[role="menuitem"]').find(item => item.text() === label)?.attributes("aria-disabled")).toBe("true")
  }

  await searchItem.trigger("click")
  await flushPromises()
  const searchBar = view.get("[data-session-search-bar]")
  const searchInput = searchBar.get("input")
  expect(document.activeElement).toBe(searchInput.element)
  await searchInput.setValue("needle")
  await searchInput.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(searchBar.get("[role=status]").text()).toBe("1 of 1")
})
