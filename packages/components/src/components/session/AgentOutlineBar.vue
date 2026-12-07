<script setup lang="ts">
import { computed } from "vue"
import { useOutlineAudioStore } from "../../stores/outline-audio.ts"

const props = defineProps<{
  index: number
  count: number
  baseline: number
  staticWidth: number
  maxWidth: number
  trackWidth: number
  audioEnabled: boolean
  pointed: boolean
  rgb: boolean
  active: boolean
  scrubbing: boolean
}>()

const audio = useOutlineAudioStore()
const drivingAudio = computed(() => props.audioEnabled && audio.active && !props.pointed)
const transform = computed(() => {
  const width = drivingAudio.value
    ? audio.width(props.index, props.count, props.baseline, props.maxWidth)
    : props.staticWidth
  return `scaleX(${(width / props.trackWidth).toFixed(4)})`
})
const backgroundColor = computed(() => (props.rgb ? audio.color(props.index, props.active) : undefined))
</script>

<template>
  <span
    aria-hidden="true"
    :style="{ width: `${trackWidth}px`, transform, backgroundColor }"
    class="pointer-events-none origin-left shrink-0 rounded-full duration-150 ease-out [contain:layout_style] motion-reduce:transition-none"
    :class="[
      drivingAudio
        ? (rgb ? 'transition-[height]' : 'transition-[height,background-color]')
        : (rgb ? 'transition-[height,transform]' : 'transition-[height,transform,background-color]'),
      scrubbing && active ? 'h-[3px]' : 'h-0.5',
      active ? 'bg-ui-accent' : 'bg-ui-text-muted/45 group-hover:bg-ui-text-muted group-focus-visible:bg-ui-text-muted',
    ]"
  />
</template>
