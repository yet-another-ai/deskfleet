<script setup lang="ts">
import { useTemplateRef, watch } from "vue"

const props = withDefaults(defineProps<{
  html: string
  title: string
  compact: boolean
  masked?: boolean
}>(), {
  masked: false,
})

const emit = defineEmits<{ focus: [] }>()
const frame = useTemplateRef<HTMLIFrameElement>("frame")
const previewHostSrc = `${import.meta.env.BASE_URL}html-preview.html`

let frameReady = false
let lastPostedHtml: string | undefined

function postHtml(nextHtml: string, target: HTMLIFrameElement | null = frame.value): void {
  if (!frameReady || nextHtml === lastPostedHtml) return
  const win = target?.contentWindow
  if (!win) return
  lastPostedHtml = nextHtml
  win.postMessage({ html: nextHtml }, "*")
}

function onLoad(event: Event): void {
  const target = event.currentTarget instanceof HTMLIFrameElement ? event.currentTarget : frame.value
  if (!target?.contentWindow) return
  frameReady = true
  lastPostedHtml = undefined
  postHtml(props.html, target)
}

watch(() => props.html, nextHtml => {
  postHtml(nextHtml)
})
</script>

<template>
  <div class="relative min-h-0" :class="compact ? 'h-[60vh]' : 'flex-1'">
    <iframe
      ref="frame"
      data-html-preview
      :src="previewHostSrc"
      sandbox="allow-scripts allow-forms"
      :title="title"
      class="h-full w-full bg-white"
      :class="[compact ? 'rounded border border-ui-border' : 'border-0', masked && 'pointer-events-none']"
      @load="onLoad"
      @focus="emit('focus')"
    />
    <div v-if="masked" class="absolute inset-0 z-10" aria-hidden="true" />
  </div>
</template>
