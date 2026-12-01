<script setup lang="ts">
import { X } from "@lucide/vue"
import { usePreferredReducedMotion } from "@vueuse/core"
import { spring, waapi, type WAAPIAnimation } from "animejs"
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"

const props = defineProps<{
  title: string
  active: boolean
  preview: boolean
  sourceWidth: number
  sourceHeight: number
  x: number
  y: number
  scale: number
  closable: boolean
  busy: boolean
  direct: boolean
  scrollOrigin: number
  scrollOriginX?: number
}>()
const emit = defineEmits<{ select: []; close: []; motion: [active: boolean] }>()
const { t } = useI18n()
const labelEl = useTemplateRef<HTMLElement>("label")
const surfaceEl = useTemplateRef<HTMLElement>("surface")
const preferredMotion = usePreferredReducedMotion()
const motionEase = spring({ duration: 500, bounce: 0.16 })

let surfaceAnim: WAAPIAnimation | null = null
let labelAnim: WAAPIAnimation | null = null
let moving = false
let cur = { x: props.x, y: props.y, scale: props.scale }
let previousScrollOrigin = props.scrollOrigin
let previousScrollOriginX = props.scrollOriginX ?? 0

const surfaceCss = (x: number, y: number, scale: number) => `translate3d(${x}px, ${y}px, 0) scale(${scale})`
const labelCss = (x: number, y: number) => `translate3d(${x}px, ${y - 32}px, 0)`

function setMoving(next: boolean): void {
  if (moving === next) return
  moving = next
  emit("motion", next)
}

function readVisualState(): { x: number; y: number; scale: number } {
  const el = surfaceEl.value
  if (moving && el && typeof DOMMatrixReadOnly !== "undefined") {
    const transform = getComputedStyle(el).transform
    if (transform && transform !== "none") {
      const m = new DOMMatrixReadOnly(transform)
      return { x: m.m41, y: m.m42, scale: m.a }
    }
  }
  return { ...cur }
}

function stopAnims(): void {
  for (const anim of [surfaceAnim, labelAnim]) {
    if (!anim) continue
    anim.animations.forEach(a => a.finished?.catch(() => {}))
    anim.cancel()
  }
  surfaceAnim = labelAnim = null
}

function applyDirect(x: number, y: number, scale: number): void {
  stopAnims()
  cur = { x, y, scale }
  if (surfaceEl.value) surfaceEl.value.style.transform = surfaceCss(x, y, scale)
  if (labelEl.value) labelEl.value.style.transform = labelCss(x, y)
  setMoving(false)
}

function animateTo(target: { x: number; y: number; scale: number }, deltaX: number, deltaY: number): void {
  const surface = surfaceEl.value
  const label = labelEl.value
  if (!surface || typeof surface.animate !== "function" || preferredMotion.value === "reduce") {
    applyDirect(target.x, target.y, target.scale)
    return
  }
  const from = readVisualState()
  from.x += deltaX
  from.y += deltaY
  stopAnims()
  if (from.x === target.x && from.y === target.y && from.scale === target.scale) {
    applyDirect(target.x, target.y, target.scale)
    return
  }
  cur = { ...target }
  const toSurface = surfaceCss(target.x, target.y, target.scale)
  const toLabel = labelCss(target.x, target.y)
  setMoving(true)
  // Pass composite `transform` keyframes (not x/y/scale shorthands) so Safari runs
  // on 120fps Core Animation instead of main-thread CSS custom property interpolation.
  surfaceAnim = waapi.animate(surface, {
    transform: [surfaceCss(from.x, from.y, from.scale), toSurface],
    ease: motionEase,
    onComplete: () => {
      surfaceAnim = null
      surface.style.transform = toSurface
      setMoving(false)
    },
  })
  surfaceAnim.animations.forEach(a => a.finished?.catch(() => {}))
  if (label) {
    labelAnim = waapi.animate(label, {
      transform: [labelCss(from.x, from.y), toLabel],
      ease: motionEase,
      onComplete: () => {
        labelAnim = null
        label.style.transform = toLabel
      },
    })
    labelAnim.animations.forEach(a => a.finished?.catch(() => {}))
  }
}

onMounted(() => applyDirect(props.x, props.y, props.scale))
onBeforeUnmount(stopAnims)

watch(() => preferredMotion.value === "reduce", reduced => {
  if (reduced) applyDirect(props.x, props.y, props.scale)
})

watch(() => [props.x, props.y, props.scale, props.direct, props.scrollOrigin, props.scrollOriginX ?? 0] as const, () => {
  const scrollDeltaY = props.scrollOrigin - previousScrollOrigin
  const scrollDeltaX = (props.scrollOriginX ?? 0) - previousScrollOriginX
  previousScrollOrigin = props.scrollOrigin
  previousScrollOriginX = props.scrollOriginX ?? 0
  if (props.direct) applyDirect(props.x, props.y, props.scale)
  else animateTo({ x: props.x, y: props.y, scale: props.scale }, scrollDeltaX, scrollDeltaY)
})
</script>

<template>
  <section class="mobile-view-frame" :class="{ 'is-preview': preview, 'is-active': active }" :style="{ width: `${sourceWidth}px`, height: `${sourceHeight}px` }">
    <header ref="label" class="mobile-view-label flex h-8 items-center gap-1" :inert="!preview" :aria-hidden="!preview" :style="{ width: `${sourceWidth * scale}px` }">
      <span class="min-w-0 flex-1 truncate text-xs font-medium">{{ title }}</span>
      <button v-if="closable" type="button" :aria-label="t('mobileViews.close', { title })" :disabled="busy" class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ui-text-muted ui-motion hover:bg-ui-hover" @click="emit('close')"><X :size="14" aria-hidden="true" /></button>
    </header>
    <div ref="surface" data-view-surface class="mobile-view-surface" :style="{ borderRadius: preview && scale > 0 ? `${12 / scale}px` : '0px' }">
      <div class="mobile-view-content" :inert="preview || !active" :aria-hidden="preview || !active">
        <slot />
      </div>
      <button v-if="preview" type="button" class="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:outline-ui-accent" :aria-label="title" :aria-current="active ? 'true' : undefined" @click="emit('select')" />
    </div>
  </section>
</template>

<style scoped>
.mobile-view-frame { position: absolute; top: 0; left: 0; pointer-events: none; }
.mobile-view-frame.is-active { z-index: 1; }
.mobile-view-label { position: absolute; top: 0; left: 0; opacity: 0; visibility: hidden; will-change: transform, opacity; transition: opacity 180ms; }
.is-preview .mobile-view-label { opacity: 1; visibility: visible; pointer-events: auto; }
.mobile-view-surface { position: absolute; inset: 0; overflow: hidden; contain: layout paint; will-change: transform; backface-visibility: hidden; background: var(--ui-color-canvas); transform-origin: top left; }
.is-active .mobile-view-surface, .is-preview .mobile-view-surface { pointer-events: auto; }
.mobile-view-content { display: flex; flex-direction: column; width: 100%; height: 100%; }
.is-preview .mobile-view-surface { outline: 3px solid var(--ui-color-border); }
.is-preview.is-active .mobile-view-surface { outline: 6px solid var(--ui-color-accent); }
@media (prefers-reduced-motion: reduce) { .mobile-view-label { transition: none; } }
</style>
