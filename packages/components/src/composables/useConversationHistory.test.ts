import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, h, nextTick, reactive, ref, shallowRef } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import type { AgentSessionView } from "../stores/agent-sessions-shared.ts"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { deferred } from "../test/desktop-media.ts"
import { useConversationHistory, type ConversationHistory } from "./useConversationHistory.ts"

async function setup() {
  const snapshot = agentSnapshot()
  const view = reactive<AgentSessionView>({
    snapshot, historySeq: "40", snapshotSeq: "40", events: [agentEvent(40, "input", agentInput())],
    loading: false, error: null, hasEarlier: true,
  })
  const page = vi.fn<ConversationHistory["store"]["pageHistory"]>().mockResolvedValue(true)
  const scan = vi.fn<ConversationHistory["store"]["scanHistory"]>().mockResolvedValue(undefined)
  const source = shallowRef<ConversationHistory | undefined>({ view, store: {
    pageHistory: page, scanHistory: scan,
  } })
  const follow = ref(true)
  const scroller = ref<HTMLElement>()
  let history!: ReturnType<typeof useConversationHistory>
  const wrapper = mount(defineComponent({
    setup() {
      history = useConversationHistory(() => source.value, scroller, follow)
      return () => h("div", { ref: scroller }, "window")
    },
  }), { attachTo: document.body })
  await nextTick()
  return { view, source, wrapper, history, follow, page, scan, root: scroller.value! }
}

afterEach(() => { vi.unstubAllGlobals() })

test("a cancelled preview locate does not reveal a matching entry from an in-flight history scan", async () => {
  const { wrapper, history, page, scan } = await setup()
  try {
    const read = deferred<void>()
    scan.mockImplementationOnce(async (_session, visit) => {
      await read.promise
      visit([agentEvent(2, "input", agentInput({ id: "older-photo" }))])
    })
    let active = true
    const located = history.locate("input-older-photo", undefined, () => active)
    const stillScanning = scan.mock.calls[0]![2]!
    expect(stillScanning()).toBe(true)
    active = false
    expect(stillScanning()).toBe(false)
    read.resolve()
    expect(await located).toBe(false)
    expect(page).not.toHaveBeenCalled()
  } finally { wrapper.unmount() }
})

test("Ctrl+P and Cmd+P leave native browser printing untouched without scanning or loading offscreen history", async () => {
  const { wrapper, view, page, scan } = await setup()
  try {
    view.historySeq = view.snapshotSeq = "400"
    view.events = [agentEvent(400, "input", agentInput())]
    const print = vi.fn()
    vi.stubGlobal("print", print)
    for (const init of [{ ctrlKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent("keydown", { key: "p", cancelable: true, ...init })
      window.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    window.dispatchEvent(new Event("beforeprint"))
    window.dispatchEvent(new Event("afterprint"))
    await flushPromises()
    expect(page).not.toHaveBeenCalled()
    expect(scan).not.toHaveBeenCalled()
    expect(print).not.toHaveBeenCalled()
    expect(view.events).toHaveLength(1)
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

test.each([true, false])("retrying a failed preview locate respects its current activity (%s)", async activeAtRetry => {
  const { wrapper, view, history, page } = await setup()
  try {
    const active = ref(true)
    page.mockImplementationOnce(async () => { view.pageError = { message: "offline" }; return false })
    expect(await history.locate("message-2", undefined, () => active.value)).toBe(false)
    expect(view.pageError?.message).toBe("offline")
    active.value = activeAtRetry
    expect(view.pageError?.message).toBe(activeAtRetry ? "offline" : undefined)
    await history.retry()
    expect(page.mock.calls.map(call => call[1])).toEqual(activeAtRetry ? [{ seq: "2" }, { seq: "2" }] : [{ seq: "2" }])
  } finally { wrapper.unmount() }
})

test("a reader can retry a failed search result after the original search has ended", async () => {
  const { wrapper, view, history, page } = await setup()
  try {
    const searching = ref(true)
    const match = { rowId: "message-2", entryId: "message-2", seq: "2", index: 0, occurrenceInEntry: 0 }
    page.mockImplementationOnce(async () => { view.pageError = { message: "offline" }; return false })
    expect(await history.revealMatch(match, () => searching.value)).toBe(false)
    searching.value = false
    expect(view.pageError?.message).toBe("offline")
    await history.retry()
    expect(page.mock.calls.map(call => call[1])).toEqual([{ seq: "2" }, { seq: "2" }])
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
