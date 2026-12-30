<script setup lang="ts">
import { X } from "@lucide/vue"
import { useEventListener, usePreferredReducedMotion, useResizeObserver } from "@vueuse/core"
import { cubicBezier, spring, waapi, type WAAPIAnimation } from "animejs"
import { DialogClose, DialogContent, DialogPortal, DialogRoot, DialogTitle } from "reka-ui"
import { onBeforeUnmount, nextTick, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { isImeKeyEvent } from "../../services/ime.ts"

const props = defineProps<{
  open: boolean
  title: string
  background?: "canvas" | "sidebar"
  fitContent?: boolean
  preventClose?: boolean
  keepAlive?: boolean
  opener: HTMLElement | null
}>()
const emit = defineEmits<{ close: []; afterClose: [] }>()
const { t } = useI18n()
const preferredMotion = usePreferredReducedMotion()
const present = ref(false)
const overlayRef = useTemplateRef<HTMLElement>("overlay")
const scrollerRef = useTemplateRef<HTMLElement>("scroller")
const stageRef = useTemplateRef<HTMLElement>("stage")
const openSlotRef = useTemplateRef<HTMLElement>("openSlot")
const openEase = spring({ duration: 500, bounce: 0.16 })
// Matches iOS WebKit's native scrollTo({ behavior: "smooth" }) (300ms ease-in-out).
const CLOSE_EASE = "cubic-bezier(0.37, 0, 0.63, 1)"
const closeEaseFn = cubicBezier(0.37, 0, 0.63, 1)
const CLOSE_DURATION_MS = 300

const SETTLE_MS = 120

let stageAnim: WAAPIAnimation | null = null
let backdropRaf: number | undefined
let settleTimer: ReturnType<typeof setTimeout> | undefined
let mountedScroller: HTMLElement | null = null
let dismissedByScroll = false
let snapSuspended = false
let touching = false
let handoffTop = 0

const maxScrollTop = () => scrollerRef.value ? Math.max(0, scrollerRef.value.scrollHeight - scrollerRef.value.clientHeight) : 0
const openTravel = () => maxScrollTop() || stageRef.value?.offsetHeight || 0
const clearTimers = () => { clearTimeout(settleTimer); settleTimer = undefined }
const clearStageTransform = () => { if (stageRef.value) stageRef.value.style.transform = "" }

function applyBackdrop(progress: number): void {
  const el = overlayRef.value
  if (!el) return
  const clamped = Math.max(0, Math.min(1, progress))
  const blur = clamped > 0.005 ? `blur(${(clamped * 3).toFixed(2)}px)` : "none"
  el.style.opacity = String(clamped)
  el.style.backdropFilter = blur
  el.style.setProperty("-webkit-backdrop-filter", blur)
}

function stopStageAnim(): void {
  if (backdropRaf !== undefined) cancelAnimationFrame(backdropRaf)
  backdropRaf = undefined
  if (!stageAnim) return
  const running = stageAnim
  stageAnim = null
  running.animations.forEach(a => a.finished?.catch(() => {}))
  running.cancel()
}

function restoreSnap(): void {
  if (!snapSuspended) return
  snapSuspended = false
  if (scrollerRef.value) scrollerRef.value.style.scrollSnapType = ""
}

function finishClosed(): void {
  clearTimers()
  restoreSnap()
  stopStageAnim()
  mountedScroller = null
  dismissedByScroll = false
  clearStageTransform()
  applyBackdrop(0)
  if (!props.open && present.value) {
    present.value = false
    emit("afterClose")
    if (props.keepAlive) {
      void nextTick(() => {
        if (present.value || !props.opener?.isConnected) return
        const active = document.activeElement
        if (!active || active === document.body || stageRef.value?.contains(active)) {
          props.opener.focus({ preventScroll: true })
        }
      })
    }
  }
}

function readStageY(): number {
  const stage = stageRef.value
  if (stage && typeof DOMMatrixReadOnly !== "undefined") {
    const transform = getComputedStyle(stage).transform
    if (transform && transform !== "none") return new DOMMatrixReadOnly(transform).m42
  }
  return 0
}

function runStageMotion(fromY: number, toY: number, mode: "open" | "close", onDone: () => void): void {
  const stage = stageRef.value
  const travel = openTravel()
  stopStageAnim()
  const toProgress = travel > 0 ? 1 - toY / travel : toY === 0 ? 1 : 0
  if (!stage || travel <= 0 || preferredMotion.value === "reduce" || typeof stage.animate !== "function" || Math.abs(toY - fromY) < 0.5) {
    if (stage) stage.style.transform = toY === 0 ? "" : `translate3d(0px, ${toY}px, 0)`
    applyBackdrop(toProgress)
    onDone()
    return
  }
  const fromProgress = 1 - fromY / travel
  applyBackdrop(fromProgress)
  const startedAt = performance.now()
  const isOpen = mode === "open"
  const duration = isOpen ? openEase.settlingDuration : CLOSE_DURATION_MS
  const anim = waapi.animate(stage, {
    transform: [`translate3d(0px, ${fromY}px, 0)`, `translate3d(0px, ${toY}px, 0)`],
    ease: isOpen ? openEase : CLOSE_EASE,
    ...(isOpen ? {} : { duration }),
    onComplete: () => {
      if (stageAnim !== anim) return
      stageAnim = null
      if (backdropRaf !== undefined) cancelAnimationFrame(backdropRaf)
      backdropRaf = undefined
      applyBackdrop(toProgress)
      onDone()
    },
  })
  anim.animations.forEach(a => a.finished?.catch(() => {}))
  stageAnim = anim
  const sampleEase = isOpen ? openEase.ease : closeEaseFn
  const tickBackdrop = () => {
    backdropRaf = undefined
    if (stageAnim !== anim) return
    const elapsed = Math.max(0, performance.now() - startedAt)
    const eased = sampleEase(Math.min(1, elapsed / duration))
    applyBackdrop(fromProgress + (toProgress - fromProgress) * eased)
    if (elapsed < duration) backdropRaf = requestAnimationFrame(tickBackdrop)
  }
  backdropRaf = requestAnimationFrame(tickBackdrop)
}

function requestClose(): void { if (props.open && !props.preventClose) emit("close") }
function onEscapeKeyDown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) { event.preventDefault(); return }
  event.preventDefault()
  requestClose()
}

function settleScroll(): void {
  clearTimeout(settleTimer)
  settleTimer = undefined
  if (stageAnim || !present.value || !scrollerRef.value) return
  const max = maxScrollTop()
  if (max <= 0) { if (!props.open) finishClosed(); return }
  const top = scrollerRef.value.scrollTop
  if (props.open && props.preventClose && top < max - 2) {
    const fromY = max - top
    scrollerRef.value.scrollTop = max
    runStageMotion(fromY, 0, "open", clearStageTransform)
    return
  }
  applyBackdrop(top / max)
  if (!props.open && top <= 2) finishClosed()
  else if (props.open && top <= 2 && !dismissedByScroll) { dismissedByScroll = true; emit("close") }
}

function handleScroll(): void {
  if (stageAnim || !present.value || !scrollerRef.value) return
  const max = maxScrollTop()
  if (max <= 0) return
  const top = scrollerRef.value.scrollTop
  applyBackdrop(top / max)
  // Restore mandatory snap once a mid-flight drag moves so UIScrollView snaps natively at touchend.
  if (snapSuspended && Math.abs(top - handoffTop) >= 4) restoreSnap()
  clearTimeout(settleTimer)
  settleTimer = setTimeout(settleScroll, SETTLE_MS)
}

function handleTouchStart(): void {
  touching = true
  if (!stageAnim || !props.open) return
  const el = scrollerRef.value
  const max = maxScrollTop()
  const currentY = readStageY()
  stopStageAnim()
  clearStageTransform()
  if (!el || max <= 0) return
  // Once the spring is within 2px of rest (overshoot/tail), scrollTop is already at max; keep native snap intact.
  if (currentY <= 2) { applyBackdrop(1); return }
  snapSuspended = true
  handoffTop = Math.max(0, Math.min(max, max - currentY))
  el.style.scrollSnapType = "none"
  el.scrollTop = handoffTop
  applyBackdrop(handoffTop / max)
}

function handleTouchEnd(event?: TouchEvent): void {
  if (!event?.touches?.length) touching = false
  if (!snapSuspended || event?.touches?.length) return
  restoreSnap()
  const el = scrollerRef.value
  const max = maxScrollTop()
  if (!el || max <= 0) return
  if (el.scrollTop > 2 && el.scrollTop < max - 2) {
    if (el.scrollTop >= max / 2 || props.preventClose) {
      const fromY = max - el.scrollTop
      el.scrollTop = max
      runStageMotion(fromY, 0, "open", clearStageTransform)
    } else if (props.open && !dismissedByScroll) {
      dismissedByScroll = true
      emit("close")
    } else {
      const fromY = max - el.scrollTop
      el.scrollTop = max
      runStageMotion(fromY, openTravel(), "close", finishClosed)
    }
  } else settleScroll()
}

useEventListener(scrollerRef, "scrollend", settleScroll, { passive: true })
useResizeObserver(openSlotRef, () => {
  if (!props.fitContent || !props.open || !present.value || stageAnim || touching) return
  const el = scrollerRef.value
  if (!el) return
  const max = maxScrollTop()
  if (max > 0 && Math.abs(el.scrollTop - max) > 1) {
    el.scrollTop = max
    applyBackdrop(1)
  }
})

function syncSheet(): void {
  if (!present.value) return
  const el = scrollerRef.value
  const reduced = preferredMotion.value === "reduce"
  if (props.open) {
    if (!el) return
    clearTimers()
    dismissedByScroll = false
    const isFresh = mountedScroller !== el
    mountedScroller = el
    const max = maxScrollTop()
    if (isFresh) {
      el.scrollTop = max
      runStageMotion(openTravel(), 0, "open", clearStageTransform)
      return
    }
    if (stageAnim) {
      runStageMotion(readStageY(), 0, "open", clearStageTransform)
      return
    }
    if (!reduced && max > 0 && el.scrollTop < max - 2) {
      const fromY = max - el.scrollTop
      el.scrollTop = max
      runStageMotion(fromY, 0, "open", clearStageTransform)
      return
    }
    el.scrollTop = max
    applyBackdrop(1)
    return
  }

  clearTimers()
  const travel = openTravel()
  if (stageAnim) {
    const currentY = readStageY()
    if (travel <= 0 || reduced || currentY >= travel - 2) { finishClosed(); return }
    runStageMotion(currentY, travel, "close", finishClosed)
    return
  }
  const max = maxScrollTop()
  if (!el || max <= 0 || reduced || el.scrollTop <= 2) { finishClosed(); return }
  const fromY = Math.max(0, max - el.scrollTop)
  if (el.scrollTop !== max) el.scrollTop = max
  runStageMotion(fromY, travel, "close", finishClosed)
}

watch(() => props.open, open => {
  if (open) present.value = true
  else if (present.value && !scrollerRef.value) finishClosed()
}, { immediate: true, flush: "sync" })

watch([() => props.open, scrollerRef], syncSheet, { immediate: true, flush: "post" })

watch(() => preferredMotion.value === "reduce", reduced => {
  if (!reduced || !present.value) return
  stopStageAnim()
  if (!props.open) { finishClosed(); return }
  clearTimers()
  if (scrollerRef.value) scrollerRef.value.scrollTop = maxScrollTop()
  clearStageTransform()
  applyBackdrop(1)
})

onBeforeUnmount(() => { clearTimers(); stopStageAnim() })

function focusPanel(event: Event): void {
  event.preventDefault()
  if (event.target instanceof HTMLElement) event.target.focus({ preventScroll: true })
}
function restoreFocus(event: Event): void {
  event.preventDefault()
  if (props.opener?.isConnected) props.opener.focus({ preventScroll: true })
}
</script>

<template>
  <DialogRoot :open="present" :unmount-on-hide="!keepAlive" @update:open="!$event && requestClose()">
    <DialogPortal v-if="keepAlive || present">
      <div ref="overlay" v-show="present" aria-hidden="true" class="bottom-sheet-overlay pointer-events-none fixed top-[var(--app-viewport-top,0px)] right-0 bottom-auto left-0 z-50 h-[var(--app-viewport-height,100dvh)] bg-ui-scrim" />
      <div ref="stage" v-show="present" class="bottom-sheet-stage pointer-events-none fixed top-[var(--app-viewport-top,0px)] right-0 bottom-auto left-0 z-50 h-[var(--app-viewport-height,100dvh)] will-change-transform">
        <div
          ref="scroller"
          data-bottom-sheet-scroller
          class="bottom-sheet-scroller absolute inset-0 snap-y snap-mandatory overflow-x-hidden overscroll-y-none scrollbar-none [-webkit-overflow-scrolling:touch]"
          :class="[preventClose ? 'overflow-y-hidden' : 'overflow-y-auto', open ? 'pointer-events-auto' : 'pointer-events-none']"
          @scroll.passive="handleScroll"
          @touchstart.passive="handleTouchStart"
          @touchend.passive="handleTouchEnd"
          @touchcancel.passive="handleTouchEnd"
        >
          <div class="bottom-sheet-closed-slot h-[var(--app-viewport-height,100dvh)] snap-start snap-always" @click="requestClose" />
          <div ref="openSlot" class="bottom-sheet-open-slot mx-auto w-full max-w-3xl snap-end snap-always">
            <DialogContent
              force-mount
              :role="present ? 'dialog' : undefined"
              :aria-describedby="undefined"
              class="bottom-sheet app-no-drag flex w-full flex-col overflow-hidden rounded-t-3xl pb-[var(--safe-area-bottom,env(safe-area-inset-bottom,0px))] shadow-ui-dialog outline-none [contain:layout_paint]"
              :class="[fitContent ? 'h-auto max-h-[min(88dvh,calc(var(--app-viewport-height,100dvh)*0.88))]' : 'h-[min(88dvh,calc(var(--app-viewport-height,100dvh)*0.88))]', background === 'sidebar' ? 'bg-ui-sidebar' : 'bg-ui-canvas']"
              @open-auto-focus="focusPanel"
              @close-auto-focus="restoreFocus"
              @escape-key-down="onEscapeKeyDown"
              @pointer-down-outside.prevent
              @interact-outside.prevent
            >
              <div class="flex shrink-0 justify-center py-3">
                <div class="h-1 w-10 rounded-full bg-ui-text-faint/40" aria-hidden="true" />
              </div>
              <header class="flex shrink-0 items-center gap-2 px-4 pb-3">
                <slot name="header-leading" />
                <DialogTitle class="min-w-0 flex-1 truncate text-base font-medium">{{ title }}</DialogTitle>
                <slot name="header-trailing" />
                <DialogClose
                  v-if="!preventClose"
                  :aria-label="t('common.close')"
                  class="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ui-hover text-ui-text-muted ui-motion hover:text-ui-text"
                >
                  <X :size="18" aria-hidden="true" />
                </DialogClose>
              </header>
              <div class="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-contain">
                <slot />
              </div>
            </DialogContent>
          </div>
        </div>
        <div aria-hidden="true" class="pointer-events-none absolute inset-x-0 top-full mx-auto h-12 max-w-3xl" :class="background === 'sidebar' ? 'bg-ui-sidebar' : 'bg-ui-canvas'" />
      </div>
    </DialogPortal>
  </DialogRoot>
</template>
