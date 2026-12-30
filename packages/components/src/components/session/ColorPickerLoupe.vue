<script setup lang="ts">
import type { ApplicationCaptureRect } from "@deskfleet/client/application"
import { Check, Copy } from "@lucide/vue"
import { onClickOutside, onKeyStroke, useEventListener, useTimeoutFn } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"

const props = defineProps<{ target: HTMLElement | null }>()
const open = defineModel<boolean>("open", { default: false })
const { t } = useI18n()
const client = usePlatformClient()

interface ColorSample { hex: string; grid: string[]; x: number; y: number }
interface CapturedFrame { rect: ApplicationCaptureRect; pixels: ImageData }

const overlay = useTemplateRef<HTMLElement>("overlay")
const fullscreenRoot = ref<HTMLElement | "body">("body")
function syncFullscreenRoot(): void {
  fullscreenRoot.value = document.fullscreenElement instanceof HTMLElement ? document.fullscreenElement : "body"
}
useEventListener(document, "fullscreenchange", syncFullscreenRoot)
syncFullscreenRoot()
const pinned = ref(false)
const copied = ref(false)
const sample = shallowRef<ColorSample>()
const hasCapturePage = computed(() => Boolean(client.application?.capturePage))
const { start: resetCopied, stop: stopCopied } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
let scratch: HTMLCanvasElement | undefined
let frame: CapturedFrame | undefined
let lastPointer: { x: number; y: number } | undefined
let captureGeneration = 0
let touchPicking = false
let suppressClickUntil = 0
let eyeDropperAbort: AbortController | undefined

const toHex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map(v => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, "0")).join("").toUpperCase()}`

async function decodePng(png: Uint8Array): Promise<ImageData | undefined> {
  scratch ??= document.createElement("canvas")
  const ctx = scratch.getContext("2d", { willReadFrequently: true }) ?? scratch.getContext("2d")
  if (!ctx) return undefined
  const blob = new Blob([new Uint8Array(png)], { type: "image/png" })
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob)
    try {
      if (!bitmap.width || !bitmap.height) return undefined
      scratch.width = bitmap.width
      scratch.height = bitmap.height
      ctx.drawImage(bitmap, 0, 0)
      return ctx.getImageData(0, 0, bitmap.width, bitmap.height)
    } finally {
      bitmap.close?.()
    }
  }
  const url = URL.createObjectURL(blob)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("Could not decode captured image"))
      el.src = url
    })
    const width = image.naturalWidth || image.width
    const height = image.naturalHeight || image.height
    if (!width || !height) return undefined
    scratch.width = width
    scratch.height = height
    ctx.drawImage(image, 0, 0, width, height)
    return ctx.getImageData(0, 0, width, height)
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function captureTarget(): Promise<void> {
  const version = ++captureGeneration
  frame = undefined
  const target = props.target
  const capturePage = client.application?.capturePage
  if (!target || !capturePage) return
  const box = target.getBoundingClientRect()
  const x = Math.max(0, Math.floor(box.left))
  const y = Math.max(0, Math.floor(box.top))
  const viewportWidth = window.innerWidth > 0 ? window.innerWidth : Math.ceil(box.right)
  const viewportHeight = window.innerHeight > 0 ? window.innerHeight : Math.ceil(box.bottom)
  const width = Math.min(viewportWidth, Math.ceil(box.right)) - x
  const height = Math.min(viewportHeight, Math.ceil(box.bottom)) - y
  if (width <= 0 || height <= 0) return
  try {
    const png = await capturePage({ x, y, width, height })
    if (!png || !open.value || version !== captureGeneration) return
    const pixels = await decodePng(png)
    if (!pixels || !open.value || version !== captureGeneration) return
    frame = { rect: { x, y, width, height }, pixels }
    if (lastPointer && !pinned.value) sample.value = sampleAt(lastPointer.x, lastPointer.y)
  } catch {
    if (version === captureGeneration) close()
  }
}

function sampleAt(clientX: number, clientY: number): ColorSample | undefined {
  const current = frame
  if (!current) return undefined
  const { rect, pixels } = current
  if (clientX < rect.x || clientX >= rect.x + rect.width || clientY < rect.y || clientY >= rect.y + rect.height) {
    return undefined
  }
  const px = Math.min(pixels.width - 1, Math.max(0, Math.floor(((clientX - rect.x) / rect.width) * pixels.width)))
  const py = Math.min(pixels.height - 1, Math.max(0, Math.floor(((clientY - rect.y) / rect.height) * pixels.height)))
  const cellAt = (x: number, y: number) => {
    const cx = Math.min(pixels.width - 1, Math.max(0, x))
    const cy = Math.min(pixels.height - 1, Math.max(0, y))
    const i = (cy * pixels.width + cx) * 4
    return toHex(pixels.data[i] ?? 0, pixels.data[i + 1] ?? 0, pixels.data[i + 2] ?? 0)
  }
  const grid = Array.from({ length: 49 }, (_, idx) => cellAt(px + (idx % 7) - 3, py + Math.floor(idx / 7) - 3))
  const vw = window.innerWidth > 0 ? window.innerWidth : rect.x + rect.width
  const vh = window.innerHeight > 0 ? window.innerHeight : rect.y + rect.height
  const loupeWidth = 100
  const loupeHeight = 96
  const x = Math.round(Math.min(Math.max(8, vw - loupeWidth - 8), Math.max(8, clientX - loupeWidth / 2)))
  const above = clientY - loupeHeight - 16
  const y = Math.round(above >= 8 ? above : Math.min(Math.max(8, vh - loupeHeight - 8), clientY + 18))
  return { hex: grid[24]!, grid, x, y }
}

async function copyColor(): Promise<void> {
  if (!sample.value) return
  try { await navigator.clipboard.writeText(sample.value.hex) } catch { return }
  copied.value = true
  resetCopied()
}

function close(): void {
  ++captureGeneration
  eyeDropperAbort?.abort()
  eyeDropperAbort = undefined
  touchPicking = false
  suppressClickUntil = 0
  open.value = false
  pinned.value = false
  copied.value = false
  stopCopied()
  frame = undefined
  sample.value = undefined
  lastPointer = undefined
}

function onPointerDown(event: PointerEvent): void {
  if (!open.value) return
  suppressClickUntil = 0
  if (pinned.value || event.pointerType === "mouse") return
  touchPicking = true
  lastPointer = { x: event.clientX, y: event.clientY }
  sample.value = sampleAt(event.clientX, event.clientY)
}

function onPointerMove(event: PointerEvent): void {
  if (!open.value || pinned.value) return
  lastPointer = { x: event.clientX, y: event.clientY }
  sample.value = sampleAt(event.clientX, event.clientY)
}

function onPointerUp(event: PointerEvent): void {
  if (!open.value || !touchPicking) return
  touchPicking = false
  suppressClickUntil = performance.now() + 400
  const next = sampleAt(event.clientX, event.clientY) ?? sample.value
  if (!next) {
    close()
    return
  }
  sample.value = next
  pinned.value = true
}

function onPointerCancel(): void {
  touchPicking = false
}

function onPointerLeave(): void {
  if (!pinned.value) sample.value = undefined
}

function onOverlayClick(event: MouseEvent): void {
  if (!open.value) return
  if (performance.now() < suppressClickUntil) {
    suppressClickUntil = 0
    return
  }
  if (pinned.value) {
    close()
    return
  }
  const next = sampleAt(event.clientX || lastPointer?.x || 0, event.clientY || lastPointer?.y || 0) ?? sample.value
  if (!next) {
    close()
    return
  }
  sample.value = next
  pinned.value = true
}

async function pickViaEyeDropper(): Promise<void> {
  const version = ++captureGeneration
  const pick = client.application?.pickScreenColor
  if (!pick) { close(); return }
  eyeDropperAbort?.abort()
  const controller = new AbortController()
  eyeDropperAbort = controller
  try {
    const hex = await pick(controller.signal)
    if (!open.value || version !== captureGeneration) return
    if (!hex) { close(); return }
    const box = props.target?.getBoundingClientRect()
    const x = Math.max(8, Math.round((box?.left ?? 0) + 12))
    const y = Math.max(8, Math.round((box?.top ?? 0) + 12))
    sample.value = { hex: hex.toUpperCase(), grid: [], x, y }
    pinned.value = true
  } catch {
    if (version === captureGeneration) close()
  } finally {
    if (eyeDropperAbort === controller) eyeDropperAbort = undefined
  }
}

watch(open, value => {
  if (!value) { close(); return }
  if (client.application?.capturePage) void captureTarget()
  else if (client.application?.pickScreenColor) void pickViaEyeDropper()
  else close()
}, { immediate: true })

watch(() => props.target, () => {
  if (open.value && client.application?.capturePage) void captureTarget()
})

useEventListener(window, "resize", () => { if (open.value && !pinned.value) close() })
useEventListener(window, "scroll", () => { if (open.value) close() }, { capture: true })

onClickOutside(overlay, event => {
  const el = event.target as Element | null
  if (open.value && !el?.closest?.('[data-preview-action="color-picker"], [data-color-picker-loupe]')) close()
})

onKeyStroke("Escape", event => {
  if (!open.value) return
  event.preventDefault()
  close()
})

onBeforeUnmount(close)
</script>

<template>
  <div
    v-if="open && (hasCapturePage || sample)"
    ref="overlay"
    data-color-picker-overlay
    class="app-no-drag absolute inset-0 z-20 select-none"
    :class="hasCapturePage && (pinned ? 'cursor-crosshair' : 'cursor-crosshair touch-none')"
    @pointerdown.stop="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @pointerleave="onPointerLeave"
    @click.prevent.stop="onOverlayClick"
  >
    <Teleport :to="fullscreenRoot">
      <div
        v-if="sample"
        data-color-picker-loupe
        :data-color-picker-hex="sample.hex"
        :data-pinned="pinned ? 'true' : undefined"
        class="app-no-drag fixed z-50 flex flex-col items-center gap-1 select-none"
        :class="pinned ? 'pointer-events-auto cursor-default' : 'pointer-events-none'"
        :style="{ left: `${sample.x}px`, top: `${sample.y}px` }"
        @pointerdown.stop
        @pointermove.stop
        @click.stop
      >
        <div v-if="sample.grid.length" data-color-picker-grid class="grid h-16 w-16 grid-cols-7 grid-rows-7 overflow-hidden rounded-full border-2 border-ui-border-strong bg-ui-canvas shadow-ui-popover">
          <span
            v-for="(cellColor, index) in sample.grid"
            :key="index"
            :data-color-picker-center="index === 24 ? 'true' : undefined"
            :class="index === 24 && 'z-10 ring-1 ring-white outline-1 outline-black/60'"
            :style="{ backgroundColor: cellColor }"
          />
        </div>
        <div class="flex items-center gap-1.5 rounded-md border border-ui-border bg-ui-canvas/95 py-0.5 pr-1 pl-2 font-mono text-[11px] font-medium text-ui-text shadow-ui-card backdrop-blur-xs">
          <span data-color-picker-loupe-swatch class="h-2.5 w-2.5 shrink-0 rounded-full border border-ui-border-strong" :style="{ backgroundColor: sample.hex }" />
          <span>{{ sample.hex }}</span>
          <button
            type="button"
            data-color-picker-copy
            :data-preview-color="sample.hex"
            :data-copied="copied ? 'true' : undefined"
            :aria-label="t(copied ? 'common.copied' : 'common.copyLabel', { label: sample.hex })"
            :title="t(copied ? 'common.copied' : 'common.copyLabel', { label: sample.hex })"
            class="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text active:scale-[0.95]"
            @click.stop="copyColor"
          >
            <Check v-if="copied" :size="12" aria-hidden="true" />
            <Copy v-else :size="12" aria-hidden="true" />
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>
