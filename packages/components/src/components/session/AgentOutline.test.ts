import { mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { expect, test, vi } from "vitest"
import { useOutlineAudioStore } from "../../stores/outline-audio.ts"
import AgentOutline from "./AgentOutline.vue"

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
