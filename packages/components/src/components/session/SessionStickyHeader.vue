<script setup lang="ts">
import { injectCollapsibleRootContext } from "reka-ui"
import { nextTick, useTemplateRef } from "vue"
import { instantSpringClose } from "../common/SpringCollapse.vue"

defineOptions({ inheritAttrs: false })
const { top = "var(--session-sticky-top, 0px)", height = "var(--session-row-h, 2rem)" } = defineProps<{ top?: string; height?: string }>()
const context = injectCollapsibleRootContext()
const headerRef = useTemplateRef<HTMLElement>("header")
let capturedOffset: number | undefined

function onCapture(): void {
  capturedOffset = undefined
  const header = context.open.value ? headerRef.value : null
  const group = header?.parentElement
  const scroller = header?.closest<HTMLElement>("[data-session-scroll-viewport]")
  if (!header || !group || !scroller) return
  const headerTop = header.getBoundingClientRect().top
  if (headerTop - group.getBoundingClientRect().top > 1) capturedOffset = headerTop - scroller.getBoundingClientRect().top
}

async function onClick(): Promise<void> {
  const targetOffset = capturedOffset
  capturedOffset = undefined
  const group = headerRef.value?.parentElement
  const scroller = headerRef.value?.closest<HTMLElement>("[data-session-scroll-viewport]")
  if (targetOffset === undefined || !group || !scroller) return
  instantSpringClose.add(context)
  await nextTick()
  if (context.open.value) {
    instantSpringClose.delete(context)
    return
  }
  if (!group.isConnected || !scroller.isConnected) return
  const currentOffset = group.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  scroller.scrollTop = Math.max(0, scroller.scrollTop + currentOffset - targetOffset)
}
</script>

<template>
  <div ref="header" v-bind="$attrs" :class="context.open.value && 'sticky -mx-2 -mb-1.5 flex items-start bg-ui-canvas px-2 pb-1.5'" :style="context.open.value ? { top, minHeight: height } : undefined" @click.capture="onCapture" @click="onClick">
    <slot />
  </div>
  <div v-if="context.open.value" aria-hidden="true" class="ui-sticky-fade -mx-2" :style="{ top: `calc(${top} + ${height})` }" />
</template>
