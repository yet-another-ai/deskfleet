import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { h, reactive } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { sessionSearchHighlightNames } from "../../services/session-search.ts"
import { useConversationReadingStore } from "../../stores/conversation-reading.ts"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import type { ConversationHistory } from "../../composables/useConversationHistory.ts"
import { agentEvent, agentInput, agentSnapshot } from "../../test/agent.ts"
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

async function mountPane(projection: ConversationEntry[], readingId = "session-1", history?: ConversationHistory) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", component: SessionConversationPane }] })
  await router.push(`/sessions/${readingId}`)
  wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: { readingId, sessionId: readingId, ready: true, history },
    global: {
      plugins: [pinia!, router, i18n],
      stubs: {
        ReadingSpotlight: true,
        AgentContent: { props: ["content"], template: "<div>{{ content.map(b => b.type === 'text' ? b.text : (b.type === 'resource' && 'text' in b.resource ? b.resource.text : '')).join('\\n') }}</div>" },
      },
    },
    slots: { default: ({ focusedEntry }: { focusedEntry?: string }) => h(AgentConversation, {
      sessionId: readingId, locateEntry: focusedEntry,
      ...(history ? { snapshot: history.view.snapshot!, events: history.view.events } : { projection }),
    }) },
  })
  await flushPromises()
  return wrapper
}

const ctrlF = (target: EventTarget = window) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }))

test("loads the exact off-window hit, returns to the tail, then updates live matches without rescanning history", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "3"
  const message = (seq: number, turnId: string, text: string) => ({
    ...agentEvent(seq, "acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } as AgentEvent["payload"]),
    turnId,
  })
  const earlier = [message(1, "a", "unrelated"), message(2, "b", "old needle")]
  const latest = [message(3, "c", "new needle")]
  const view = reactive({ snapshot, events: latest, loading: false, error: null, historySeq: "3", snapshotSeq: "3", hasEarlier: true, hasLater: false })
  const scanHistory = vi.fn<ConversationHistory["store"]["scanHistory"]>(async (_, visit) => {
    if (visit(earlier)) visit(latest)
  })
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>(async (_, target) => {
    if (typeof target === "string") return false
    view.hasEarlier = target.seq === "3"
    view.hasLater = !view.hasEarlier
    view.events = view.hasLater ? earlier : latest
    return true
  })
  const pane = await mountPane([], "30", { view, store: { pageHistory, scanHistory, finishPrint: vi.fn() } })
  ctrlF(); await flushPromises()
  const bar = pane.get("[data-session-search-bar]")
  const input = bar.get("input")
  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(pageHistory).toHaveBeenCalledWith("30", { seq: "2" }, undefined, expect.any(Function))
  expect(pane.get("[data-search-located]").text()).toContain("old needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(pageHistory).toHaveBeenLastCalledWith("30", { seq: "3" }, undefined, expect.any(Function))
  expect(pane.get("[data-search-located]").text()).toContain("new needle")
  view.events.push(message(4, "c", " and a live needle"))
  await vi.waitFor(() => expect(bar.get("[role=status]").text()).toBe("2 of 3"))
  expect(scanHistory).toHaveBeenCalledTimes(1)
})

test.each(["close", "reverse", "retry"])("search page navigation respects reader intent on %s", async action => {
  const snapshot = agentSnapshot()
  const hit = agentInput({ id: "40", state: "delivered", acceptedSeq: "1", content: [{ type: "text", text: "needle" }] })
  const current = agentInput({ id: "41", state: "delivered", acceptedSeq: "2" })
  snapshot.inputs = [hit, current]
  snapshot.session.lastEventSeq = "3"
  const view = reactive({
    snapshot, events: [agentEvent(2, "input", current)], loading: false, error: null,
    historySeq: "3", snapshotSeq: "3", hasEarlier: true, hasLater: true, paging: false,
    pageError: undefined as { message: string } | undefined,
  })
  const pending = Promise.withResolvers<void>()
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>(async (_, target, _prepare, mayPublish) => {
    if (target === "later") return true
    view.paging = true
    await pending.promise
    view.paging = false
    if (mayPublish?.() === false) return false
    if (action === "retry" && !view.pageError) {
      view.pageError = { message: "Disconnected" }
      return false
    }
    view.pageError = undefined
    view.events = [agentEvent(1, "input", hit)]
    return true
  })
  const pane = await mountPane([], "30", { view, store: {
    pageHistory, finishPrint: vi.fn(), scanHistory: async (_, visit) => { visit([agentEvent(1, "input", hit)]) },
  } })
  ctrlF(); await flushPromises()
  const input = pane.get("[data-session-search-bar] input")
  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", { seq: "1" }, undefined, expect.any(Function))
  if (action === "close") await input.trigger("keydown", { key: "Escape" })
  else if (action === "reverse") {
    await pane.get("[data-session-scroll-viewport]").trigger("wheel", { deltaY: 70 })
    expect(pageHistory).toHaveBeenNthCalledWith(2, "30", "later", undefined, expect.any(Function))
  }
  pending.resolve()
  await flushPromises()
  expect(view.events.map(event => event.seq)).toEqual(["2"])
  expect(pane.find("[data-search-located]").exists()).toBe(false)
  if (action === "retry") {
    await pane.get('[role="status"] button').trigger("click")
    await flushPromises()
    expect(view.events.map(event => event.seq)).toEqual(["1"])
    expect(view.pageError).toBeUndefined()
  }
})

test("a cached preview waits for the authoritative suffix before restoring the reader's turn", async () => {
  const snapshot = agentSnapshot()
  const input = agentInput({ id: "40", state: "delivered", acceptedSeq: "2" })
  snapshot.inputs = [input]
  const view = reactive({
    snapshot, events: [] as AgentEvent[], loading: false, syncing: true, error: null,
    historySeq: "0", snapshotSeq: "40", hasEarlier: true,
  })
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>(async () => {
    view.events = [agentEvent(2, "input", input)]
    return true
  })
  useConversationReadingStore().session("30").scroll = {
    bottom: false, top: 230, anchor: { row: "input-40", seq: "2", offset: -17 },
  }
  await mountPane([], "30", { view, store: {
    pageHistory, finishPrint: vi.fn(), scanHistory: vi.fn(),
  } })
  expect(pageHistory).not.toHaveBeenCalled()
  view.historySeq = "40"
  view.syncing = false
  await flushPromises()
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", { seq: "2" }, undefined, expect.any(Function))
  expect(wrapper!.get("[data-session-scroll-viewport]").element.scrollTop).toBe(17)
})

async function shortHistory() {
  const snapshot = agentSnapshot()
  const input = agentInput({ state: "delivered", acceptedSeq: "2" })
  snapshot.inputs = [input]
  snapshot.session.lastEventSeq = "3"
  const view = reactive({
    snapshot, events: [agentEvent(2, "input", input)], loading: false, error: null,
    historySeq: "3", snapshotSeq: "3", hasEarlier: true, hasLater: true, paging: false,
  })
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>().mockResolvedValue(true)
  const pane = await mountPane([], "30", { view, store: { pageHistory, finishPrint: vi.fn(), scanHistory: vi.fn() } })
  const root = pane.get<HTMLElement>("[data-session-scroll-viewport]")
  return { view, pane, root, pageHistory }
}

function observeTranscriptRows() {
  const measurements = new Map<Element, (height: number) => void>()
  vi.stubGlobal("ResizeObserver", class {
    callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) { this.callback = callback }
    observe(row: Element) {
      if (!row.hasAttribute("data-conversation-row")) return
      measurements.set(row, height => {
        const size = [{ blockSize: height, inlineSize: 600 }]
        this.callback([{ target: row, borderBoxSize: size, contentBoxSize: size,
          devicePixelContentBoxSize: size, contentRect: new DOMRect(0, 0, 600, height) }], this)
      })
    }
    unobserve(row: Element) { measurements.delete(row) }
    disconnect() {}
  })
  cleanup.push(() => vi.unstubAllGlobals())
  return (row: Element, height: number) => measurements.get(row)!(height)
}

test.each([false, true])("a pending bottom write survives a layout clamp unless the reader scrolls (gesture: %s)", async gesture => {
  const { root, pane, view } = await shortHistory()
  view.hasEarlier = view.hasLater = false
  let height = 2700
  const viewport = root.element
  Object.defineProperties(viewport, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
  vi.spyOn(viewport, "scrollTo").mockImplementation(() => { viewport.scrollTop = height - 600 })
  await pane.setProps({ revision: 1 })
  expect(viewport.scrollTop).toBe(2100)
  // A completed reply folds work, then finishes layout before scroll fires.
  viewport.scrollTop = 2050
  height += 100
  if (gesture) await root.trigger("wheel", { deltaY: -50 })
  await root.trigger("scroll")
  expect(viewport.scrollTop).toBe(gesture ? 2050 : 2200)
  expect(useConversationReadingStore().session("30").scroll?.bottom).toBe(!gesture)
})

test.each(["wheel", "PageUp", "nested output", "zoom"])("streaming between %s and the scroll event respects the reader's destination", async gesture => {
  const { root, pane, view } = await shortHistory()
  view.hasEarlier = view.hasLater = false
  let height = 2700
  const viewport = root.element
  Object.defineProperties(viewport, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
  vi.spyOn(viewport, "scrollTo").mockImplementation(() => { viewport.scrollTop = height - 600 })
  await pane.setProps({ revision: 1 })
  await root.trigger("scroll")
  expect(viewport.scrollTop).toBe(2100)
  if (gesture === "nested output") {
    const output = document.createElement("div")
    output.style.overflowY = "auto"
    Object.defineProperties(output, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } })
    viewport.append(output)
    output.scrollTop = 180
    output.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -70 }))
  } else if (gesture === "PageUp") await root.trigger("keydown", { key: "PageUp" })
  else await root.trigger("wheel", { deltaY: -70, ctrlKey: gesture === "zoom" })

  const moved = gesture === "wheel" || gesture === "PageUp"
  if (moved) viewport.scrollTop -= 70
  // A child update reaches Vue before Chromium delivers the scroll event.
  height += 90
  await pane.setProps({ revision: 2 })
  expect(viewport.scrollTop).toBe(moved ? 2030 : 2190)
  await root.trigger("scroll")
  expect(useConversationReadingStore().session("30").scroll?.bottom).toBe(!moved)
})

test("a wheel prepend preserves the actual row through subsequent reflow and reader input", async () => {
  const measure = observeTranscriptRows()
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(80)
  const { root, view, pageHistory } = await shortHistory()
  const last = view.snapshot.inputs[0]!
  last.acceptedSeq = "7"
  view.events = [agentEvent(7, "input", last)]
  view.historySeq = view.snapshotSeq = view.snapshot.session.lastEventSeq = "7"
  await flushPromises()
  const viewport = root.element
  const list = root.get<HTMLElement>("ol").element
  const row = root.get<HTMLElement>(`[data-conversation-row="input-${last.id}"]`).element
  let extra = 0
  const layout = () => (list.querySelectorAll("[data-conversation-row]").length - 1) * 104 + extra
  const rowTop = () => layout() - viewport.scrollTop
  vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, rowTop(), 600, 80))
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 400))
  Object.defineProperty(viewport, "scrollHeight", { get: () => 435 + layout() })
  expect(viewport.scrollHeight - viewport.clientHeight).toBe(35)
  viewport.scrollTop = 0
  const before = rowTop()
  pageHistory.mockImplementationOnce(async () => {
    const inputs = Array.from({ length: 6 }, (_, i) => agentInput({ id: String(i + 1), acceptedSeq: String(i + 1), state: "delivered" }))
    view.snapshot.inputs.unshift(...inputs)
    view.events = [...inputs.map((input, i) => agentEvent(i + 1, "input", input)), ...view.events]
    view.hasEarlier = false
    return true
  })
  await root.trigger("wheel", { deltaY: -70 })
  await flushPromises()
  expect(viewport.scrollTop).toBeGreaterThan(35)
  expect(rowTop()).toBe(before)
  await root.trigger("scroll")

  expect(root.get(`[data-conversation-row="input-${last.id}"]`).element).toBe(row)
  expect(list.style.paddingTop).toBe("")
  expect(row.style.position).toBe("")
  // An image above the reader adds more than a screen of real height.
  const joined = viewport.scrollTop
  const preceding = root.get('[data-conversation-row="input-6"]').element
  extra = 700
  measure(preceding, 780)
  await vi.waitFor(() => expect(viewport.scrollTop).toBe(joined + 700))
  expect(rowTop()).toBe(before)
  await root.trigger("scroll")

  // Continue into the preceding row while it is still settling. The
  // retained input should move by exactly the reader's scroll distance.
  viewport.scrollTop -= 80
  await root.trigger("scroll")
  extra = 0
  measure(preceding, 80)
  await vi.waitFor(() => expect(viewport.scrollTop).toBe(joined - 80))
  expect(rowTop()).toBe(before + 80)
})

test.each([
  "append", "remove plan", "trim first chunk", "collapsed tools", "only group visible",
])("paging through one response keeps new text below the reader on %s", async change => {
  let height = 680
  const measure = observeTranscriptRows()
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-conversation-row") ? height : 400
  })
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: number | ScrollToOptions, y?: number) {
    const top = typeof options === "number" ? y! : options?.top ?? 0
    this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, top))
  })
  const { root, view, pageHistory, pane } = await shortHistory()
  const chunk = (seq: number) => agentEvent(seq, "acp", { sessionId: "provider", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Paragraph ${seq}\n\n` },
  } })
  const groupOnly = change === "only group visible"
  const tools = change === "collapsed tools" || groupOnly
  const removePlan = change === "remove plan" || tools
  const trim = change === "trim first chunk"
  view.events = trim ? [chunk(1), chunk(2)] : [chunk(2)]
  if (removePlan) {
    view.snapshot.session.lastEventSeq = view.historySeq = view.snapshotSeq = tools ? "6" : "4"
    view.events.unshift(agentEvent(1, "acp", { sessionId: "provider", update: {
      sessionUpdate: "plan_update", plan: { type: "markdown", planId: "a", content: "Plan" },
    } }))
  }
  if (tools) {
    for (const seq of [3, 4]) view.events.push(agentEvent(seq, "acp", { sessionId: "provider", update: {
      sessionUpdate: "tool_call", toolCallId: String(seq), title: "Inspect", kind: "read", status: "completed",
    } }))
  }
  await flushPromises()
  const viewport = root.element
  if (tools) expect(root.get("[data-activity-trigger]").attributes("aria-expanded")).toBe("false")
  if (trim) expect(root.get("[data-conversation-row]").attributes("data-conversation-row")).toBe("response-message-1")
  if (removePlan) {
    expect(root.get("[data-conversation-row]").attributes("data-conversation-row")).toBe("response-plan-1")
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === viewport) return new DOMRect(0, 0, 600, 400)
      const visible = groupOnly ? this.hasAttribute("data-activity-group") : this.dataset.conversationEntry === "message-2"
      if (!visible) return new DOMRect()
      const planHeight = view.hasLater ? 64 : 0
      if (groupOnly) return new DOMRect(0, planHeight + 480 - viewport.scrollTop, 600, 32)
      return new DOMRect(0, planHeight - viewport.scrollTop, 600, height - planHeight)
    })
  }
  Object.defineProperty(viewport, "scrollHeight", { get: () => height })
  viewport.scrollTop = 280
  await root.trigger("scroll")
  await flushPromises()
  pageHistory.mockClear().mockImplementationOnce(async (_, _target, _prepare, mayPublish) => {
    if (mayPublish?.() === false) return false
    height += 950
    if (trim) view.events.shift()
    if (removePlan) view.events.push(agentEvent(tools ? 5 : 3, "acp", { sessionId: "provider", update: {
      sessionUpdate: "plan_removed", planId: "a",
    } }))
    view.events.push(chunk(Number(view.historySeq)))
    view.hasLater = false
    return true
  })
  await root.trigger("wheel", { deltaY: 120 })
  await flushPromises()
  measure(root.get("[data-conversation-row]").element, height)
  expect(useConversationReadingStore().session("30").rowHeights.get("response-message-2")).toBe(1630)
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "later", undefined, expect.any(Function))
  expect(root.findAll("[data-conversation-row]")).toHaveLength(1)
  expect(root.get("[data-conversation-row]").attributes("data-conversation-row")).toBe("response-message-2")
  expect(viewport.scrollTop).toBe(removePlan ? 216 : 280)
  expect(pane.find("[data-scroll-to-bottom]").exists()).toBe(true)
})

async function reachLastPage(height: number, target: "later" | "latest") {
  const reading = useConversationReadingStore().session("30")
  reading.scroll = { top: 0, bottom: false, anchor: { row: "input-40", seq: "2", offset: 0 } }
  const { view, pane, root, pageHistory } = await shortHistory()
  const row = root.get("[data-conversation-row]").element
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 80))
  Object.defineProperties(root.element, {
    clientHeight: { value: 600 }, scrollHeight: { get: () => view.hasLater ? 600 : height },
  })
  pageHistory.mockImplementationOnce(async () => {
    const input = agentInput({ id: "41", state: "delivered", acceptedSeq: "3" })
    view.snapshot.inputs.push(input)
    view.events.push(agentEvent(3, "input", input))
    view.hasLater = false
    return true
  })
  if (target === "later") await root.trigger("wheel", { deltaY: 70 })
  else await pane.get("[data-scroll-to-bottom]").trigger("click")
  await flushPromises()
  return { pane, root, reading, pageHistory }
}

test.each(["later", "latest"] as const)("a short %s page resumes following and fills earlier history without a scroll event", async target => {
  const { pane, reading, pageHistory } = await reachLastPage(600, target)
  expect(pageHistory.mock.calls.map(call => call[1])).toEqual([target, "fill"])
  expect(pane.find("[data-scroll-to-bottom]").exists()).toBe(false)
  expect(reading.scroll).toMatchObject({ top: 0, bottom: true })
  expect(reading.scroll?.anchor).toBeUndefined()
})

test("a checkpoint gap at the live bottom exposes the latest action without moving the reader", async () => {
  const { view, pane, root, pageHistory } = await shortHistory()
  Object.defineProperties(root.element, { clientHeight: { value: 600 }, scrollHeight: { value: 1400 } })
  const row = root.get("[data-conversation-row]").element
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -800, 600, 1400))
  view.hasLater = false
  root.element.scrollTop = 800
  await root.trigger("scroll")
  expect(pane.find("[data-scroll-to-bottom]").exists()).toBe(false)

  // A reconnect or printing across a trim leaves the same rows in place.
  view.hasLater = true
  await flushPromises()
  expect(pageHistory).not.toHaveBeenCalled()
  expect(root.element.scrollTop).toBe(800)
  const reading = useConversationReadingStore().session("30")
  expect(reading.scroll).toMatchObject({ bottom: false, anchor: { seq: "2" } })

  pageHistory.mockImplementationOnce(async () => { view.hasLater = false; return true })
  await pane.get("[data-scroll-to-bottom]").trigger("click")
  await flushPromises()
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "latest", undefined, expect.any(Function))
  expect(reading.scroll?.bottom).toBe(true)
})

test("a taller last page keeps the reader at the join until they scroll to the bottom", async () => {
  const { pane, root, reading, pageHistory } = await reachLastPage(1800, "later")
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "later", undefined, expect.any(Function))
  expect(pane.find("[data-scroll-to-bottom]").exists()).toBe(true)
  expect(root.element.scrollTop).toBe(0)
  expect(reading.scroll?.bottom).toBe(false)
})

test("a wheel can leave a short page and reverse at the joining edge without a scroll event", async () => {
  const { view, pane, root, pageHistory } = await shortHistory()
  let height = 600
  Object.defineProperties(root.element, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
  await root.trigger("wheel", { deltaY: -70 })
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "earlier", undefined, expect.any(Function))
  height = 1800
  root.element.scrollTop = 1200
  await root.trigger("wheel", { deltaY: -70 })
  await root.trigger("wheel", { deltaY: 70, ctrlKey: true })
  expect(pageHistory).toHaveBeenCalledTimes(1)
  await root.trigger("wheel", { deltaY: 70 })
  expect(pageHistory).toHaveBeenNthCalledWith(2, "30", "later", undefined, expect.any(Function))
  view.paging = true
  await root.trigger("wheel", { deltaY: 70 })
  expect(pageHistory).toHaveBeenCalledTimes(2)
  expect(pane.text()).not.toContain("Restoring conversation")
})

test("wheel paging waits for a nested tool output to reach the requested edge", async () => {
  const { root, pageHistory } = await shortHistory()
  const output = document.createElement("div")
  output.style.overflowY = "auto"
  Object.defineProperties(output, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } })
  root.element.append(output)
  const wheel = (deltaY: number) => output.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }))
  output.scrollTop = 180
  wheel(-70)
  wheel(70)
  expect(pageHistory).not.toHaveBeenCalled()
  output.scrollTop = 0
  wheel(-70)
  await flushPromises()
  output.scrollTop = 400
  wheel(70)
  expect(pageHistory.mock.calls.map(call => call[1])).toEqual(["earlier", "later"])
})

test("jumping to the attached live end supersedes an unresolved saved position", async () => {
  const snapshot = agentSnapshot()
  const old = agentInput({ id: "40", state: "delivered", acceptedSeq: "2" })
  const live = agentInput({ id: "41", state: "delivered", acceptedSeq: "3" })
  snapshot.inputs = [old, live]
  snapshot.session.lastEventSeq = "3"
  const view = reactive({
    snapshot, events: [agentEvent(3, "input", live)], loading: false, error: null,
    historySeq: "3", snapshotSeq: "3", hasEarlier: true, hasLater: false, paging: false,
  })
  const read = Promise.withResolvers<void>()
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>(async (_, target, _prepare, mayPublish) => {
    if (target === "latest") { view.paging = false; return true }
    view.paging = true
    await read.promise
    if (mayPublish?.() === false) return false
    view.events = [agentEvent(2, "input", old)]
    view.hasLater = true
    view.paging = false
    return true
  })
  const reading = useConversationReadingStore().session("30")
  reading.scroll = { bottom: false, top: 230, anchor: { row: "input-40", seq: "2", offset: -17 } }
  const pane = await mountPane([], "30", { view, store: {
    pageHistory, finishPrint: vi.fn(), scanHistory: vi.fn(),
  } })
  expect(view.paging).toBe(true)
  await pane.get("[data-scroll-to-bottom]").trigger("click")
  await flushPromises()
  const waiting = view.paging
  read.resolve()
  await flushPromises()
  expect(view.events.map(event => event.seq)).toEqual(["3"])
  expect(waiting).toBe(false)
  expect(reading.scroll?.bottom).toBe(true)
  expect(pane.get("[data-session-scroll-viewport]").element.scrollTop).toBe(0)
})

test("jumping to the attached live end cancels a pending prepend before the spring runs", async () => {
  const { root, view, pane, pageHistory } = await shortHistory()
  view.hasLater = false
  const pending = Promise.withResolvers<boolean>()
  pageHistory.mockReturnValueOnce(pending.promise)
  await root.trigger("wheel", { deltaY: -70 })
  const mayPublish = pageHistory.mock.calls[0]![3]!
  expect(mayPublish()).toBe(true)
  await pane.get("[data-scroll-to-bottom]").trigger("click")
  expect(mayPublish()).toBe(false)
  expect(pageHistory).toHaveBeenCalledTimes(1)
  pending.resolve(false)
  await flushPromises()
})

test("a short transcript accepts paging keys and vertical swipes without stealing control keys", async () => {
  const { root, pageHistory } = await shortHistory()
  const button = document.createElement("button")
  root.element.append(button)
  button.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " " }))
  await root.trigger("keydown", { key: "ArrowUp", metaKey: true })
  expect(pageHistory).not.toHaveBeenCalled()
  await root.trigger("keydown", { key: "PageUp" })
  await root.trigger("keydown", { key: "PageDown" })
  for (const clientY of [200, 0]) {
    await root.trigger("touchstart", { touches: [{ clientX: 10, clientY: 100 }] })
    await root.trigger("touchmove", { touches: [{ clientX: 10, clientY }] })
    await root.trigger("touchend", { touches: [] })
  }
  expect(pageHistory.mock.calls.map(call => call[1])).toEqual(["earlier", "later", "earlier", "later"])
})

test("dragging a text selection on a short page does not replace the selected content", async () => {
  const { root, pageHistory } = await shortHistory()
  const text = document.createTextNode("Keep this selection")
  root.element.append(text)
  const selection = window.getSelection()!
  try {
    await root.trigger("touchstart", { touches: [{ clientX: 10, clientY: 100 }] })
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, text.length)
    selection.addRange(range)
    await root.trigger("touchmove", { touches: [{ clientX: 10, clientY: 200 }] })
    await root.trigger("touchend", { touches: [] })
    expect(selection.toString()).toBe(text.data)
    expect(pageHistory).not.toHaveBeenCalled()
  } finally { selection.removeAllRanges() }
})

test.each(["extend", "reverse"])("reading ahead publishes only while scrolling in the requested direction (%s)", async action => {
  const { view, root, pageHistory } = await shortHistory()
  const next = agentInput({ id: "41", acceptedSeq: "3", state: "delivered" })
  view.snapshot.inputs.push(next)
  view.events.push(agentEvent(3, "input", next))
  view.hasLater = false
  await flushPromises()
  const viewport = root.element
  Object.defineProperties(viewport, { clientHeight: { value: 600 }, scrollHeight: { value: 2600 } })
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 600))
  const rows = root.findAll("[data-conversation-row]")
  vi.spyOn(rows[0]!.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -100, 600, 500))
  vi.spyOn(rows[1]!.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 600, 600))
  const read = Promise.withResolvers<void>()
  let published = false
  pageHistory.mockImplementationOnce(async (_, _target, _prepare, mayPublish) => {
    await read.promise
    published = mayPublish!()
    return published
  })
  for (const top of [1200, 700]) {
    viewport.scrollTop = top
    await root.trigger("scroll")
  }
  expect(pageHistory).not.toHaveBeenCalled()
  viewport.scrollTop = 500
  await root.trigger("scroll")
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "earlier", undefined, expect.any(Function))
  if (action === "reverse") await root.trigger("wheel", { deltaY: 90 })
  read.resolve()
  await flushPromises()
  expect(published).toBe(action === "extend")
})

test.each([700, 680])("a prepend does not page back when the first scroll event reports %i px", async top => {
  const snapshot = agentSnapshot()
  const events = [1, 2, 3].map(seq => {
    const input = agentInput({ id: String(seq), state: "delivered", acceptedSeq: String(seq) })
    snapshot.inputs.push(input)
    return agentEvent(seq, "input", input)
  })
  snapshot.session.lastEventSeq = "3"
  const view = reactive({ snapshot, events: events.slice(1), loading: false, error: null, historySeq: "3", snapshotSeq: "3", hasEarlier: true, hasLater: false })
  const pageHistory = vi.fn<ConversationHistory["store"]["pageHistory"]>(async (_, target) => {
    if (target !== "earlier") return false
    view.events = events.slice(0, 2)
    view.hasEarlier = false
    view.hasLater = true
    return true
  })
  const pane = await mountPane([], "30", { view, store: { pageHistory, finishPrint: vi.fn(), scanHistory: vi.fn() } })
  const root = pane.get<HTMLElement>("[data-session-scroll-viewport]")
  Object.defineProperties(root.element, { clientHeight: { value: 600 }, scrollHeight: { value: 1300 } })
  root.element.scrollTop = 100
  await root.trigger("scroll")
  root.element.scrollTop = 50
  await root.trigger("scroll")
  expect(pageHistory).not.toHaveBeenCalled()
  const retained = root.get<HTMLElement>('[data-conversation-row="input-2"]').element
  const next = root.get<HTMLElement>('[data-conversation-row="input-3"]').element
  vi.spyOn(next, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 700 - root.element.scrollTop, 600, 676))
  vi.spyOn(root.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 600))
  vi.spyOn(retained, "getBoundingClientRect").mockImplementation(() =>
    new DOMRect(0, Number(retained.dataset.index) * 700 - root.element.scrollTop, 600, 676))
  root.element.scrollTop = 0
  await root.trigger("scroll")
  await flushPromises()
  expect(root.element.scrollTop).toBe(700)
  // The browser may coalesce the adjustment and a further upward scroll.
  root.element.scrollTop = top
  await root.trigger("scroll")
  expect(pageHistory).toHaveBeenCalledExactlyOnceWith("30", "earlier", undefined, expect.any(Function))
  root.element.scrollTop = 660
  await root.trigger("scroll")
  root.element.scrollTop = 700
  await root.trigger("scroll")
  expect(pageHistory).toHaveBeenNthCalledWith(2, "30", "later", undefined, expect.any(Function))
})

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
  const names = sessionSearchHighlightNames("session-1")
  expect(highlights.get(names.all)?.ranges.length).toBeGreaterThanOrEqual(2)
  expect(highlights.get(names.active)?.priority).toBe(1)
  expect(highlights.get(names.active)?.ranges).toHaveLength(1)
  expect(scrollIntoView).toHaveBeenCalled()

  const activeRange = highlights.get(names.active)!.ranges[0]!
  const unchangedRow = view.get('[data-conversation-entry="input-1"]').element
  const original = highlights.get(names.all)!.ranges.find(range => unchangedRow.contains(range.startContainer))
  expect(original).toBeDefined()
  await view.get("[data-session-scroll-viewport]").trigger("scroll")
  activeRange.startContainer.textContent = "alpha alpha"
  await vi.waitFor(() => expect(highlights.get(names.all)?.ranges).toHaveLength(3))
  expect(highlights.get(names.all)?.ranges).toContain(original)

  await input.trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(false)
  expect(highlights.size).toBe(0)
})

test("closing session search restores the previously focused control", async () => {
  const view = await mountPane([
    { id: "input-1", kind: "input", input: agentInput({ id: "1", content: [{ type: "text", text: "alpha" }] }) },
  ])
  const composer = document.createElement("textarea")
  document.body.append(composer)
  composer.focus()
  ctrlF(); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(true)
  await view.get("[data-session-search-bar] input").trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(view.find("[data-session-search-bar]").exists()).toBe(false)
  expect(document.activeElement).toBe(composer)
  composer.remove()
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

test("renders overview ruler markers for active/inactive matches and hides on empty, invalid regex, no matches, or close", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const view = await mountPane([
    { id: "input-1", kind: "input", input: agentInput({ id: "1", content: [{ type: "text", text: "First needle" }] }) },
    { id: "answer-1", kind: "message", role: "assistant", turnId: "t1", content: [{ type: "text", text: "Second needle" }] },
    { id: "turn-1", kind: "turn", turn: { id: "t1", state: "completed" } },
  ])
  expect(view.find("[data-session-search-markers]").exists()).toBe(false)

  ctrlF(); await flushPromises()
  const searchBar = view.get("[data-session-search-bar]")
  const input = searchBar.get("input")
  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()

  let ticks = view.findAll("[data-session-search-marker]")
  expect(ticks).toHaveLength(2)
  expect(ticks[0]!.attributes("data-active")).toBe("true")
  expect(ticks[1]!.attributes("data-active")).toBeUndefined()
  expect(ticks[0]!.attributes("style")).toContain("top: 8.62%")
  expect(ticks[1]!.attributes("style")).toContain("top: 58.62%")

  // Cached rowHeights reactively refine tick positions.
  const heights = useConversationReadingStore(pinia!).session("session-1").rowHeights
  heights.set("input-1", 200)
  heights.set("response-answer-1", 600)
  await flushPromises()
  ticks = view.findAll("[data-session-search-marker]")
  expect(ticks[0]!.attributes("style")).toContain("top: 12.5%")
  expect(ticks[1]!.attributes("style")).toContain("top: 62.5%")

  // Advancing active match moves the active tick.
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  ticks = view.findAll("[data-session-search-marker]")
  expect(ticks[0]!.attributes("data-active")).toBeUndefined()
  expect(ticks[1]!.attributes("data-active")).toBe("true")

  // No matches hides ruler.
  await input.setValue("nonexistent-token")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(false)

  // Invalid regex hides ruler.
  const regexToggle = searchBar.get('button[aria-label="Use regular expression"]')
  await regexToggle.trigger("click")
  await input.setValue("[")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(false)

  // Clearing query hides ruler; restoring query shows it again; Escape hides it.
  await regexToggle.trigger("click")
  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(true)

  await input.setValue(""); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(false)

  await input.setValue("needle")
  await input.trigger("keydown", { key: "Enter" }); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(true)

  await input.trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(view.find("[data-session-search-markers]").exists()).toBe(false)
})
