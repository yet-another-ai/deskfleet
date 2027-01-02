import { mount } from "@vue/test-utils"
import { h, nextTick, ref, shallowRef } from "vue"
import { expect, test, vi } from "vitest"
import { createConversationReading } from "../stores/conversation-reading.ts"
import { agentInput } from "../test/agent.ts"
import { capturePageOffset, transcriptNavigationKey, useConversationViewport, type TranscriptNavigation } from "./useConversationViewport.ts"

function box(parent: HTMLElement, data: Record<string, string>, top: number, height: number) {
  const element = document.createElement("div")
  Object.assign(element.dataset, data)
  element.getBoundingClientRect = () => new DOMRect(0, top, 600, height)
  parent.append(element)
  return element
}

test("a visible input above a rekeyed response cannot take its scroll anchor", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  box(root, { conversationRow: "input", conversationEntry: "input" }, -20, 80)
  const row = box(root, { conversationRow: "response-plan" }, 84, 316)
  box(row, { conversationEntry: "plan" }, 84, 64)
  box(row, { conversationEntry: "message" }, 148, 252)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-message" }, 84, 900)
  box(next, { conversationEntry: "message" }, 84, 900)
  expect(restore()).toBe(236)
})

test("an offscreen tool cannot hide its visible group when the other tools collapse", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  const row = box(root, { conversationRow: "response-plan" }, -300, 700)
  const group = box(row, { activityGroup: "tool-1" }, -120, 520)
  box(group, { conversationEntry: "tool-1" }, -80, 60)
  box(group, { conversationEntry: "tool-2" }, 10, 390)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-tools" }, -236, 900)
  box(next, { activityGroup: "tool-1" }, -56, 32)
  expect(restore()).toBe(364)
})

test("a surviving nested tool takes precedence over its group with the same ID", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  const row = box(root, { conversationRow: "response-plan" }, -300, 700)
  const group = box(row, { activityGroup: "tool-1" }, -40, 440)
  box(group, { conversationEntry: "tool-1" }, 20, 380)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-tools" }, -250, 900)
  const open = box(next, { activityGroup: "tool-1" }, 10, 460)
  box(open, { conversationEntry: "tool-1" }, 90, 380)
  expect(restore()).toBe(370)
})

test.each([false, true])("cancelling a virtual reveal stops its pending scroll writes (superseded=%s)", async superseded => {
  vi.useFakeTimers()
  const navigation = shallowRef<TranscriptNavigation>()
  const rows = shallowRef(Array.from({ length: 80 }, (_, index) => ({ id: String(index), kind: "input" as const, input: agentInput() })))
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(80)
  const wrapper = mount({
    setup() {
      useConversationViewport(rows, shallowRef(createConversationReading()), row => row.id, () => undefined)
      return () => h("div", { "data-session-scroll-viewport": "" }, [h("ol", { ref: "transcript" })])
    },
  }, { attachTo: document.body, global: { provide: { [transcriptNavigationKey as symbol]: navigation } } })
  try {
    await nextTick()
    const viewport = wrapper.element as HTMLElement
    let scrollHeight = 400
    Object.defineProperty(viewport, "scrollHeight", { get: () => scrollHeight })
    const active = ref(true)
    // The sizer has not committed yet. TanStack must retry a target beyond
    // the current range on a later animation frame.
    const first = navigation.value!.reveal("65", () => active.value)
    const newer = superseded ? navigation.value!.reveal("40") : undefined
    active.value = false
    scrollHeight = 12_000
    await vi.advanceTimersByTimeAsync(160)
    if (newer) {
      expect(viewport.scrollTop).toBeGreaterThan(0)
      viewport.dispatchEvent(new Event("scroll"))
      await vi.advanceTimersByTimeAsync(160)
      expect(await newer).toBe(true)
    } else {
      expect(viewport.scrollTop).toBe(0)
    }
    expect(await first).toBe(false)
  } finally {
    wrapper.unmount()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
