import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { h } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import AgentConversation from "../components/session/AgentConversation.vue"
import SessionConversationPane from "../components/session/SessionConversationPane.vue"
import { i18n } from "../i18n/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useConversationReadingStore } from "../stores/conversation-reading.ts"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import SessionView from "./SessionView.vue"

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); localStorage.clear() })

test.each(["active", "archived"] as const)("a search result in an %s session waits for history, opens a collapsed assistant message, and locates another message", async archiveState => {
  const pinia = createPinia()
  setActivePinia(pinia)
  cleanup.push(() => disposePinia(pinia))
  const agents = useAgentSessionsStore()
  vi.spyOn(agents, "open").mockResolvedValue()
  const snapshot = agentSnapshot()
  snapshot.session.archiveState = archiveState
  const input = agentInput({ state: "delivered", turnId: "70" })
  snapshot.inputs = [input]
  snapshot.turns = [{ id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "completed", startedAt: "2026-10-31T12:00:00Z", endedAt: "2026-10-31T12:01:00Z" }]
  agents.views["30"] = { snapshot, events: [], loading: true, error: null, historySeq: "0", snapshotSeq: "5" }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: SessionView }] })
  await router.push("/sessions/30?entry=message-2")
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const wrapper = mount(SessionView, {
    props: { sessionId: "30" }, attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: {
      PaneHeader: { template: "<header><slot /></header>" }, AgentOutline: true,
      AgentContent: { props: ["content"], template: "<div>{{ content.map(block => block.text ?? '').join('') }}</div>" },
    } },
  })
  cleanup.push(() => wrapper.unmount())
  await flushPromises()
  expect(scroll).not.toHaveBeenCalled()
  agents.views["30"]!.events = [
    agentEvent(1, "input", input),
    agentEvent(2, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Earlier reply" } } }),
    agentEvent(3, "acp", { sessionId: "provider-session", update: { sessionUpdate: "tool_call", toolCallId: "read", title: "Read file", status: "completed" } }),
    agentEvent(4, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final reply" } } }),
    agentEvent(5, "turn", snapshot.turns[0]!),
  ]
  agents.views["30"]!.loading = false
  await flushPromises()
  const reply = wrapper.get('[data-conversation-entry="message-2"]')
  expect(reply.text()).toBe("Earlier reply")
  expect(reply.attributes("data-conversation-located")).toBe("true")
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center", behavior: "instant" })

  agents.views["30"]!.events.push(agentEvent(6, "input", input))
  await flushPromises()
  expect(scroll).toHaveBeenCalledOnce()
  await router.push("/sessions/30?entry=input-40")
  await flushPromises()
  expect(reply.attributes("data-conversation-located")).toBeUndefined()
  expect(wrapper.get('[data-conversation-entry="input-40"]').attributes("data-conversation-located")).toBe("true")
  expect(scroll).toHaveBeenCalledTimes(2)
})

test.each([
  { scrollUp: 0, hitRemainsVisible: true, anchor: "the centered search hit" },
  { scrollUp: 32, hitRemainsVisible: true, anchor: "the visible hit at the reader's chosen offset" },
  { scrollUp: 600, hitRemainsVisible: false, anchor: "the reader's new position after scrolling away" },
  { scrollUp: 0, hitRemainsVisible: true, returnToBottom: true, anchor: "the bottom after the reader returns to it with the search hit still visible" },
])("measuring a tall virtual neighbor preserves $anchor", async ({ scrollUp, hitRemainsVisible, returnToBottom }) => {
  const measured = new Map<Element, (height: number) => void>()
  vi.stubGlobal("ResizeObserver", class {
    callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) { this.callback = callback }
    observe(row: Element) {
      if (!row.hasAttribute("data-conversation-row")) return
      measured.set(row, height => {
        const size = [{ blockSize: height, inlineSize: 600 }]
        this.callback([{ target: row, borderBoxSize: size, contentBoxSize: size,
          devicePixelContentBoxSize: size, contentRect: new DOMRect(0, 0, 600, height) }], this)
      })
    }
    unobserve(row: Element) { measured.delete(row) }
    disconnect() {}
  })
  cleanup.push(() => vi.unstubAllGlobals())
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(80)

  const projection = Array.from({ length: 24 }, (_, index) => [
    { id: `input-${index}`, kind: "input" as const, input: agentInput({ id: String(index), state: "delivered" }) },
    { id: `message-${index}`, kind: "message" as const, role: "assistant" as const,
      content: [{ type: "text" as const, text: `Answer ${index}` }] },
  ]).flat()
  const pinia = createPinia()
  const sizes = useConversationReadingStore(pinia).session("30").rowHeights
  for (const row of projection) sizes.set(row.kind === "input" ? row.id : `response-${row.id}`, 80)
  cleanup.push(() => disposePinia(pinia))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/30", component: SessionConversationPane }] })
  await router.push("/sessions/30")
  const wrapper = mount(SessionConversationPane, {
    props: { sessionId: "30", readingId: "30", ready: true }, attachTo: document.body,
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
    slots: { default: ({ focusedEntry }: { focusedEntry?: string }) => h(AgentConversation, { sessionId: "30", projection, locateEntry: focusedEntry }) },
  })
  cleanup.push(() => wrapper.unmount())
  await flushPromises()

  const viewport = wrapper.get<HTMLElement>("[data-session-scroll-viewport]").element
  const list = wrapper.get<HTMLElement>("ol").element
  const height = () => parseFloat(list.style.paddingTop || list.style.height)
  Object.defineProperty(viewport, "scrollHeight", { get: height })
  function scroll(top: number) {
    viewport.scrollTop = top
    viewport.dispatchEvent(new Event("scroll"))
  }
  vi.spyOn(viewport, "scrollTo").mockImplementation((options?: number | ScrollToOptions, y?: number) => {
    scroll(typeof options === "number" ? y! : options?.top ?? 0)
  })
  const messageIndex = returnToBottom ? 22 : 12
  const entryId = `message-${messageIndex}`
  const targetIndex = 2 * messageIndex + 1
  // Enlarge a row above the fold, or below the search hit at the end.
  const neighborIndex = returnToBottom ? targetIndex + 1 : targetIndex - 3
  const row = (index: number) => wrapper.get<HTMLElement>(`[data-conversation-row][data-index="${index}"]`).element
  const hitTop = () => parseFloat(row(targetIndex).style.top) - viewport.scrollTop
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    expect(this.dataset.conversationEntry).toBe(entryId)
    scroll(viewport.scrollTop + hitTop() + 40 - 200)
  })
  scroll(0)
  await flushPromises()
  expect(wrapper.find(`[data-index="${targetIndex}"]`).exists()).toBe(false)
  await router.push({ path: "/sessions/30", query: { entry: entryId } })
  await vi.waitFor(() => expect(wrapper.find("[data-conversation-located]").exists()).toBe(true))
  expect(hitTop()).toBe(160)
  if (returnToBottom || scrollUp) scroll(returnToBottom ? viewport.scrollHeight - viewport.clientHeight : viewport.scrollTop - scrollUp)
  await flushPromises()
  const previousTop = viewport.scrollTop
  const previousHeight = height()
  measured.get(row(neighborIndex))!(380)
  await vi.waitFor(() => expect(height()).toBe(previousHeight + 300))
  if (returnToBottom) expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight)
  else if (hitRemainsVisible) expect(hitTop()).toBe(160 + scrollUp)
  else expect(viewport.scrollTop).toBe(previousTop)
})
