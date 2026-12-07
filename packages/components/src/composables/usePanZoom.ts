import { useRafFn } from "@vueuse/core"
import { computed, readonly, ref, shallowRef } from "vue"
import { useSpring } from "./useSpring.ts"

const PAN_HOLD_MS = 500

export interface PanHoldRing { x: number; y: number; progress: number }

/** Shared image/diagram navigation: hold 0.5s with a progress ring to pan; direct drag stays free for selection or scrolling. */
export function usePanZoom(options: { disabled?: () => boolean; onPanActivate?: () => void } = {}) {
  const x = useSpring(0, { bounce: 0 })
  const y = useSpring(0, { bounce: 0 })
  const zoom = useSpring(1, { bounce: 0, min: 0.25, max: 4, positionThreshold: 0.001, velocityThreshold: 0.01 })
  const dragging = computed(() => x.isDragging.value)
  const moved = ref(false)
  const holdRing = shallowRef<PanHoldRing | null>(null)
  let pointer: { id: number; startX: number; startY: number; lastX: number; lastY: number; originX: number; originY: number; startMs: number; target: HTMLElement | null; active: boolean } | undefined

  const holdRaf = useRafFn(() => {
    if (!pointer || pointer.active) return holdRaf.pause()
    const elapsed = performance.now() - pointer.startMs
    if (elapsed >= PAN_HOLD_MS) {
      holdRaf.pause()
      holdRing.value = null
      pointer.active = true
      pointer.startX = pointer.lastX
      pointer.startY = pointer.lastY
      moved.value = true
      options.onPanActivate?.()
      const t = performance.now() / 1000
      x.startDrag(t)
      y.startDrag(t)
      pointer.target?.setPointerCapture?.(pointer.id)
      return
    }
    if (elapsed >= 60) {
      const box = pointer.target?.getBoundingClientRect()
      holdRing.value = { x: box ? pointer.lastX - box.left : pointer.lastX, y: box ? pointer.lastY - box.top : pointer.lastY, progress: elapsed / PAN_HOLD_MS }
    }
  }, { immediate: false })

  function cancelHold(): void {
    if (pointer && !pointer.active) { holdRaf.pause(); holdRing.value = null; pointer = undefined }
  }

  function startDrag(event: PointerEvent): void {
    if (event.button !== 0 || pointer || options.disabled?.()) return
    if ((event.target as Element | null)?.closest?.("button, [data-color-picker-loupe]")) return
    if (x.isActive.value) x.jump(x.position.value)
    if (y.isActive.value) y.jump(y.position.value)
    moved.value = false
    pointer = { id: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, originX: x.position.value, originY: y.position.value, startMs: performance.now(), target: event.currentTarget as HTMLElement | null, active: false }
    holdRaf.resume()
  }

  function moveDrag(event: PointerEvent): void {
    if (pointer?.id !== event.pointerId) return
    pointer.lastX = event.clientX
    pointer.lastY = event.clientY
    const dx = event.clientX - pointer.startX, dy = event.clientY - pointer.startY
    if (!pointer.active) {
      if (Math.hypot(dx, dy) >= 5) { moved.value = true; cancelHold() }
      return
    }
    const t = (event.timeStamp || performance.now()) / 1000
    x.dragTo(pointer.originX + dx, t)
    y.dragTo(pointer.originY + dy, t)
  }

  function endDrag(event: PointerEvent): void {
    if (pointer?.id !== event.pointerId) return
    const active = pointer.active, target = pointer.target
    pointer = undefined
    holdRaf.pause()
    holdRing.value = null
    if (!active) return
    const t = (event.timeStamp || performance.now()) / 1000
    x.endDrag(t, "inertia")
    y.endDrag(t, "inertia")
    if (target?.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId)
  }

  const zoomIn = () => zoom.setTarget(Math.min(4, zoom.target.value + 0.25))
  const zoomOut = () => zoom.setTarget(Math.max(0.25, zoom.target.value - 0.25))
  const resetView = () => { x.setTarget(0); y.setTarget(0); zoom.setTarget(1) }
  const setView = (nx: number, ny: number, ns: number) => { x.setTarget(nx); y.setTarget(ny); zoom.setTarget(Math.min(4, Math.max(0.25, ns))) }

  return { panX: x.position, panY: y.position, scale: zoom.position, dragging, moved, holdRing: readonly(holdRing), cancelHold, startDrag, moveDrag, endDrag, zoomIn, zoomOut, resetView, setView }
}
