import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, h, inject, nextTick, reactive, ref, shallowRef } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import type { AgentSessionView } from "../stores/agent-sessions-shared.ts"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { deferred } from "../test/desktop-media.ts"
import { useConversationHistory, type ConversationHistory } from "./useConversationHistory.ts"
import { printingConversationKey } from "./useConversationViewport.ts"

async function setup() {
  const snapshot = agentSnapshot()
  const view = reactive<AgentSessionView>({
    snapshot, historySeq: "40", snapshotSeq: "40", events: [agentEvent(40, "input", agentInput())],
    loading: false, error: null, hasEarlier: true,
  })
  const page = vi.fn<ConversationHistory["store"]["pageHistory"]>().mockResolvedValue(true)
  const finish = vi.fn<ConversationHistory["store"]["finishPrint"]>(() => { view.printing = false })
  const source = shallowRef<ConversationHistory | undefined>({ view, store: {
    pageHistory: page, finishPrint: finish, scanHistory: vi.fn(),
  } })
  const follow = ref(true)
  const scroller = ref<HTMLElement>()
  let history!: ReturnType<typeof useConversationHistory>
  const Transcript = defineComponent({
    setup() {
      const preparing = inject(printingConversationKey)!
      return () => h("span", preparing.value ? "complete" : "window")
    },
  })
  const wrapper = mount(defineComponent({
    setup() {
      history = useConversationHistory(() => source.value, scroller, follow)
      return () => h("div", { ref: scroller }, [h(Transcript)])
    },
  }), { attachTo: document.body })
  await nextTick()
  const print = vi.fn(() => wrapper.text())
  vi.stubGlobal("print", print)
  return { view, source, wrapper, history, follow, page, finish, print, root: scroller.value! }
}

function shortcut() {
  const event = new KeyboardEvent("keydown", { key: "p", ctrlKey: true, cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

afterEach(() => { vi.unstubAllGlobals() })

test("Ctrl+P waits for the entire transcript to render, prints once and releases the temporary reader", async () => {
  const { wrapper, view, page, finish, print } = await setup()
  try {
    const ready = deferred<void>()
    page.mockImplementation(async () => {
      await ready.promise
      view.printing = true
      return true
    })
    expect(shortcut()).toBe(true)
    shortcut()
    expect(page).toHaveBeenCalledExactlyOnceWith("30", "all")
    expect(print).not.toHaveBeenCalled()
    ready.resolve()
    await flushPromises()
    expect(print).toHaveReturnedWith("complete")
    expect(finish).toHaveBeenCalledExactlyOnceWith("30")
    expect(wrapper.text()).toBe("window")
    view.hasEarlier = false
    expect(shortcut()).toBe(false)
  } finally { wrapper.unmount() }
})

test("retrying a failed print prepares the pages again and actually opens the dialog", async () => {
  const { wrapper, view, history, page, print } = await setup()
  try {
    page.mockImplementationOnce(async () => { view.pageError = { message: "temporarily unavailable" }; return false })
      .mockImplementationOnce(async () => { view.pageError = undefined; view.printing = true; return true })
    shortcut()
    await flushPromises()
    expect(print).not.toHaveBeenCalled()
    await history.retry()
    expect(page).toHaveBeenNthCalledWith(2, "30", "all")
    expect(print).toHaveReturnedWith("complete")
  } finally { wrapper.unmount() }
})

test("leaving during print preparation cancels the old request without printing the next Session", async () => {
  const { wrapper, source, page, finish, print } = await setup()
  try {
    const ready = deferred<boolean>()
    page.mockReturnValueOnce(ready.promise)
    shortcut()
    source.value = undefined
    await nextTick()
    ready.resolve(true)
    await flushPromises()
    expect(finish).toHaveBeenCalledExactlyOnceWith("30")
    expect(print).not.toHaveBeenCalled()
  } finally { wrapper.unmount() }
})

test("cancelling after publication still settles the live end of a short page", async () => {
  const { wrapper, view, history, page, root, follow } = await setup()
  try {
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    view.hasLater = true
    follow.value = false
    page.mockImplementationOnce(async () => {
      view.hasLater = false
      history.cancelEdge()
      return true
    })
    expect(await history.page("later")).toBe(true)
    expect(follow.value).toBe(true)
  } finally { wrapper.unmount() }
})

test("a short page accepts an outward wheel while an automatic fill is still pending", async () => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    const read = deferred<void>()
    page.mockImplementationOnce(async (_id, _target, _prepare, active) => {
      view.paging = true
      await read.promise
      return active!()
    }).mockImplementationOnce(async () => { view.paging = false; return true })
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    const fill = history.page("fill")
    history.edge("earlier", new WheelEvent("wheel", { deltaY: -70 }))
    expect(page.mock.calls.map(call => call[1])).toEqual(["fill", "earlier"])
    read.resolve()
    expect(await fill).toBe(false)
  } finally { wrapper.unmount() }
})

test.each(["earlier", "later"] as const)("one %s gesture crosses folded subagent pages until there is room to scroll", async direction => {
  const { wrapper, view, history, page, root, follow } = await setup()
  try {
    const earlier = direction === "earlier"
    let height = 1800
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
    root.scrollTop = earlier ? 0 : 1200
    view.hasLater = !earlier
    let reads = 0
    page.mockImplementation(async () => {
      // Interleaved output joins an idle child whose disclosure is closed.
      reads++
      const seq = 40 + reads * (earlier ? -1 : 1)
      const event = agentEvent(seq, "acp", { sessionId: "child", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hidden" },
      } })
      if (earlier) view.events.unshift(event)
      else view.events.push(event)
      if (reads === 3) {
        height += 800
        if (earlier) root.scrollTop += 800
      }
      return true
    })
    history.edge(direction, new WheelEvent("wheel", { deltaY: earlier ? -120 : 120 }))
    await vi.waitFor(() => expect(reads).toBe(3))
    expect(page.mock.calls.map(call => call[1])).toEqual([direction, direction, direction])
    expect(follow.value).toBe(false)
  } finally { wrapper.unmount() }
})

test.each(["publication", "yield"] as const)("a folded prepend continues when the viewport grows during %s", async phase => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    let viewport = 600
    let content = 580
    Object.defineProperties(root, {
      clientHeight: { get: () => viewport },
      scrollHeight: { get: () => Math.max(viewport, content) },
    })
    vi.stubGlobal("scheduler", { postTask: async () => { viewport = 700 } })
    page.mockImplementationOnce(async () => {
      if (phase === "publication") viewport = 700
      content += 20
      view.events.unshift(agentEvent(39, "input", agentInput()))
      return true
    }).mockImplementationOnce(async () => {
      content += 800
      view.events.unshift(agentEvent(38, "input", agentInput()))
      return true
    })
    await history.page("earlier")
    await flushPromises()
    expect(page.mock.calls.map(call => call[1])).toEqual(["earlier", "earlier"])
    expect(root.scrollHeight).toBeGreaterThan(root.clientHeight)
  } finally { wrapper.unmount() }
})

test("a short page keeps the requested direction and stops when the cursor stalls", async () => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    view.events.push(agentEvent(41, "input", agentInput()))
    page.mockImplementationOnce(async () => {
      view.events.unshift(agentEvent(39, "input", agentInput()))
      // A new checkpoint gap also makes this short page eligible for a forward fill.
      view.hasLater = true
      return true
    })
    history.edge("earlier", new WheelEvent("wheel", { deltaY: -70 }))
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(2))
    expect(page.mock.calls.map(call => call[1])).toEqual(["earlier", "earlier"])
  } finally { wrapper.unmount() }
})

test("a live append during a hidden prepend leaves the top pageable", async () => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    let height = 1800
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
    page.mockImplementationOnce(async () => {
      view.events.unshift(agentEvent(39, "input", agentInput()))
      return true
    })
    vi.stubGlobal("scheduler", { postTask: async () => {
      view.events.push(agentEvent(41, "acp", { sessionId: "child", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live" },
      } }))
      height += 100
    } })
    await history.page("earlier")
    expect(page.mock.calls.map(call => call[1])).toEqual(["earlier", "earlier"])
  } finally { wrapper.unmount() }
})

test.each(["cancel", "reverse", "switch", "move", "resize", "fail", "prefetch"] as const)("a hidden page cannot continue after %s", async action => {
  const { wrapper, source, view, history, page, root } = await setup()
  try {
    let height = 1800
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
    if (action === "prefetch") root.scrollTop = 100
    vi.stubGlobal("scheduler", { postTask: async () => {
      if (action === "cancel") history.cancelEdge()
      if (action === "reverse") history.edge("later", new WheelEvent("wheel", { deltaY: 120 }))
      if (action === "switch") source.value = { ...source.value!, view: reactive({ ...view }) }
      if (action === "move") root.scrollTop = 100
      if (action === "resize") height += 800
    } })
    page.mockImplementationOnce(async () => {
      view.events.unshift(agentEvent(39, "input", agentInput()))
      return action !== "fail"
    })
    await history.page("earlier")
    await flushPromises()
    expect(page).toHaveBeenCalledTimes(1)
  } finally { wrapper.unmount() }
})

test.each(["earlier", "later"] as const)("a failed locate still allows paging %s", async direction => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    view.hasLater = true
    page.mockImplementationOnce(async () => { view.pageError = { message: "offline" }; return false })
    expect(await history.locate("message-2")).toBe(false)
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    history.edge(direction, new WheelEvent("wheel", { deltaY: direction === "earlier" ? -70 : 70 }))
    expect(page.mock.calls.map(call => call[1])).toEqual([{ seq: "2" }, direction])
  } finally { wrapper.unmount() }
})

test("a late restore cannot replace the next Session's retry action", async () => {
  const { wrapper, view, source, history, page } = await setup()
  try {
    const read = Promise.withResolvers<boolean>()
    page.mockReturnValueOnce(read.promise)
    const old = history.restore({ row: "input-12", seq: "2", offset: -20 })
    const snapshot = agentSnapshot()
    snapshot.session.id = "31"
    const next = reactive<AgentSessionView>({ ...view, snapshot })
    source.value = { ...source.value!, view: next }
    await nextTick()
    page.mockImplementationOnce(async () => {
      next.pageError = { message: "offline", direction: "earlier" }
      return false
    })
    await history.page("earlier")
    read.resolve(false)
    await old
    await history.retry()
    expect(page.mock.calls.map(([id, target]) => [id, target])).toEqual([
      ["30", { seq: "2" }], ["31", "earlier"], ["31", "earlier"],
    ])
  } finally { wrapper.unmount() }
})

test("an upward wheel supersedes a jump to latest waiting on missing events", async () => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    view.hasLater = true
    const read = Promise.withResolvers<void>()
    page.mockImplementationOnce(async (_id, _target, _prepare, mayPublish) => {
      view.paging = true
      await read.promise
      return mayPublish?.() !== false
    }).mockImplementationOnce(async () => { view.paging = false; return true })
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    const jump = history.page("latest")
    history.edge("earlier", new WheelEvent("wheel", { deltaY: -70 }))
    read.resolve()
    expect(await jump).toBe(false)
    expect(page.mock.calls.map(call => call[1])).toEqual(["latest", "earlier"])
  } finally { wrapper.unmount() }
})

test("an earlier page error does not block a wheel towards newer events", async () => {
  const { wrapper, view, history, page, root } = await setup()
  try {
    view.hasLater = true
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 600 } })
    page.mockImplementationOnce(async () => { view.pageError = { message: "offline", direction: "earlier" }; return false })
    history.edge("earlier", new WheelEvent("wheel", { deltaY: -70 }))
    await flushPromises()
    view.syncing = true
    page.mockImplementationOnce(async () => false)
    await history.page("later")
    view.syncing = false
    history.edge("earlier", new WheelEvent("wheel", { deltaY: -70 }))
    history.edge("later", new WheelEvent("wheel", { deltaY: 70 }))
    expect(page.mock.calls.map(call => call[1])).toEqual(["earlier", "later", "later"])
  } finally { wrapper.unmount() }
})

test("a failed edge read pauses automatic paging until retry, then permits moving back toward live events", async () => {
  const { wrapper, view, history, follow, root, page } = await setup()
  try {
    Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: 4000 } })
    page.mockImplementationOnce(async () => { view.pageError = { message: "offline", direction: "earlier" }; return false })
      .mockImplementationOnce(async () => { view.pageError = undefined; view.hasLater = true; return true })
    history.edge("earlier")
    await flushPromises()
    expect(follow.value).toBe(false)
    history.edge("earlier")
    expect(page).toHaveBeenCalledExactlyOnceWith("30", "earlier", undefined, expect.any(Function))
    await history.retry()
    expect(page).toHaveBeenNthCalledWith(2, "30", "earlier", undefined, expect.any(Function))
    root.scrollTop = 3300
    history.edge("later")
    expect(page).toHaveBeenCalledTimes(2)
    root.scrollTop = 3400
    history.edge("later")
    expect(page).toHaveBeenNthCalledWith(3, "30", "later", undefined, expect.any(Function))
  } finally { wrapper.unmount() }
})
