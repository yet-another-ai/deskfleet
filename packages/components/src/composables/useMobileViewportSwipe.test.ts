import { mount, type VueWrapper } from "@vue/test-utils"
import { defineComponent, h, nextTick, ref, type Ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { useMobileViewportSwipe } from "./useMobileViewportSwipe.ts"

let wrapper: VueWrapper
let swipe: ReturnType<typeof useMobileViewportSwipe>
let index: Ref<number>
let count: Ref<number>
let width: Ref<number>
let enabled: Ref<boolean>
let reducedMotion: Ref<boolean>
let revealed: number[]
let scrollToSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  index = ref(0)
  count = ref(3)
  width = ref(390)
  enabled = ref(true)
  reducedMotion = ref(false)
  revealed = []
  wrapper = mount(defineComponent({
    setup() {
      const scroller = ref<HTMLElement | null>(null)
      swipe = useMobileViewportSwipe({
        scroller,
        width: () => width.value,
        index: () => index.value,
        count: () => count.value,
        enabled: () => enabled.value,
        reducedMotion: () => reducedMotion.value,
        select: value => { index.value = value },
        reveal: value => { revealed.push(value) },
      })
      return () => h("div", { ref: scroller })
    },
  }))
  const element = wrapper.element as HTMLElement
  Object.defineProperty(element, "clientWidth", { value: 390, configurable: true })
  scrollToSpy = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === "object" && options?.left !== undefined) {
      element.scrollLeft = options.left
    }
  })
  element.scrollTo = scrollToSpy as unknown as HTMLElement["scrollTo"]
})

afterEach(() => {
  wrapper.unmount()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function scrollToPosition(left: number, end = false): void {
  const element = wrapper.element as HTMLElement
  element.scrollLeft = left
  element.dispatchEvent(new Event("scroll"))
  if (end) element.dispatchEvent(new Event("scrollend"))
}

test("scrolling toward an adjacent view reveals it lazily and scrollend commits the snapped index", () => {
  scrollToPosition(80)
  expect(revealed).toEqual([1])
  expect(swipe.scrolling.value).toBe(true)
  expect(index.value).toBe(0)

  scrollToPosition(390, true)
  expect(index.value).toBe(1)
  expect(swipe.scrolling.value).toBe(false)
})

test("commits snapped view via fallback debounce when browser lacks scrollend", () => {
  scrollToPosition(390)
  expect(index.value).toBe(0)
  vi.advanceTimersByTime(120)
  expect(index.value).toBe(1)
  expect(swipe.scrolling.value).toBe(false)
})

test("returning to the starting page cancels selection without changing index", () => {
  scrollToPosition(120)
  expect(revealed).toEqual([1])
  scrollToPosition(0, true)
  expect(index.value).toBe(0)
  expect(swipe.scrolling.value).toBe(false)
})

test("programmatic index changes smoothly scroll when motion is enabled and jump under reduced motion", async () => {
  index.value = 1
  await nextTick()
  expect(scrollToSpy).toHaveBeenCalledWith({ left: 390, behavior: "smooth" })

  scrollToSpy.mockClear()
  reducedMotion.value = true
  index.value = 2
  await nextTick()
  expect(scrollToSpy).not.toHaveBeenCalled()
  expect((wrapper.element as HTMLElement).scrollLeft).toBe(780)
})

test("re-enabling pager mode immediately aligns scrollLeft to the active index", async () => {
  enabled.value = false
  await nextTick()
  index.value = 2
  await nextTick()
  expect((wrapper.element as HTMLElement).scrollLeft).toBe(0)

  enabled.value = true
  await nextTick()
  expect((wrapper.element as HTMLElement).scrollLeft).toBe(780)
})
