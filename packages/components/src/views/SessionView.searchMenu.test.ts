import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import { i18n } from "../i18n/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import SessionView from "./SessionView.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const page = () => new DOMWrapper(document.body)

beforeEach(() => {
  i18n.global.locale.value = "en-US"
  pinia = createPinia()
  setActivePinia(pinia)
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) {
    disposePinia(pinia)
    pinia = undefined
  }
  vi.restoreAllMocks()
  await flushPromises()
})

async function mountSessionView(options: { online: boolean; archived?: boolean }) {
  const fleet = useFleetStore(pinia!)
  const agents = useAgentSessionsStore(pinia!)
  vi.spyOn(agents, "open").mockResolvedValue()
  vi.spyOn(agents, "attend").mockResolvedValue(false)
  vi.spyOn(agents, "leave").mockResolvedValue()

  const snapshot = agentSnapshot()
  snapshot.session = {
    ...snapshot.session,
    id: "30",
    title: "Mobile search session",
    archiveState: options.archived ? "archived" : "active",
  }
  const input = agentInput({ id: "40", content: [{ type: "text", text: "Findable mobile needle" }], state: "delivered" })
  snapshot.inputs = [input]

  fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: options.online }
  agents.sessions["30"] = snapshot.session
  agents.views["30"] = {
    snapshot,
    events: [agentEvent(1, "input", input)],
    loading: false,
    error: null,
    historySeq: "1",
    snapshotSeq: "1",
  }

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }],
  })
  await router.push("/sessions/30")

  wrapper = mount(SessionView, {
    attachTo: document.body,
    props: { sessionId: "30" },
    global: {
      plugins: [pinia!, router, i18n],
      provide: { [windowHeaderActionsTargetKey as symbol]: null },
      stubs: {
        ReadingSpotlight: true,
        AgentOutline: true,
        AgentContent: {
          props: ["content"],
          template: "<div>{{ content.map(b => b.type === 'text' ? b.text : '').join('\\n') }}</div>",
        },
      },
    },
  })
  await flushPromises()
  return wrapper
}

test("top-bar ellipsis menu stays enabled offline so users can search while mutating actions are disabled", async () => {
  const view = await mountSessionView({ online: false })
  const trigger = view.get('button[aria-label="Session actions"]')
  expect(trigger.attributes("disabled")).toBeUndefined()

  await trigger.trigger("click")
  await flushPromises()

  const searchItem = page().get('[data-session-action="search"]')
  expect(searchItem.text()).toBe("Find in session")
  expect(searchItem.attributes("disabled")).toBeUndefined()

  const items = page().findAll('[role="menuitem"]')
  const renameItem = items.find(item => item.text() === "Rename session")!
  const archiveItem = items.find(item => item.text() === "Archive session")!
  expect(renameItem.attributes("aria-disabled")).toBe("true")
  expect(archiveItem.attributes("aria-disabled")).toBe("true")

  await searchItem.trigger("click")
  await flushPromises()

  const searchBar = view.get("[data-session-search-bar]")
  const input = searchBar.get("input")
  expect(document.activeElement).toBe(input.element)
  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(searchBar.get("[role=status]").text()).toBe("1 of 1")
})

test("archived offline session still allows in-session search from the top-bar ellipsis menu", async () => {
  const view = await mountSessionView({ online: false, archived: true })
  const trigger = view.get('button[aria-label="Session actions"]')
  expect(trigger.attributes("disabled")).toBeUndefined()

  await trigger.trigger("click")
  await flushPromises()

  const items = page().findAll('[role="menuitem"]')
  const restoreItem = items.find(item => item.text() === "Restore session")!
  expect(restoreItem.attributes("aria-disabled")).toBe("true")

  await page().get('[data-session-action="search"]').trigger("click")
  await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(true)
})
