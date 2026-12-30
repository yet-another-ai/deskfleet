<script setup lang="ts">
import { injectCollapsibleRootContext } from "reka-ui"
import { computed, nextTick, useTemplateRef } from "vue"
import { instantSpringClose } from "../common/SpringCollapse.vue"

defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<{ top?: string; height?: string; open?: boolean }>(), {
  top: "var(--session-sticky-top, 0px)", height: "var(--session-row-h, 2rem)", open: undefined,
})
const context = props.open === undefined ? injectCollapsibleRootContext() : undefined
const expanded = computed(() => props.open ?? context?.open.value)
const headerRef = useTemplateRef<HTMLElement>("header")
let capturedOffset: number | undefined

function onCapture(): void {
  capturedOffset = undefined
  const header = expanded.value ? headerRef.value : null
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
  if (context) instantSpringClose.add(context)
  await nextTick()
  if (expanded.value) {
    if (context) instantSpringClose.delete(context)
    return
  }
  if (!group.isConnected || !scroller.isConnected) return
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  if (!group.isConnected || !scroller.isConnected) return
  const currentOffset = group.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  scroller.scrollTop = Math.max(0, scroller.scrollTop + currentOffset - targetOffset)
}
</script>

<template>
  <div ref="header" v-bind="$attrs" :class="expanded && 'sticky -mx-2 -mb-1.5 flex items-start bg-ui-canvas px-2 pb-1.5'" :style="expanded ? { top, minHeight: height } : undefined" @click.capture="onCapture" @click="onClick">
    <slot />
  </div>
  <div v-if="expanded" aria-hidden="true" class="ui-sticky-fade -mx-2" :style="{ top: `calc(${top} + ${height})` }" />
</template>
