<script setup lang="ts">
import { RotateCcw, RotateCcwSquare, RotateCwSquare, ZoomIn, ZoomOut } from "@lucide/vue"
import { useResizeObserver } from "@vueuse/core"
import { computed, inject, nextTick, onBeforeUnmount, ref, useTemplateRef, watch, watchEffect } from "vue"
import { useI18n } from "vue-i18n"
import { useRegionComments } from "../../composables/useInlineComments.ts"
import { registerPreviewActionsKey, type PreviewCommentTarget, type PreviewMode } from "../../services/preview.ts"
import { usePanZoom } from "../../composables/usePanZoom.ts"
import PreviewCanvasOverlay from "./PreviewCanvasOverlay.vue"

const props = defineProps<{
  src: string
  alt: string
  mode: PreviewMode
  fullscreen?: boolean
  svgSource?: string
  commentTarget?: PreviewCommentTarget
  commentMode?: boolean
}>()

const emit = defineEmits<{ focus: [] }>()
const { t } = useI18n()
const registerActions = inject(registerPreviewActionsKey, undefined)
const canvas = useTemplateRef<HTMLElement>("canvas")
const stage = useTemplateRef<HTMLElement>("stage")
const image = useTemplateRef<HTMLImageElement>("image")
const rotation = ref<0 | 90 | 180 | 270>(0)
const canvasSize = ref({ width: 0, height: 0 })
useResizeObserver(canvas, entries => {
  const rect = entries[0]?.contentRect
  canvasSize.value = { width: rect?.width ?? 0, height: rect?.height ?? 0 }
})
let cancelRegion = () => {}
const { scale, panX, panY, dragging, moved, holdRing, cancelHold, zoomIn, zoomOut, resetView, setView, startDrag, moveDrag, endDrag } = usePanZoom({
  disabled: () => Boolean(props.commentMode),
  onPanActivate: () => cancelRegion(),
})
const { canComment, regions, mediaBox, updateMediaBox, removeRegion, cancelSelection } = useRegionComments({
  canvas, stage, media: () => image.value, scale: () => scale.value, target: () => props.commentTarget,
  enabled: () => Boolean(props.commentMode),
  kindLabel: () => (props.svgSource ? "svg" : "image"), svgSource: () => props.svgSource,
  disabled: () => dragging.value, onStartDrag: cancelHold, focusView: setView,
})
cancelRegion = cancelSelection
const quarterTurn = computed(() => rotation.value % 180 !== 0)
const rotatedBounds = computed(() => {
  if (!quarterTurn.value || canvasSize.value.width <= 0) return null
  const height = props.mode === "inline" && !props.fullscreen ? 384 : canvasSize.value.height
  return height > 0 ? { width: height, height: canvasSize.value.width } : null
})
const stageStyle = computed(() => ({
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${scale.value})`,
  ...(rotatedBounds.value && props.mode === "inline" && !props.fullscreen ? { height: `${rotatedBounds.value.width}px` } : {}),
}))
const imageStyle = computed(() => ({
  ...(rotatedBounds.value ? { width: `${rotatedBounds.value.width}px`, height: `${rotatedBounds.value.height}px` } : {}),
  ...(rotation.value ? { transform: `rotate(${rotation.value}deg)` } : {}),
}))
const rotate = (delta: 90 | -90) => { rotation.value = (((rotation.value + delta) % 360) + 360) % 360 as 0 | 90 | 180 | 270 }
const resetAll = () => { resetView(); rotation.value = 0 }
watch(() => props.src, () => { rotation.value = 0; void nextTick(updateMediaBox) })
watch([rotation, () => props.fullscreen], () => { void nextTick(updateMediaBox) })

watchEffect(() => {
  registerActions?.([
    { id: "zoom-in", icon: ZoomIn, label: t("mermaid.zoomIn"), onClick: zoomIn },
    { id: "zoom-out", icon: ZoomOut, label: t("mermaid.zoomOut"), onClick: zoomOut },
    { id: "rotate-left", icon: RotateCcwSquare, label: t("mermaid.rotateLeft"), onClick: () => rotate(-90) },
    { id: "rotate-right", icon: RotateCwSquare, label: t("mermaid.rotateRight"), onClick: () => rotate(90) },
    { id: "reset", icon: RotateCcw, label: t("mermaid.resetView"), onClick: resetAll },
  ])
})

onBeforeUnmount(() => { registerActions?.([]) })

function onWheel(event: WheelEvent): void {
  if (props.commentMode) return
  if (!event.ctrlKey && !event.metaKey && props.mode === "inline" && !props.fullscreen) return
  event.preventDefault()
  if (event.deltaY < 0) zoomIn()
  else if (event.deltaY > 0) zoomOut()
}

function focusImage(): void {
  if (props.commentMode) return
  if (props.mode === "inline" && !props.fullscreen && !moved.value) emit("focus")
}

function onContextMenu(event: MouseEvent): void {
  const pointerType = "pointerType" in event ? (event as PointerEvent).pointerType : undefined
  const caps = (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities
  // Suppress touch long-press image callouts/peek while preserving desktop right-click menus.
  if (pointerType === "touch" || caps?.firesTouchEvents === true) {
    event.preventDefault()
  }
}
</script>

<template>
  <div
    ref="canvas"
    data-preview-canvas
    class="relative flex flex-1 items-center justify-center overflow-hidden p-4 select-none [-webkit-touch-callout:none] [-webkit-user-select:none]"
    :class="[fullscreen || mode !== 'inline' ? 'min-h-0 touch-none' : 'min-h-44', canComment ? 'cursor-crosshair' : dragging ? 'cursor-grabbing' : 'cursor-grab']"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="endDrag"
    @pointercancel="endDrag"
    @lostpointercapture="endDrag"
    @contextmenu="onContextMenu"
    @wheel="onWheel"
  >
    <div
      ref="stage"
      data-preview-stage
      class="relative flex h-full w-full items-center justify-center"
      :style="stageStyle"
    >
      <img
        ref="image"
        :src="src"
        :alt="alt"
        draggable="false"
        :data-media-rotation="rotation"
        class="block rounded object-contain select-none [-webkit-touch-callout:none] [-webkit-user-select:none] [-webkit-user-drag:none]"
        :class="[
          rotatedBounds ? 'max-h-none max-w-none shrink-0' : ['w-full', mode === 'inline' && !fullscreen ? 'max-h-96' : 'h-full max-h-full'],
          mode === 'inline' && !fullscreen && 'cursor-zoom-in',
        ]"
        :style="imageStyle"
        @load="updateMediaBox"
        @click="focusImage"
      >
      <PreviewCanvasOverlay part="regions" :regions="regions" :media-box="mediaBox" :scale="scale" @remove="removeRegion" />
    </div>
    <PreviewCanvasOverlay part="ring" :hold-ring="holdRing" />
  </div>
</template>
