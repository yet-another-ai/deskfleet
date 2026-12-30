<script setup lang="ts">
import { Check, Copy, RotateCcw, ZoomIn, ZoomOut } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { computed, inject, nextTick, onBeforeUnmount, ref, useTemplateRef, watch, watchEffect } from "vue"
import { useI18n } from "vue-i18n"
import UiScrollArea from "../../components/common/UiScrollArea.vue"
import PreviewCanvasOverlay from "../../components/session/PreviewCanvasOverlay.vue"
import { useRegionComments } from "../../composables/useInlineComments.ts"
import { usePanZoom } from "../../composables/usePanZoom.ts"
import { registerPreviewActionsKey, type PreviewCommentTarget, type PreviewMode } from "../../services/preview.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { extractMermaidElements, MERMAID_COMMENT_SELECTABLES } from "./mermaid-comments.ts"
import { renderMermaidDiagram } from "./mermaid.ts"

const props = withDefaults(defineProps<{
  text?: string
  code?: string
  mode?: PreviewMode
  loading?: boolean
  commentTarget?: PreviewCommentTarget
  commentMode?: boolean
}>(), {
  mode: "inline",
  loading: false,
  commentMode: false,
})

const diagramCode = computed(() => props.text ?? props.code ?? "")
const { t } = useI18n()
const appearance = getActivePinia() ? useAppearanceStore() : undefined
const isDark = computed(() => appearance?.isDark ?? false)
const registerActions = inject(registerPreviewActionsKey, undefined)
const canvas = useTemplateRef<HTMLElement>("canvas")
const stage = useTemplateRef<HTMLElement>("stage")
const svg = ref<string>()
const copied = ref(false)
let cancelRegion = () => {}
const { scale, panX, panY, dragging, holdRing, cancelHold, zoomIn, zoomOut, resetView, setView, startDrag, moveDrag, endDrag } = usePanZoom({
  disabled: () => props.commentMode,
  onPanActivate: () => cancelRegion(),
})
const { canComment, regions, mediaBox, updateMediaBox, removeRegion, cancelSelection } = useRegionComments({
  canvas,
  stage,
  media: () => stage.value?.querySelector<SVGSVGElement>("[data-mermaid-content] > svg"),
  scale: () => scale.value,
  target: () => (svg.value ? props.commentTarget : undefined),
  enabled: () => props.commentMode,
  kindLabel: () => "mermaid",
  previewId: "mermaid",
  selectables: MERMAID_COMMENT_SELECTABLES,
  extractElements: ({ selected }) => extractMermaidElements(selected),
  disabled: () => dragging.value,
  onStartDrag: cancelHold,
  focusView: setView,
})
cancelRegion = cancelSelection
watch(svg, () => { void nextTick(updateMediaBox) })
let generation = 0
let disposed = false
let copiedTimer: ReturnType<typeof setTimeout> | undefined
let debounceTimer: ReturnType<typeof setTimeout> | undefined

function triggerRender(code: string, dark: boolean, isStreaming: boolean, version: number): void {
  const trimmed = code.trim()
  if (!trimmed) {
    svg.value = undefined
    return
  }
  void renderMermaidDiagram(trimmed, dark)
    .then(rendered => { if (!disposed && version === generation) svg.value = rendered })
    .catch(() => {
      // During streaming, keep the last valid SVG instead of flashing back to <pre><code> on incomplete syntax.
      if (!disposed && version === generation && !isStreaming) svg.value = undefined
    })
}

watchImmediate([diagramCode, isDark, () => props.loading], ([code, dark, isStreaming]) => {
  const version = ++generation
  clearTimeout(debounceTimer)
  if (!code.trim()) {
    svg.value = undefined
    return
  }
  if (isStreaming) {
    debounceTimer = setTimeout(() => {
      if (!disposed && version === generation) triggerRender(code, dark, true, version)
    }, 120)
  } else {
    triggerRender(code, dark, false, version)
  }
})

async function copyCode(): Promise<void> {
  try { await navigator.clipboard.writeText(diagramCode.value) } catch { return }
  clearTimeout(copiedTimer)
  copied.value = true
  copiedTimer = setTimeout(() => { if (!disposed) copied.value = false }, 1500)
}

watchEffect(() => {
  registerActions?.(svg.value
    ? [
        { id: "zoom-in", icon: ZoomIn, label: t("mermaid.zoomIn"), onClick: zoomIn },
        { id: "zoom-out", icon: ZoomOut, label: t("mermaid.zoomOut"), onClick: zoomOut },
        { id: "reset", icon: RotateCcw, label: t("mermaid.resetView"), onClick: resetView },
        { id: "copy", icon: copied.value ? Check : Copy, label: t(copied.value ? "common.copied" : "common.copy"), onClick: () => { void copyCode() } },
      ]
    : [])
})

function onWheel(event: WheelEvent): void {
  if (props.commentMode) return
  if (!event.ctrlKey && !event.metaKey && props.mode === "inline") return
  event.preventDefault()
  if (event.deltaY < 0) zoomIn()
  else if (event.deltaY > 0) zoomOut()
}

onBeforeUnmount(() => {
  disposed = true
  ++generation
  clearTimeout(copiedTimer)
  clearTimeout(debounceTimer)
  registerActions?.([])
})
</script>

<template>
  <div
    v-if="svg"
    ref="canvas"
    data-mermaid-canvas
    class="relative flex min-h-44 flex-1 items-center justify-center overflow-hidden p-4 select-none"
    :class="[mode !== 'inline' && 'touch-none', dragging ? 'cursor-grabbing' : canComment ? 'cursor-crosshair' : 'cursor-grab']"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="endDrag"
    @pointercancel="endDrag"
    @lostpointercapture="endDrag"
    @wheel="onWheel"
  >
    <div
      ref="stage"
      data-mermaid-stage
      class="relative flex w-full items-center justify-center"
      :style="{ transform: `translate(${panX}px, ${panY}px) scale(${scale})` }"
    >
      <div data-mermaid-content class="contents" v-html="svg" />
      <PreviewCanvasOverlay part="regions" :regions="regions" :media-box="mediaBox" :scale="scale" @remove="removeRegion" />
    </div>
    <PreviewCanvasOverlay part="ring" :hold-ring="holdRing" />
  </div>
  <UiScrollArea v-else orientation="horizontal" fade-size="sm">
    <pre class="!m-0 !overflow-visible !border-0 p-3"><code>{{ diagramCode }}</code></pre>
  </UiScrollArea>
</template>
