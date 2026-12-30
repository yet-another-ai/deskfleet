import { mount } from "@vue/test-utils"
import { expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import ImagePreview from "./ImagePreview.vue"

const src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="

test("comment mode skips wheel zoom and click-to-focus", async () => {
  const wrapper = mount(ImagePreview, {
    props: { src, alt: "pixel", mode: "inline", commentMode: true },
    global: { plugins: [i18n] },
  })
  const wheel = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true })
  Object.defineProperty(wheel, "ctrlKey", { value: true })
  wrapper.get("[data-preview-canvas]").element.dispatchEvent(wheel)
  expect(wheel.defaultPrevented).toBe(false)
  await wrapper.get("img").trigger("click")
  expect(wrapper.emitted("focus")).toBeUndefined()
  wrapper.unmount()
})

test("inline wheel zoom requires Ctrl or Meta", async () => {
  const wrapper = mount(ImagePreview, {
    props: { src, alt: "pixel", mode: "inline" },
    global: { plugins: [i18n] },
  })
  const plain = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true })
  wrapper.get("[data-preview-canvas]").element.dispatchEvent(plain)
  expect(plain.defaultPrevented).toBe(false)
  const zoom = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true })
  Object.defineProperty(zoom, "ctrlKey", { value: true })
  wrapper.get("[data-preview-canvas]").element.dispatchEvent(zoom)
  await vi.waitFor(() => {
    expect(wrapper.get("[data-preview-stage]").attributes("style") ?? "").not.toMatch(/scale\(1\)/)
  })
  wrapper.unmount()
})
