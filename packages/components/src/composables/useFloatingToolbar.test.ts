import { mount } from "@vue/test-utils"
import { defineComponent, nextTick, ref } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { useFloatingToolbar } from "./useFloatingToolbar.ts"

const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport")
afterEach(() => {
  if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport)
  else Reflect.deleteProperty(window, "visualViewport")
})

test("a placed toolbar stays above the soft keyboard when the visual viewport shrinks", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 600, scale: 1, offsetTop: 0 })
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })

  const Host = defineComponent({
    setup() {
      const stage = ref<HTMLElement | null>(null)
      const toolbar = ref<HTMLElement | null>(null)
      const api = useFloatingToolbar(stage, toolbar)
      return { stage, toolbar, ...api }
    },
    template: `<div ref="stage"><div ref="toolbar" data-toolbar :style="position && { top: position.y + 'px' }" /></div>`,
  })
  const wrapper = mount(Host, { attachTo: document.body })
  const stage = wrapper.get("div").element
  const toolbar = wrapper.get("[data-toolbar]").element
  Object.defineProperties(stage, { clientWidth: { value: 800 }, clientHeight: { value: 600 } })
  Object.defineProperties(toolbar, { offsetWidth: { value: 200 }, offsetHeight: { value: 40 } })
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) })

  wrapper.vm.nudge(new KeyboardEvent("keydown", { key: "ArrowDown" }))
  for (let step = 0; step < 40; step++) wrapper.vm.nudge(new KeyboardEvent("keydown", { key: "ArrowDown" }))
  await expect.poll(() => wrapper.vm.position?.y, { timeout: 2000 }).toBe(548)

  viewport.height = 300
  viewport.dispatchEvent(new Event("resize"))
  await nextTick()
  expect(wrapper.vm.position?.y).toBe(248)
  wrapper.unmount()
})
