import { mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import MobileViewFrame from "./MobileViewFrame.vue"

interface FakeAnim {
  keyframes: PropertyIndexedKeyframes
  options: KeyframeAnimationOptions
  onfinish: (() => void) | null
  cancel: ReturnType<typeof vi.fn>
}

let wrapper: VueWrapper
let created: FakeAnim[]

beforeEach(() => {
  created = []
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation((keyframes, options) => {
    const anim: FakeAnim = {
      keyframes: (keyframes && !Array.isArray(keyframes) ? keyframes : {}) as PropertyIndexedKeyframes,
      options: (typeof options === "object" && options ? options : {}) as KeyframeAnimationOptions,
      onfinish: null,
      cancel: vi.fn(),
    }
    created.push(anim)
    return anim as unknown as Animation
  })
  wrapper = mount(MobileViewFrame, { props: {
    title: "Chat", active: true, preview: false, sourceWidth: 390, sourceHeight: 800,
    x: 0, y: 0, scale: 1, closable: false, busy: false, direct: false, scrollOrigin: 0,
  }, global: { plugins: [i18n] } })
})
afterEach(() => { wrapper.unmount(); vi.restoreAllMocks() })

const transform = () => wrapper.get<HTMLElement>("[data-view-surface]").element.style.transform

test("drives both surface and label via animejs WAAPI linear() spring and handles mid-flight reversal", async () => {
  await wrapper.setProps({ x: 16, y: 48, scale: 0.28, preview: true })
  expect(created).toHaveLength(2)
  expect(created[0]!.keyframes.transform).toEqual(["translate3d(0px, 0px, 0) scale(1)", "translate3d(16px, 48px, 0) scale(0.28)"])
  expect(created[1]!.keyframes.transform).toEqual(["translate3d(0px, -32px, 0)", "translate3d(16px, 16px, 0)"])
  expect(String(created[0]!.options.easing)).toMatch(/^linear\(/u)
  expect(wrapper.emitted("motion")?.at(-1)).toEqual([true])

  // Reverse mid-flight and settle back to full-screen.
  await wrapper.setProps({ x: 0, y: 0, scale: 1, preview: false })
  expect(created).toHaveLength(4)
  expect(created[0]!.cancel).toHaveBeenCalled()
  expect(created[2]!.keyframes.transform).toEqual([expect.any(String), "translate3d(0px, 0px, 0) scale(1)"])

  created[2]!.onfinish?.()
  expect(transform()).toBe("translate3d(0px, 0px, 0) scale(1)")
  expect(wrapper.emitted("motion")?.at(-1)).toEqual([false])
})

test("changing the scroll origin preserves the surface viewport position without animating", async () => {
  await wrapper.setProps({ y: 200, scrollOrigin: 200 })
  expect(created).toHaveLength(0)
  expect(transform()).toBe("translate3d(0px, 200px, 0) scale(1)")
})

test("inactive frames never gain is-active class while animating into overview", async () => {
  await wrapper.setProps({ active: false, x: 140, y: 48, scale: 0.28, preview: true })
  expect(wrapper.classes()).not.toContain("is-active")
  expect(wrapper.get("button[aria-label='Chat']").attributes("aria-current")).toBeUndefined()
})
