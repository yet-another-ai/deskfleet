<script setup lang="ts">
import { Pipette, RotateCcw, ZoomIn, ZoomOut } from "@lucide/vue"
import { inject, nextTick, onBeforeUnmount, ref, useTemplateRef, watch, watchEffect } from "vue"
import { useI18n } from "vue-i18n"
import { useRegionComments } from "../../composables/useInlineComments.ts"
import { registerPreviewActionsKey, type PreviewCommentTarget, type PreviewMode } from "../../services/preview.ts"
import { usePanZoom } from "../../composables/usePanZoom.ts"
import ColorPickerLoupe from "./ColorPickerLoupe.vue"
import PreviewCanvasOverlay from "./PreviewCanvasOverlay.vue"

const props = defineProps<{
  src: string
  alt: string
  mode: PreviewMode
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
const pickingColor = ref(false)
watch(() => props.commentMode, active => {
  if (active && pickingColor.value) pickingColor.value = false
})
let cancelRegion = () => {}
const { scale, panX, panY, dragging, moved, holdRing, cancelHold, zoomIn, zoomOut, resetView, setView, startDrag, moveDrag, endDrag } = usePanZoom({
  disabled: () => pickingColor.value,
  onPanActivate: () => cancelRegion(),
})
const { canComment, regions, mediaBox, updateMediaBox, removeRegion, cancelSelection } = useRegionComments({
  canvas, stage, media: () => image.value, scale: () => scale.value, target: () => props.commentTarget,
  enabled: () => Boolean(props.commentMode),
  kindLabel: () => (props.svgSource ? "svg" : "image"), svgSource: () => props.svgSource,
  disabled: () => pickingColor.value || dragging.value, onStartDrag: cancelHold, focusView: setView,
})
cancelRegion = cancelSelection
watch(() => props.src, () => { void nextTick(updateMediaBox) })

watchEffect(() => {
  registerActions?.([
    { id: "zoom-in", icon: ZoomIn, label: t("mermaid.zoomIn"), onClick: zoomIn },
    { id: "zoom-out", icon: ZoomOut, label: t("mermaid.zoomOut"), onClick: zoomOut },
    { id: "reset", icon: RotateCcw, label: t("mermaid.resetView"), onClick: resetView },
    { id: "color-picker", icon: Pipette, label: t("mermaid.pickColor"), pressed: pickingColor.value, onClick: () => { pickingColor.value = !pickingColor.value } },
  ])
})

onBeforeUnmount(() => { registerActions?.([]) })

function onWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey && props.mode === "inline") return
  event.preventDefault()
  if (event.deltaY < 0) zoomIn()
  else if (event.deltaY > 0) zoomOut()
}

function focusImage(): void {
  if (props.mode === "inline" && !moved.value) emit("focus")
}
</script>

<template>
  <div
    ref="canvas"
    data-preview-canvas
    class="relative flex min-h-44 flex-1 items-center justify-center overflow-hidden p-4 select-none"
    :class="[mode !== 'inline' && 'touch-none', pickingColor || canComment ? 'cursor-crosshair' : dragging ? 'cursor-grabbing' : 'cursor-grab']"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="endDrag"
    @pointercancel="endDrag"
    @lostpointercapture="endDrag"
    @wheel="onWheel"
  >
    <div
      ref="stage"
      data-preview-stage
      class="relative flex h-full w-full items-center justify-center"
      :style="{ transform: `translate(${panX}px, ${panY}px) scale(${scale})` }"
    >
      <img ref="image" :src="src" :alt="alt" draggable="false" class="max-h-full max-w-full rounded object-contain select-none" :class="[mode === 'inline' && 'max-h-96', mode === 'inline' && !pickingColor && 'cursor-zoom-in']" @load="updateMediaBox" @click="focusImage">
      <PreviewCanvasOverlay part="regions" :regions="regions" :media-box="mediaBox" :scale="scale" @remove="removeRegion" />
    </div>
    <PreviewCanvasOverlay part="ring" :hold-ring="holdRing" />
    <ColorPickerLoupe v-model:open="pickingColor" :media="image" />
  </div>
</template>
