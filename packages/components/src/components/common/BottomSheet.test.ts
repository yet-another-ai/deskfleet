import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { nextTick, ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { finishFakeAnim, mockElementAnimate, type FakeAnim } from "../../test/waapi-animate.ts"
import BottomSheet from "./BottomSheet.vue"

let wrapper: VueWrapper
let created: FakeAnim[]

beforeEach(() => {
  vi.useFakeTimers()
  created = []
  mockElementAnimate(created)
  wrapper = mount(BottomSheet, { props: { open: false, title: "Workspaces" }, attachTo: document.body, global: { plugins: [i18n] } })
})
afterEach(() => { wrapper.unmount(); vi.restoreAllMocks(); vi.useRealTimers() })

const panel = () => document.querySelector<HTMLElement>(".bottom-sheet")
const scroller = () => document.querySelector<HTMLElement>("[data-bottom-sheet-scroller]")
const stage = () => document.querySelector<HTMLElement>(".bottom-sheet-stage")
const overlay = () => document.querySelector<HTMLElement>(".bottom-sheet-overlay")

function stubScrollerGeometry(clientHeight = 844, sheetHeight = 742) {
  const calls: Array<ScrollToOptions> = []
  const scrollToSpy = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options) calls.push(options)
  })
  const origClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
  const origScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight")
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.hasAttribute?.("data-bottom-sheet-scroller") ? clientHeight : 0 } })
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get() { return this.hasAttribute?.("data-bottom-sheet-scroller") ? clientHeight + sheetHeight : 0 } })
  return {
    calls,
    maxScroll: sheetHeight,
    restore() {
      scrollToSpy.mockRestore()
      if (origClient) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClient)
      if (origScroll) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScroll)
    },
  }
}

function mockStageTransformY(getY: () => number) {
  const origGetComputedStyle = window.getComputedStyle
  return vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const base = origGetComputedStyle.call(window, el, pseudo)
    if (el instanceof HTMLElement && el.classList.contains("bottom-sheet-stage")) {
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "transform") return `matrix(1, 0, 0, 1, 0, ${getY()})`
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    }
    return base
  })
}

test("opens via WAAPI spring, closes via consistent WAAPI curve without smooth scrollTo, and retains live panel on mid-close reversal", async () => {
  const geo = stubScrollerGeometry()
  let mockedStageY = 260
  const styleSpy = mockStageTransformY(() => mockedStageY)
  try {
    await wrapper.setProps({ open: true })
    await flushPromises()
    const liveScroller = scroller()!
    const liveStage = stage()!
    const liveOverlay = overlay()!

    expect(liveScroller.scrollTop).toBe(geo.maxScroll)
    expect(liveScroller.className).toContain("pointer-events-auto")
    expect(created).toHaveLength(1)
    expect(created[0]!.keyframes.transform).toEqual([`translate3d(0px, ${geo.maxScroll}px, 0)`, "translate3d(0px, 0px, 0)"])
    const easing = String(created[0]!.options.easing)
    expect(easing).toMatch(/^linear\(/u)
    // Spring overshoot curve exceeds 1.0 before settling at 1.
    expect(easing.slice(7, -1).split(",").map(Number).some(v => v > 1)).toBe(true)

    finishFakeAnim(created[0]!)
    expect(liveStage.style.transform).toBe("")
    expect(liveOverlay.style.backdropFilter).toBe("blur(3.00px)")

    const livePanel = panel()!
    await wrapper.setProps({ open: false })
    await flushPromises()
    expect(geo.calls).toHaveLength(0)
    expect(liveScroller.className).toContain("pointer-events-none")
    expect(created).toHaveLength(2)
    expect(created[1]!.keyframes.transform).toEqual(["translate3d(0px, 0px, 0)", `translate3d(0px, ${geo.maxScroll}px, 0)`])
    expect(created[1]!.options.duration).toBe(300)
    expect(created[1]!.options.easing).toBe("cubic-bezier(0.37, 0, 0.63, 1)")

    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(panel()).toBe(livePanel)
    expect(geo.calls).toHaveLength(0)
    expect(created).toHaveLength(3)
    expect(created[2]!.keyframes.transform).toEqual(["translate3d(0px, 260px, 0)", "translate3d(0px, 0px, 0)"])
    finishFakeAnim(created[2]!)

    // Closing from a partially dragged scroll position starts WAAPI from the visible offset.
    liveScroller.scrollTop = 200
    liveScroller.dispatchEvent(new Event("scroll"))
    expect(Number(liveOverlay.style.opacity)).toBeCloseTo(200 / geo.maxScroll, 2)

    await wrapper.setProps({ open: false })
    await flushPromises()
    expect(geo.calls).toHaveLength(0)
    expect(liveScroller.scrollTop).toBe(geo.maxScroll)
    expect(created).toHaveLength(4)
    expect(created[3]!.keyframes.transform).toEqual([`translate3d(0px, ${geo.maxScroll - 200}px, 0)`, `translate3d(0px, ${geo.maxScroll}px, 0)`])
    expect(created[3]!.options.duration).toBe(300)

    finishFakeAnim(created[3]!)
    await nextTick()
    expect(panel()).toBeNull()
  } finally {
    styleSpy.mockRestore()
    geo.restore()
  }
})

test("native swipe-down to scrollTop 0 and backdrop tap both emit close", async () => {
  wrapper.unmount()
  const open = ref(true)
  const geo = stubScrollerGeometry()
  try {
    wrapper = mount({
      components: { BottomSheet },
      setup: () => ({ open }),
      template: `<BottomSheet :open="open" title="Workspaces" @close="open = false" />`,
    }, { attachTo: document.body, global: { plugins: [i18n] } })
    await flushPromises()
    finishFakeAnim(created.at(-1)!)
    const animCountAfterOpen = created.length

    const liveScroller = scroller()!
    liveScroller.scrollTop = 0
    liveScroller.dispatchEvent(new Event("scrollend"))
    await flushPromises()
    expect(open.value).toBe(false)
    expect(created).toHaveLength(animCountAfterOpen)
    expect(panel()).toBeNull()

    open.value = true
    await flushPromises()
    finishFakeAnim(created.at(-1)!)
    document.querySelector<HTMLElement>(".bottom-sheet-closed-slot")!.click()
    await flushPromises()
    expect(open.value).toBe(false)
    expect(created.at(-1)!.keyframes.transform).toEqual(["translate3d(0px, 0px, 0)", `translate3d(0px, ${geo.maxScroll}px, 0)`])
    finishFakeAnim(created.at(-1)!)
    await nextTick()
    expect(panel()).toBeNull()
  } finally {
    geo.restore()
  }
})

test("spring-tail touch keeps native scroll-snap; mid-flight drag restores snap before touchend", async () => {
  const geo = stubScrollerGeometry()
  let mockedStageY = 1
  const styleSpy = mockStageTransformY(() => mockedStageY)
  try {
    await wrapper.setProps({ open: true })
    await flushPromises()
    const liveScroller = scroller()!
    liveScroller.dispatchEvent(new Event("touchstart"))
    // animejs 5 composition cancel → oncancel → remove re-enters cancel once on the same effect.
    expect(created.at(-1)!.cancel).toHaveBeenCalledTimes(2)
    expect(liveScroller.style.scrollSnapType).toBe("")
    expect(liveScroller.scrollTop).toBe(geo.maxScroll)

    await wrapper.setProps({ open: false })
    await flushPromises()
    finishFakeAnim(created.at(-1)!)
    await flushPromises()

    mockedStageY = 240
    await wrapper.setProps({ open: true })
    await flushPromises()
    const liveScroller2 = scroller()!
    liveScroller2.dispatchEvent(new Event("touchstart"))
    expect(liveScroller2.style.scrollSnapType).toBe("none")
    expect(liveScroller2.scrollTop).toBe(geo.maxScroll - 240)
    liveScroller2.dispatchEvent(new Event("scroll"))
    expect(liveScroller2.style.scrollSnapType).toBe("none")
    liveScroller2.scrollTop = geo.maxScroll - 260
    liveScroller2.dispatchEvent(new Event("scroll"))
    expect(liveScroller2.style.scrollSnapType).toBe("")
  } finally {
    styleSpy.mockRestore()
    geo.restore()
  }
})

test("preventClose blocks dismissal and fitContent emits afterClose once closed", async () => {
  wrapper.unmount()
  const open = ref(true)
  const preventClose = ref(true)
  const onClose = vi.fn(() => { open.value = false })
  const onAfterClose = vi.fn()
  const geo = stubScrollerGeometry()
  try {
    wrapper = mount({
      components: { BottomSheet },
      setup: () => ({ open, preventClose, onClose, onAfterClose }),
      template: `<BottomSheet :open="open" title="Share" fit-content :prevent-close="preventClose" @close="onClose" @after-close="onAfterClose" />`,
    }, { attachTo: document.body, global: { plugins: [i18n] } })
    await flushPromises()
    finishFakeAnim(created.at(-1)!)

    expect(panel()?.className).toContain("max-h-[min(88dvh,calc(var(--app-viewport-height,100dvh)*0.88))]")
    document.querySelector<HTMLElement>(".bottom-sheet-closed-slot")!.click()
    await nextTick()
    expect(onClose).not.toHaveBeenCalled()
    expect(onAfterClose).not.toHaveBeenCalled()

    preventClose.value = false
    await nextTick()
    document.querySelector<HTMLElement>(".bottom-sheet-closed-slot")!.click()
    await flushPromises()
    expect(onClose).toHaveBeenCalledOnce()
    expect(onAfterClose).not.toHaveBeenCalled()

    finishFakeAnim(created.at(-1)!)
    await flushPromises()
    expect(onAfterClose).toHaveBeenCalledOnce()
    expect(panel()).toBeNull()
  } finally {
    geo.restore()
  }
})

test("keepAlive mounts eagerly hidden before first open, hides without unmounting, clears dialog role, restores focus, and reuses DOM on reopen", async () => {
  wrapper.unmount()
  const open = ref(false)
  const geo = stubScrollerGeometry()
  const opener = document.createElement("button")
  opener.textContent = "Open"
  document.body.appendChild(opener)
  opener.focus()
  try {
    wrapper = mount({
      components: { BottomSheet },
      setup: () => ({ open }),
      template: `<BottomSheet :open="open" title="Workspaces" keep-alive @close="open = false"><div data-kept-slot /></BottomSheet>`,
    }, { attachTo: document.body, global: { plugins: [i18n] } })
    await flushPromises()
    const firstPanel = panel()!
    const firstSlot = document.querySelector<HTMLElement>("[data-kept-slot]")!
    expect(firstPanel).toBeTruthy()
    expect(firstSlot).toBeTruthy()
    expect(firstPanel.getAttribute("role")).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(stage()!.style.display).toBe("none")
    expect(overlay()!.style.display).toBe("none")
    expect(document.activeElement).toBe(opener)
    expect(created).toHaveLength(0)

    open.value = true
    await flushPromises()
    expect(panel()).toBe(firstPanel)
    expect(document.querySelector("[data-kept-slot]")).toBe(firstSlot)
    expect(firstPanel.getAttribute("role")).toBe("dialog")
    expect(stage()!.style.display).not.toBe("none")
    expect(created).toHaveLength(1)
    expect(created[0]!.keyframes.transform).toEqual([`translate3d(0px, ${geo.maxScroll}px, 0)`, "translate3d(0px, 0px, 0)"])
    finishFakeAnim(created.at(-1)!)

    open.value = false
    await flushPromises()
    finishFakeAnim(created.at(-1)!)
    await flushPromises()

    expect(panel()).toBe(firstPanel)
    expect(document.querySelector("[data-kept-slot]")).toBe(firstSlot)
    expect(firstPanel.getAttribute("role")).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(stage()!.style.display).toBe("none")
    expect(overlay()!.style.display).toBe("none")
    expect(document.activeElement).toBe(opener)

    const countBeforeReopen = created.length
    open.value = true
    await flushPromises()
    expect(panel()).toBe(firstPanel)
    expect(document.querySelector("[data-kept-slot]")).toBe(firstSlot)
    expect(firstPanel.getAttribute("role")).toBe("dialog")
    expect(stage()!.style.display).not.toBe("none")
    expect(created).toHaveLength(countBeforeReopen + 1)
    expect(created.at(-1)!.keyframes.transform).toEqual([`translate3d(0px, ${geo.maxScroll}px, 0)`, "translate3d(0px, 0px, 0)"])
  } finally {
    opener.remove()
    geo.restore()
  }
})
