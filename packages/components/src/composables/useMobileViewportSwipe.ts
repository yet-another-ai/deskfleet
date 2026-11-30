import { useEventListener } from "@vueuse/core"
import { onScopeDispose, readonly, shallowRef, watch, type Ref } from "vue"

const SETTLE_FALLBACK_MS = 120
const REVEAL_THRESHOLD_PX = 4

/**
 * Coordinates a native horizontal scroll-snap container for mobile views.
 * Native scrolling runs on the iOS UIScrollView compositor at 120Hz without
 * blocking touchmove listeners or JS rAF loops.
 */
export function useMobileViewportSwipe(options: {
  scroller: Ref<HTMLElement | null>
  width: () => number
  index: () => number
  count: () => number
  enabled: () => boolean
  reducedMotion: () => boolean
  select: (index: number) => void
  reveal: (index: number) => void
}) {
  const scrolling = shallowRef(false)
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let syncingFromScroll = false
  let expectedScrollLeft: number | undefined

  function clearSettleTimer(): void {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer)
      settleTimer = undefined
    }
  }

  function pageWidth(): number {
    return options.width() || options.scroller.value?.clientWidth || 0
  }

  function commitSnap(): void {
    clearSettleTimer()
    scrolling.value = false
    if (!options.enabled()) return
    const element = options.scroller.value
    const width = pageWidth()
    if (!element || !width || options.count() <= 0) return
    const snapped = Math.max(0, Math.min(options.count() - 1, Math.round(element.scrollLeft / width)))
    if (snapped !== options.index()) {
      syncingFromScroll = true
      try {
        options.select(snapped)
      } finally {
        syncingFromScroll = false
      }
    }
  }

  function syncScrollLeft(behavior: "instant" | "smooth"): void {
    const element = options.scroller.value
    const width = pageWidth()
    if (!element || !width || !options.enabled()) return
    const target = options.index() * width
    if (Math.abs(element.scrollLeft - target) < 0.5) return
    clearSettleTimer()
    expectedScrollLeft = target
    if (behavior === "smooth" && !options.reducedMotion() && typeof element.scrollTo === "function") {
      element.scrollTo({ left: target, behavior: "smooth" })
    } else {
      element.scrollLeft = target
      expectedScrollLeft = undefined
    }
  }

  useEventListener(options.scroller, "scroll", () => {
    if (!options.enabled()) return
    const element = options.scroller.value
    const width = pageWidth()
    if (!element || !width) return
    if (expectedScrollLeft !== undefined && Math.abs(element.scrollLeft - expectedScrollLeft) < 1) {
      expectedScrollLeft = undefined
      scrolling.value = false
      clearSettleTimer()
      return
    }
    const currentIndex = options.index()
    const delta = element.scrollLeft - currentIndex * width
    if (Math.abs(delta) > REVEAL_THRESHOLD_PX) {
      scrolling.value = true
      const next = currentIndex + (delta > 0 ? 1 : -1)
      if (next >= 0 && next < options.count()) options.reveal(next)
    }
    clearSettleTimer()
    settleTimer = setTimeout(commitSnap, SETTLE_FALLBACK_MS)
  }, { passive: true })

  useEventListener(options.scroller, "scrollend", () => {
    expectedScrollLeft = undefined
    commitSnap()
  }, { passive: true })

  watch(options.index, () => {
    if (syncingFromScroll || !options.enabled()) return
    syncScrollLeft("smooth")
  }, { flush: "post" })

  watch([options.enabled, options.width, options.count], ([enabled]) => {
    if (!enabled) {
      clearSettleTimer()
      scrolling.value = false
      expectedScrollLeft = undefined
      return
    }
    syncScrollLeft("instant")
  }, { flush: "post" })

  onScopeDispose(() => {
    clearSettleTimer()
  })

  return { scrolling: readonly(scrolling), syncScrollLeft }
}
