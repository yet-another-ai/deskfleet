<script setup lang="ts">
import { RotateCcwSquare, RotateCwSquare } from "@lucide/vue"
import { useElementSize } from "@vueuse/core"
import { computed, inject, onBeforeUnmount, ref, useTemplateRef, watchEffect } from "vue"
import { useI18n } from "vue-i18n"
import { registerPreviewActionsKey, type PreviewMode } from "../../services/preview.ts"

const props = defineProps<{
  src: string
  audio: boolean
  mode: PreviewMode
  fullscreen: boolean
  streaming: boolean
}>()
const emit = defineEmits<{ failed: [src: string] }>()
const { t } = useI18n()
const registerActions = inject(registerPreviewActionsKey, undefined)
const canvas = useTemplateRef<HTMLElement>("canvas")
const { width, height } = useElementSize(canvas)
const inline = computed(() => props.mode === "inline" && !props.fullscreen)
const rotation = ref(0)
const rotate = (delta: 90 | -90) => { rotation.value = (rotation.value + delta + 360) % 360 }
const rotatedBounds = computed(() => {
  if (rotation.value % 180 === 0 || width.value <= 0) return null
  const available = inline.value ? 384 : height.value
  return available > 0 ? { width: available, height: width.value } : null
})
const videoStyle = computed(() => ({
  ...(rotatedBounds.value ? { width: `${rotatedBounds.value.width}px`, height: `${rotatedBounds.value.height}px` } : {}),
  ...(rotation.value ? { transform: `rotate(${rotation.value}deg)` } : {}),
}))

watchEffect(() => {
  registerActions?.(props.audio ? [] : [
    { id: "rotate-left", icon: RotateCcwSquare, label: t("mermaid.rotateLeft"), onClick: () => rotate(-90) },
    { id: "rotate-right", icon: RotateCwSquare, label: t("mermaid.rotateRight"), onClick: () => rotate(90) },
  ])
})
onBeforeUnmount(() => registerActions?.([]))
</script>

<template>
  <div
    ref="canvas" data-preview-canvas
    class="relative flex flex-1 items-center justify-center overflow-hidden p-4"
    :class="!inline ? 'min-h-0' : audio ? 'min-h-20' : 'min-h-44'"
  >
    <div
      data-preview-stage class="flex h-full min-h-0 w-full items-center justify-center"
      :style="rotatedBounds && inline ? { height: `${rotatedBounds.width}px` } : undefined"
    >
      <!-- Only the preview toolbar knows how to download the original remote file. -->
      <audio
        v-if="audio"
        controls :controlslist="streaming ? 'nodownload' : undefined"
        preload="metadata" :loading="inline ? 'lazy' : undefined"
        :src="src" class="w-full max-w-md"
        @error="emit('failed', src)"
      />
      <video
        v-else
        controls :controlslist="streaming ? 'nodownload' : undefined"
        preload="metadata" :loading="inline ? 'lazy' : undefined"
        width="640" height="360" playsinline
        :src="src" :data-media-rotation="rotation"
        class="block rounded object-contain"
        :class="rotatedBounds ? 'max-h-none max-w-none shrink-0' : ['w-full', inline ? 'h-auto max-h-96' : 'h-full max-h-full']"
        :style="videoStyle"
        @error="emit('failed', src)"
      />
    </div>
  </div>
</template>
