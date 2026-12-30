import { mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { expect, test, vi } from "vitest"
import { useOutlineAudioStore } from "../../stores/outline-audio.ts"
import { agentInput, agentSnapshot } from "../../test/agent.ts"
import AgentOutline from "./AgentOutline.vue"

test("the outline can select an off-page turn without mounting the whole snapshot", async () => {
  const snapshot = agentSnapshot()
  snapshot.inputs = Array.from({ length: 1000 }, (_, index) => agentInput({
    id: String(index), state: "delivered", content: [{ type: "text", text: `Prompt ${index}` }],
  }))
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160)
  const view = mount(AgentOutline, {
    attachTo: document.body,
    props: { paged: true, snapshot, projection: [{ id: "input-999", kind: "input", input: snapshot.inputs[999]! }] },
    global: { plugins: [createPinia()] },
  })
  try {
    await view.vm.$nextTick()
    const list = view.get("ol")
    Object.defineProperty(list.element, "scrollHeight", { value: 8000 })
    list.element.scrollTop = 4000
    await list.trigger("scroll")
    expect(view.findAll("li").length).toBeLessThan(50)
    await view.get('[aria-label="Prompt 500"]').trigger("click")
    expect(view.emitted("select")).toEqual([["input-500"]])
  } finally {
    view.unmount()
    height.mockRestore()
  }
})

test("the active row scrolls to the nearest edge of the outline list", async () => {
  const view = mount(AgentOutline, { global: { plugins: [createPinia()] } })
  try {
    const list = view.get("ol").element
    Object.defineProperty(list, "clientHeight", { value: 60 })
    for (const [index, row] of view.findAll("li").entries()) {
      Object.defineProperties(row.element, { offsetTop: { value: index * 10 }, offsetHeight: { value: 10 } })
    }

    await view.setProps({ active: "preview-15" })
    expect(list.scrollTop).toBe(90)
    await view.setProps({ active: "preview-12" })
    expect(list.scrollTop).toBe(90)
    await view.setProps({ active: "preview-4" })
    expect(list.scrollTop).toBe(30)
  } finally {
    view.unmount()
  }
})

test("touch scrub waits for a hold or movement before selecting", async () => {
  vi.useFakeTimers()
  const view = mount(AgentOutline, { attachTo: document.body, global: { plugins: [createPinia()] } })
  try {
    const list = view.get("ol").element
    Object.defineProperty(list, "getBoundingClientRect", { value: () => ({ top: 0, bottom: 120, left: 0, right: 40, height: 120, width: 40, x: 0, y: 0, toJSON() {} }) })
    Object.defineProperty(list, "scrollHeight", { value: 120 })
    const down = new PointerEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 8, clientY: 4, isPrimary: true, bubbles: true })
    list.dispatchEvent(down)
    expect(view.emitted("select")).toBeUndefined()
    list.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: 8, clientY: 4, isPrimary: true, bubbles: true }))
    expect(view.emitted("select")?.[0]?.[0]).toBe("preview-1")

    list.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 8, clientY: 4, isPrimary: true, bubbles: true }))
    await vi.advanceTimersByTimeAsync(160)
    expect(view.emitted("select")?.at(-1)?.[0]).toBe("preview-1")
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

test("RGB audio preview uses compositor scaleX and omits background-color CSS transition", async () => {
  const pinia = createPinia()
  const audio = useOutlineAudioStore(pinia)
  // jsdom's CSS parser drops oklch() values; return an sRGB value to verify inline DOM writes.
  const colorSpy = vi.spyOn(audio, "color").mockReturnValue("rgb(12, 34, 56)")
  const view = mount(AgentOutline, {
    props: { preview: true, rgb: true },
    global: { plugins: [pinia] },
  })
  try {
    const bar = view.get("ol li span").element as HTMLSpanElement
    expect(colorSpy).toHaveBeenCalled()
    expect(bar.className).toContain("transition-[height")
    expect(bar.className).not.toContain("background-color")
    expect(bar.style.transform).toMatch(/^scaleX\([0-9.]+\)$/)
    expect(bar.style.backgroundColor).toBe("rgb(12, 34, 56)")

    await view.setProps({ rgb: false })
    expect(bar.className).toContain("background-color")
    expect(bar.style.backgroundColor).toBe("")
  } finally {
    colorSpy.mockRestore()
    view.unmount()
  }
})
