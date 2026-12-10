<script setup lang="ts">
import { ChevronLeft, ChevronRight } from "@lucide/vue"
import { useElementSize, watchImmediate } from "@vueuse/core"
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs"
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"
import { ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import UiButton from "../../components/common/UiButton.vue"
import type { PreviewViewerPluginProps } from "../../sdk/index.ts"

const props = defineProps<PreviewViewerPluginProps>()

const { t } = useI18n()
const viewport = useTemplateRef<HTMLElement>("viewport")
const surface = useTemplateRef<HTMLElement>("surface")
const { width } = useElementSize(surface)
const pdf = shallowRef<PDFDocumentProxy>()
const pageNumber = ref(1)
const pageText = ref("")
const retry = ref(0)
const loading = ref(true)
const error = ref<string>()

GlobalWorkerOptions.workerSrc = workerUrl
const assetBase = new URL(`${import.meta.env.BASE_URL}pdfjs/`, document.baseURI).href

watchImmediate([() => props.content, () => props.data, retry], async ([src, data], previous, onCleanup) => {
  let active = true
  pdf.value = undefined
  if (src !== previous?.[0] || data !== previous?.[1]) pageNumber.value = 1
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
      pdf.value = loaded
    }
  } catch (reason) {
    if (active) {
      loading.value = false
      error.value = reason instanceof Error && reason.name === "PasswordException" ? "files.pdfPasswordRequired" : "files.pdfUnavailable"
    }
  }
})

watch([pdf, pageNumber, width, surface], async ([doc, number, availableWidth, host], previous, onCleanup) => {
  if (!doc || !host || availableWidth <= 0) return
  let active = true
  let page: PDFPageProxy | undefined
  let render: RenderTask | undefined
  const canvas = document.createElement("canvas")
  canvas.className = "block h-auto w-full bg-white shadow-sm"
  canvas.setAttribute("aria-hidden", "true")
  loading.value = true
  error.value = undefined
  if (doc !== previous[0] || number !== previous[1]) {
    pageText.value = ""
    if (viewport.value) viewport.value.scrollTop = 0
  }
  onCleanup(() => {
    active = false
    render?.cancel()
    page?.cleanup()
    canvas.remove()
  })

  try {
    page = await doc.getPage(number)
    if (!active) return
    const unit = page.getViewport({ scale: 1 })
    // Fit the panel at device resolution, within a single canvas's pixel and dimension limits.
    const scale = Math.min(
      availableWidth * window.devicePixelRatio / unit.width,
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
    loading.value = false
  } catch {
    if (active) {
      loading.value = false
      error.value = "files.pdfUnavailable"
    }
    return
  }

  // Scanned pages may have no text. Text extraction is independent of a successful visual preview.
  const content = await page.getTextContent().catch(() => undefined)
  if (active && content) pageText.value = content.items.map(item => "str" in item ? item.str : "").join(" ")
}, { flush: "post" })
</script>

<template>
  <div
    data-pdf-preview
    class="relative w-full overflow-hidden bg-ui-canvas"
    :class="mode === 'dialog' ? 'h-[60vh] flex-none' : mode === 'inline' ? 'h-96 flex-none' : 'h-full min-h-0 flex-1'"
  >
    <div class="absolute inset-0 flex min-h-0 flex-col">
      <div v-if="pdf" class="flex shrink-0 items-center justify-center gap-2 border-b border-ui-border bg-ui-surface px-2 py-1">
        <UiButton data-pdf-previous variant="ghost" size="icon" :label="t('files.pdfPreviousPage')" :disabled="pageNumber <= 1" @click="pageNumber--">
          <ChevronLeft :size="16" aria-hidden="true" />
        </UiButton>
        <span aria-live="polite" class="text-xs text-ui-text-muted tabular-nums">{{ t('files.pdfPage', { page: pageNumber, total: pdf.numPages }) }}</span>
        <UiButton data-pdf-next variant="ghost" size="icon" :label="t('files.pdfNextPage')" :disabled="pageNumber >= pdf.numPages" @click="pageNumber++">
          <ChevronRight :size="16" aria-hidden="true" />
        </UiButton>
      </div>
      <div class="relative min-h-0 flex-1">
        <div ref="viewport" class="absolute inset-0 overflow-auto p-3 [scrollbar-gutter:stable]">
          <div ref="surface" class="mx-auto w-full" />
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
