import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue"

/** Pointer parallax settles on demand; `active` also gates the hero's CSS motion. */
export function useHeroMotion(target: Ref<HTMLElement | undefined>, reduced: Ref<boolean>) {
  const x = ref(0)
  const y = ref(0)
  const active = ref(false)
  let element: HTMLElement | undefined
  let pointer: MediaQueryList | undefined
  let observer: IntersectionObserver | undefined
  let resizeObserver: ResizeObserver | undefined
  let rect: DOMRect | undefined
  let visible = false
  let mounted = false
  let goalX = 0
  let goalY = 0
  let frame = 0
  let last = 0

  const invalidateRect = () => {
    rect = undefined
  }

  const stop = () => {
    cancelAnimationFrame(frame)
    frame = 0
  }

  const reset = () => {
    stop()
    goalX = goalY = x.value = y.value = 0
  }

  const tick = (now: number) => {
    frame = 0
    // rAF timestamps represent frame start and can be earlier than a prior
    // performance.now() call in an input handler; avoid negative dt on frame 1.
    const dt = last ? Math.max(0, Math.min(64, now - last)) : 16.67
    const amount = 1 - Math.exp(-dt / 120)
    last = now
    x.value += (goalX - x.value) * amount
    y.value += (goalY - y.value) * amount
    if (Math.abs(goalX - x.value) + Math.abs(goalY - y.value) < 0.001) {
      x.value = goalX
      y.value = goalY
      return
    }
    frame = requestAnimationFrame(tick)
  }

  const settle = () => {
    if (frame || !active.value || !pointer?.matches) return
    last = 0
    frame = requestAnimationFrame(tick)
  }

  const move = (event: PointerEvent) => {
    if (!active.value || !pointer?.matches || event.pointerType === "touch" || !element) return
    if (!rect) {
      const next = element.getBoundingClientRect()
      if (!next.width || !next.height) return
      rect = next
    }
    goalX = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1))
    goalY = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1))
    settle()
  }

  const leave = () => {
    goalX = goalY = 0
    settle()
  }

  const sync = () => {
    if (!mounted) return
    active.value = visible && document.visibilityState === "visible" && !reduced.value
    if (!active.value || !pointer?.matches) reset()
  }

  watch(reduced, sync)

  onMounted(() => {
    mounted = true
    element = target.value
    pointer = window.matchMedia("(hover: hover) and (pointer: fine)")
    pointer.addEventListener("change", sync)
    document.addEventListener("visibilitychange", sync)
    window.addEventListener("scroll", invalidateRect, { passive: true })
    window.addEventListener("resize", invalidateRect)
    element?.addEventListener("pointerenter", invalidateRect)
    element?.addEventListener("pointermove", move, { passive: true })
    element?.addEventListener("pointerleave", leave)
    element?.addEventListener("pointercancel", leave)
    observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false
      sync()
    })
    resizeObserver = new ResizeObserver(invalidateRect)
    if (element) {
      observer.observe(element)
      resizeObserver.observe(element)
    }
  })

  onBeforeUnmount(() => {
    mounted = false
    observer?.disconnect()
    resizeObserver?.disconnect()
    pointer?.removeEventListener("change", sync)
    document.removeEventListener("visibilitychange", sync)
    window.removeEventListener("scroll", invalidateRect)
    window.removeEventListener("resize", invalidateRect)
    element?.removeEventListener("pointerenter", invalidateRect)
    element?.removeEventListener("pointermove", move)
    element?.removeEventListener("pointerleave", leave)
    element?.removeEventListener("pointercancel", leave)
    stop()
  })

  return { x, y, active }
}
