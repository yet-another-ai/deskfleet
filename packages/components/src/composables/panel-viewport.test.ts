import { mount } from "@vue/test-utils"
import { h, nextTick, shallowRef, useTemplateRef } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { useGitViewport } from "../components/details/useGitViewport.ts"
import { createConversationReading } from "../stores/conversation-reading.ts"
import { agentInput } from "../test/agent.ts"
import { useConversationViewport } from "./useConversationViewport.ts"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function transcript() {
  const rows = shallowRef(Array.from({ length: 80 }, (_, i) => ({ id: String(i), kind: "input" as const, input: agentInput() })))
  // Both panels start with measured 80px rows. Keep the target index
  // independent of the estimates for prompts that have never been mounted.
  const reading = createConversationReading()
  for (const row of rows.value) reading.rowHeights.set(row.id, 80)
  const { visible, height, measure } = useConversationViewport(rows, shallowRef(reading), row => row.id, () => undefined)
  return () => h("ol", { ref: "transcript", style: { height: height.value } }, visible.value.map(({ entry, index }) =>
    h("li", { key: entry.id, ref: measure, "data-index": index, "data-conversation-row": entry.id })))
}

function changes() {
  const viewport = useTemplateRef<HTMLElement>("viewport")
  const rows = Array.from({ length: 80 }, (_, i) => String(i))
  const { visible, measure } = useGitViewport(() => [{
    repository: { id: "repo" }, groups: [{ kind: "unstaged", count: rows.length, rows }],
  }], () => viewport.value, (_, __, row) => row, 80)
  return () => h("ol", { style: { height: visible.value.height } }, visible.value.sections[0]?.groups[0]?.rows.map(({ key, attrs }) =>
    h("li", { key, ref: measure, ...attrs })))
}

test.each([["Chat", transcript], ["Changes", changes]] as const)("%s retains its virtual rows while hidden and measures again after reattachment", async (_, renderList) => {
  vi.useFakeTimers()
  let height = 400
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => height ? 600 : 0)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height ? 80 : 0)
  const resize = new Map<Element, (height: number) => void>()
  vi.stubGlobal("ResizeObserver", class {
    callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) { this.callback = callback }
    observe(target: Element) {
      resize.set(target, height => {
        const width = target.clientWidth
        const size = [{ blockSize: height, inlineSize: width }]
        this.callback([{ target, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
          contentRect: new DOMRect(0, 0, width, height) }], this)
      })
    }
    unobserve(target: Element) { resize.delete(target) }
    disconnect() {}
  })
  const wrapper = mount({
    setup() {
      const list = renderList()
      return () => h("div", { "data-session-scroll-viewport": "", ref: "viewport" }, [h("div", [list()])])
    },
  }, { attachTo: document.body })
  try {
    const viewport = wrapper.element
    const parent = viewport.parentElement!
    const list = wrapper.get<HTMLElement>("ol").element
    await nextTick()
    viewport.scrollTop = 2400
    viewport.dispatchEvent(new Event("scroll"))
    await nextTick()
    const row = wrapper.get("li[data-index='30']").element
    const initial = parseInt(list.style.height)
    resize.get(row)!(150)
    await vi.advanceTimersByTimeAsync(32)
    const before = parseInt(list.style.height)
    expect(before).toBe(initial + 70)
    // Collapsing a dock group keeps its DOM connected.
    height = 0
    resize.get(viewport)!(0)
    resize.get(list.parentElement!)?.(0)
    resize.get(row)!(0)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.style.height).toBe(`${before}px`)
    expect(list.contains(row)).toBe(true)
    height = 400
    resize.get(viewport)!(height)
    await vi.advanceTimersByTimeAsync(32)
    // Switching tabs detaches the panel, then restores it at the same size.
    height = 0
    viewport.remove()
    resize.get(viewport)!(0)
    resize.get(row)!(0)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.contains(row)).toBe(true)
    parent.append(viewport)
    height = 400
    resize.get(viewport)!(height)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.contains(row)).toBe(true)
    expect(viewport.scrollTop).toBe(2400)
    resize.get(row)!(220)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.style.height).toBe(`${before + 70}px`)
    // An empty section really can measure zero while the panel is visible.
    resize.get(row)!(0)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.style.height).toBe(`${before - 150}px`)
    const count = list.children.length
    height = 1600
    resize.get(viewport)!(height)
    await vi.advanceTimersByTimeAsync(32)
    expect(list.children.length).toBeGreaterThan(count)
  } finally {
    wrapper.unmount()
  }
})
