<script setup lang="ts">
import { shallowRef, watch } from "vue"
import BottomSheetPanel from "./BottomSheetPanel.vue"

const props = defineProps<{
  open: boolean
  title: string
  background?: "canvas" | "sidebar"
  fitContent?: boolean
  preventClose?: boolean
  keepAlive?: boolean
}>()
const emit = defineEmits<{ close: []; afterClose: [] }>()
const opener = shallowRef<HTMLElement | null>(null)
watch(() => props.open, open => {
  if (!open) return
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  // Reopening an in-flight exit keeps the original outside focus destination.
  if (!active?.closest(".bottom-sheet")) opener.value = active
}, { immediate: true, flush: "sync" })
</script>

<template>
  <BottomSheetPanel
    :open="open"
    :title="title"
    :background="background"
    :fit-content="fitContent"
    :prevent-close="preventClose"
    :keep-alive="keepAlive"
    :opener="opener"
    @close="emit('close')"
    @after-close="emit('afterClose')"
  >
    <template v-if="$slots['header-leading']" #header-leading>
      <slot name="header-leading" />
    </template>
    <template v-if="$slots['header-trailing']" #header-trailing>
      <slot name="header-trailing" />
    </template>
    <slot />
  </BottomSheetPanel>
</template>
