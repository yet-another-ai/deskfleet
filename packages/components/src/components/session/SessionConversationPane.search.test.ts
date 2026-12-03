import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { h } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { SESSION_SEARCH_HIGHLIGHT_ACTIVE, SESSION_SEARCH_HIGHLIGHT_ALL } from "../../services/session-search.ts"
import { agentInput } from "../../test/agent.ts"
import type { ConversationEntry } from "../../services/agent-conversation.ts"
import AgentConversation from "./AgentConversation.vue"
import SessionConversationPane from "./SessionConversationPane.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const cleanup: (() => void)[] = []

beforeEach(() => { i18n.global.locale.value = "en-US"; setActivePinia(pinia = createPinia()) })
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  wrapper?.unmount(); wrapper = undefined
  if (pinia) { disposePinia(pinia); pinia = undefined }
  vi.restoreAllMocks()
  await flushPromises()
})

async function mountPane(projection: ConversationEntry[], readingId = "session-1") {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", component: SessionConversationPane }] })
  await router.push(`/sessions/${readingId}`)
  wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: { readingId, sessionId: readingId, ready: true },
    global: {
      plugins: [pinia!, router, i18n],
      stubs: {
        ReadingSpotlight: true,
        AgentContent: { props: ["content"], template: "<div>{{ content.map(b => b.type === 'text' ? b.text : (b.type === 'resource' && 'text' in b.resource ? b.resource.text : '')).join('\\n') }}</div>" },
      },
    },
    slots: { default: ({ focusedEntry }: { focusedEntry?: string }) => h(AgentConversation, { sessionId: readingId, projection, locateEntry: focusedEntry }) },
  })
  await flushPromises()
  return wrapper
}

const ctrlF = (target: EventTarget = window) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }))

test("Ctrl+F expands collapsed thoughts, navigates matches, and manages CSS highlights", async () => {
  const highlights = new Map<string, { priority?: number; ranges: Range[] }>()
  class FakeHighlight { priority = 0; ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges } }
  const prevCss = globalThis.CSS
  vi.stubGlobal("Highlight", FakeHighlight)
  vi.stubGlobal("CSS", { escape: prevCss?.escape ?? ((s: string) => s), highlights: { set: (k: string, v: FakeHighlight) => highlights.set(k, v), delete: (k: string) => highlights.delete(k) } })
  cleanup.push(() => vi.unstubAllGlobals())
  const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})

  const view = await mountPane([
    { id: "input-1", kind: "input", input: agentInput({ id: "1", content: [{ type: "text", text: "Find hidden alpha" }] }) },
    { id: "thought-1", kind: "message", role: "thought", turnId: "t1", content: [{ type: "text", text: "Internal alpha reasoning" }] },
    { id: "answer-1", kind: "message", role: "assistant", turnId: "t1", content: [{ type: "text", text: "Visible final reply" }] },
    { id: "turn-1", kind: "turn", turn: { id: "t1", state: "completed" } },
  ])
  expect(view.text()).not.toContain("Internal alpha reasoning")

  ctrlF(); await flushPromises()
  const searchBar = view.get("[data-session-search-bar]")
  const input = searchBar.get("input")
  await input.setValue("alpha")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(searchBar.get("[role=status]").text()).toBe("1 of 2")

  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(searchBar.get("[role=status]").text()).toBe("2 of 2")
  expect(view.text()).toContain("Internal alpha reasoning")
  expect(highlights.get(SESSION_SEARCH_HIGHLIGHT_ALL)?.ranges.length).toBeGreaterThanOrEqual(2)
  expect(highlights.get(SESSION_SEARCH_HIGHLIGHT_ACTIVE)?.priority).toBe(1)
  expect(highlights.get(SESSION_SEARCH_HIGHLIGHT_ACTIVE)?.ranges).toHaveLength(1)
  expect(scrollIntoView).toHaveBeenCalled()

  await input.trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(false)
  expect(highlights.size).toBe(0)
})

test("pins offscreen virtualized rows with fallback marker, ignores terminal Ctrl+F, and closes on session switch", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} })
  cleanup.push(() => vi.unstubAllGlobals())
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})

  const projection: ConversationEntry[] = Array.from({ length: 24 }, (_, i) => [
    { id: `input-${i}`, kind: "input" as const, input: agentInput({ id: String(i), content: [{ type: "text" as const, text: `Prompt ${i}` }] }) },
    { id: `message-${i}`, kind: "message" as const, role: "assistant" as const, content: [{ type: "text" as const, text: i === 3 ? "Offscreen secret target" : `Answer ${i}` }] },
  ]).flat()
  const view = await mountPane(projection)
  expect(view.text()).not.toContain("Offscreen secret target")

  const terminal = document.createElement("div")
  terminal.setAttribute("data-terminal-surface", "")
  document.body.appendChild(terminal)
  cleanup.push(() => terminal.remove())
  ctrlF(terminal); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(false)

  ctrlF(); await flushPromises()
  const input = view.get("[data-session-search-bar] input")
  await input.setValue("Offscreen secret target")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(view.get("[data-session-search-bar] [role=status]").text()).toBe("1 of 1")
  expect(view.text()).toContain("Offscreen secret target")
  expect(view.find('[data-conversation-entry="message-3"][data-search-located="true"]').exists()).toBe(true)

  await view.setProps({ readingId: "session-2", sessionId: "session-2" }); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(false)
})
