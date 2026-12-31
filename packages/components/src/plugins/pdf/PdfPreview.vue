<script setup lang="ts">
import { ChevronLeft, ChevronRight, RotateCcw, ZoomIn, ZoomOut } from "@lucide/vue"
import { useDebounceFn, useElementSize, useEventListener, watchImmediate } from "@vueuse/core"
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs"
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"
import { computed, inject, onBeforeUnmount, ref, shallowRef, useId, useTemplateRef, watch, watchEffect } from "vue"
import { useI18n } from "vue-i18n"
import UiButton from "../../components/common/UiButton.vue"
import type { PreviewViewerPluginProps } from "../../sdk/index.ts"
import { registerPreviewActionsKey } from "../../services/preview.ts"

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const ZOOM_STEP = 1.25
const WHEEL_ZOOM_SENSITIVITY = 0.004
const WHEEL_RASTER_DEBOUNCE_MS = 90

const props = defineProps<PreviewViewerPluginProps>()

const { t } = useI18n()
const pageStatusId = useId()
const registerActions = inject(registerPreviewActionsKey, undefined)
const root = useTemplateRef<HTMLElement>("root")
const viewport = useTemplateRef<HTMLElement>("viewport")
const measure = useTemplateRef<HTMLElement>("measure")
const surface = useTemplateRef<HTMLElement>("surface")
const { width } = useElementSize(measure)
const pdf = shallowRef<PDFDocumentProxy>()
const pageNumber = ref(1)
const pageInput = ref("1")
const zoom = ref(1)
const rasterZoom = ref(1)
const pageText = ref("")
const retry = ref(0)
const loading = ref(true)
const hasRenderedPage = ref(false)
const error = ref<string>()

let renderedDoc: PDFDocumentProxy | undefined
let renderedPage = 0
let extractedTextDoc: PDFDocumentProxy | undefined
let extractedTextPage = 0

const zoomPercent = computed(() => Math.round(zoom.value * 100))
const surfaceStyle = computed(() => {
  if (width.value <= 0) return undefined
  return { width: `${Math.max(1, Math.round(width.value * zoom.value))}px` }
})

function clampZoom(value: number): number {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
  return Math.round(clamped * 10_000) / 10_000
}

const scheduleRasterZoom = useDebounceFn((target: number) => {
  rasterZoom.value = target
}, WHEEL_RASTER_DEBOUNCE_MS)

function setImmediateZoom(next: number): void {
  scheduleRasterZoom.cancel()
  zoom.value = next
  rasterZoom.value = next
}

function stepZoom(factor: number): void {
  const next = clampZoom(Math.round(zoom.value * factor * 100) / 100)
  setImmediateZoom(next)
}
const zoomIn = () => stepZoom(ZOOM_STEP)
const zoomOut = () => stepZoom(1 / ZOOM_STEP)
const resetZoom = () => setImmediateZoom(1)

function normalizeWheelDeltaPixels(event: WheelEvent): number {
  if (event.deltaMode === 1) return event.deltaY * 16
  if (event.deltaMode === 2) return event.deltaY * 100
  return event.deltaY
}

function resetPageInput(): void {
  pageInput.value = String(pageNumber.value)
}

function onPageInputEscape(event: KeyboardEvent): void {
  if (pageInput.value === String(pageNumber.value)) return
  event.preventDefault()
  event.stopPropagation()
  resetPageInput()
}

function commitPageInput(): void {
  if (!pdf.value) return
  const trimmed = pageInput.value.trim()
  if (!/^\d+$/u.test(trimmed)) {
    resetPageInput()
    return
  }
  const clamped = Math.min(pdf.value.numPages, Math.max(1, Number.parseInt(trimmed, 10)))
  pageNumber.value = clamped
  pageInput.value = String(clamped)
}

function onWheel(event: WheelEvent): void {
  if (!pdf.value || (!event.ctrlKey && !event.metaKey)) return
  event.preventDefault()
  const deltaPixels = normalizeWheelDeltaPixels(event)
  if (!Number.isFinite(deltaPixels) || deltaPixels === 0) return
  const next = clampZoom(zoom.value * Math.exp(-deltaPixels * WHEEL_ZOOM_SENSITIVITY))
  if (next === zoom.value) return
  zoom.value = next
  void scheduleRasterZoom(next)
}

useEventListener(root, "wheel", onWheel, { passive: false })

watch(pageNumber, next => {
  pageInput.value = String(next)
  scheduleRasterZoom.cancel()
  rasterZoom.value = zoom.value
}, { immediate: true })

watchEffect(() => {
  registerActions?.(pdf.value
    ? [
        { id: "zoom-in", icon: ZoomIn, label: t("mermaid.zoomIn"), onClick: zoomIn },
        { id: "zoom-out", icon: ZoomOut, label: t("mermaid.zoomOut"), onClick: zoomOut },
        { id: "reset", icon: RotateCcw, label: t("mermaid.resetView"), onClick: resetZoom },
      ]
    : [])
})

onBeforeUnmount(() => {
  scheduleRasterZoom.cancel()
  registerActions?.([])
})

GlobalWorkerOptions.workerSrc = workerUrl
const assetBase = new URL(`${import.meta.env.BASE_URL}pdfjs/`, document.baseURI).href

watchImmediate([() => props.content, () => props.data, retry], async ([src, data], previous, onCleanup) => {
  let active = true
  pdf.value = undefined
  renderedDoc = undefined
  renderedPage = 0
  extractedTextDoc = undefined
  extractedTextPage = 0
  hasRenderedPage.value = false
  surface.value?.replaceChildren()
  if (src !== previous?.[0] || data !== previous?.[1]) {
    pageNumber.value = 1
    resetPageInput()
    setImmediateZoom(1)
  }
  loading.value = true
  error.value = undefined

  try {
    // PDF.js transfers the buffer to its worker. Downloads and other preview windows retain the original.
    const task = getDocument({
      ...(data ? { data: new Uint8Array(data) } : { url: src }),
      cMapUrl: `${assetBase}cmaps/`,
      standardFontDataUrl: `${assetBase}standard_fonts/`,
      iccUrl: `${assetBase}iccs/`,
      wasmUrl: `${assetBase}wasm/`,
    })
    onCleanup(() => { active = false; void task.destroy() })
    const loaded = await task.promise
    if (active) {
      pageNumber.value = Math.min(pageNumber.value, loaded.numPages)
      resetPageInput()
      pdf.value = loaded
    }
  } catch (reason) {
    if (active) {
      loading.value = false
      error.value = reason instanceof Error && reason.name === "PasswordException" ? "files.pdfPasswordRequired" : "files.pdfUnavailable"
    }
  }
})

watch([pdf, pageNumber, width, rasterZoom, surface], async ([doc, number, availableWidth, zoomFactor, host], _previous, onCleanup) => {
  if (!doc || !host || availableWidth <= 0) return
  let active = true
  let page: PDFPageProxy | undefined
  let render: RenderTask | undefined
  const canvas = document.createElement("canvas")
  canvas.className = "block h-auto w-full bg-white shadow-sm"
  canvas.setAttribute("aria-hidden", "true")
  if (!hasRenderedPage.value) loading.value = true
  error.value = undefined
  if (doc !== renderedDoc || number !== renderedPage) {
    renderedDoc = doc
    renderedPage = number
    pageText.value = ""
    extractedTextDoc = undefined
    extractedTextPage = 0
    if (viewport.value) viewport.value.scrollTop = 0
  }
  onCleanup(() => {
    active = false
    render?.cancel()
    page?.cleanup()
  })

  try {
    page = await doc.getPage(number)
    if (!active) return
    const unit = page.getViewport({ scale: 1 })
    const targetWidth = availableWidth * zoomFactor
    // Fit the zoomed panel width at device resolution, within a single canvas's pixel and dimension limits.
    const scale = Math.min(
      targetWidth * window.devicePixelRatio / unit.width,
      8192 / Math.max(unit.width, unit.height),
      Math.sqrt(16_777_216 / (unit.width * unit.height)),
    )
    const raster = page.getViewport({ scale })
    canvas.width = Math.max(1, Math.floor(raster.width))
    canvas.height = Math.max(1, Math.floor(raster.height))
    render = page.render({ canvas, viewport: raster })
    await render.promise
    if (!active) return
    host.replaceChildren(canvas)
    hasRenderedPage.value = true
    loading.value = false
  } catch {
    if (active) {
      hasRenderedPage.value = false
      loading.value = false
      error.value = "files.pdfUnavailable"
    }
    return
  }

  // Only extract page text when (doc, pageNumber) changed; retry if a prior extraction failed.
  if (extractedTextDoc !== doc || extractedTextPage !== number) {
    const content = await page.getTextContent().catch(() => undefined)
    if (active && content) {
      extractedTextDoc = doc
      extractedTextPage = number
      pageText.value = content.items.map(item => "str" in item ? item.str : "").join(" ")
    }
  }
}, { flush: "post" })
</script>

<template>
  <div
    ref="root"
    data-pdf-preview
    class="relative w-full overflow-hidden bg-ui-canvas"
    :class="mode === 'dialog' ? 'h-[60vh] min-h-0 flex-auto' : mode === 'inline' ? 'h-96 flex-none' : 'h-full min-h-0 flex-1'"
  >
    <div class="absolute inset-0 flex min-h-0 flex-col">
      <div v-if="pdf" class="flex shrink-0 items-center justify-center gap-2 border-b border-ui-border bg-ui-surface px-2 py-1">
        <UiButton data-pdf-previous variant="ghost" size="icon" :label="t('files.pdfPreviousPage')" :disabled="pageNumber <= 1" @click="pageNumber--">
          <ChevronLeft :size="16" aria-hidden="true" />
        </UiButton>
        <form class="flex items-center gap-1.5 text-xs text-ui-text-muted tabular-nums" @submit.prevent="commitPageInput">
          <input
            v-model="pageInput"
            data-pdf-page-input
            type="text"
            inputmode="numeric"
            enterkeyhint="go"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            :aria-label="t('files.pdfGoToPage')"
            :aria-describedby="pageStatusId"
            class="w-11 rounded border border-ui-border bg-ui-canvas px-1.5 py-0.5 text-center text-xs text-ui-text tabular-nums focus-visible:outline-2 focus-visible:outline-ui-accent"
            @blur="commitPageInput"
            @keydown.escape="onPageInputEscape"
          >
          <span aria-hidden="true">/ {{ pdf.numPages }}</span>
        </form>
        <UiButton data-pdf-next variant="ghost" size="icon" :label="t('files.pdfNextPage')" :disabled="pageNumber >= pdf.numPages" @click="pageNumber++">
          <ChevronRight :size="16" aria-hidden="true" />
        </UiButton>
        <span v-if="zoomPercent !== 100" data-pdf-zoom-readout class="text-xs text-ui-text-muted tabular-nums">{{ zoomPercent }}%</span>
        <span :id="pageStatusId" aria-live="polite" class="sr-only">{{ t('files.pdfPage', { page: pageNumber, total: pdf.numPages }) }}</span>
      </div>
      <div class="relative min-h-0 flex-1">
        <div ref="viewport" class="absolute inset-0 overflow-auto p-3 [scrollbar-gutter:stable]">
          <div ref="measure" class="w-full" />
          <div ref="surface" class="mx-auto w-full" :style="surfaceStyle" />
          <p v-if="pageText && !loading && !error" class="sr-only">{{ pageText }}</p>
        </div>
        <div v-if="loading" role="status" class="absolute inset-0 grid place-items-center bg-ui-canvas p-4 text-sm text-ui-text-muted">{{ t('files.pdfLoading') }}</div>
        <div v-else-if="error" class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-ui-canvas p-4">
          <p role="alert" class="m-0 text-sm text-ui-danger">{{ t(error) }}</p>
          <UiButton v-if="error !== 'files.pdfPasswordRequired'" data-pdf-retry @click="retry++">{{ t('files.retry') }}</UiButton>
        </div>
      </div>
    </div>
  </div>
</template>
