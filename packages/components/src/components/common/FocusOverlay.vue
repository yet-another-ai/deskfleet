<script setup lang="ts" generic="T">
import { onKeyStroke } from "@vueuse/core"
import { nextTick, onUnmounted, shallowRef, useTemplateRef, watch } from "vue"
import { useSpring } from "../../composables/useSpring.ts"

defineOptions({ inheritAttrs: false })
// A callback also runs during parent Vapor teardown, when component emits are
// already disabled. It must run after removal for source-location DOM queries.
const props = defineProps<{ content?: T; onAfterLeave?: () => void }>()
const emit = defineEmits<{ dismiss: [] }>()
const present = shallowRef<T>()
const opacity = useSpring(0, { positionThreshold: 0.001, velocityThreshold: 0.005 })
const overlay = useTemplateRef<HTMLElement>("overlay")
let pendingLeave = false
let disposed = false
const backgroundState: { el: HTMLElement; inert: boolean; ariaHidden: string | null }[] = []

function restoreBackground(): void {
  for (const entry of backgroundState) {
    entry.el.inert = entry.inert
    if (entry.ariaHidden === null) entry.el.removeAttribute("aria-hidden")
    else entry.el.setAttribute("aria-hidden", entry.ariaHidden)
  }
  backgroundState.length = 0
}

function hideBackground(): void {
  restoreBackground()
  const root = overlay.value
  const parent = root?.parentElement
  if (!root || !parent) return
  for (const child of parent.children) {
    if (!(child instanceof HTMLElement) || child === root) continue
    backgroundState.push({ el: child, inert: child.inert, ariaHidden: child.getAttribute("aria-hidden") })
    child.inert = true
    child.setAttribute("aria-hidden", "true")
  }
}

// Keep the complete preview descriptor while its route query is being cleared.
// Reopening changes the same spring's target without replacing its live content.
watch(() => props.content, content => {
  if (content !== undefined) {
    pendingLeave = false
    present.value = content
  }
  opacity.setTarget(content === undefined ? 0 : 1)
}, { immediate: true, flush: "sync" })
watch(() => props.content !== undefined, async open => {
  await nextTick()
  if (disposed) return
  if (open) hideBackground()
  else restoreBackground()
}, { immediate: true, flush: "post" })
watch([() => props.content, opacity.isActive], async ([content, active]) => {
  if (content !== undefined || active || present.value === undefined) return
  present.value = undefined
  pendingLeave = true
  await nextTick()
  if (disposed || !pendingLeave) return
  pendingLeave = false
  props.onAfterLeave?.()
})
onKeyStroke("Escape", event => {
  if (props.content === undefined) return
  // Nested preview chrome (comment mode, menus) handles Escape first; dismiss only if they leave it unused.
  queueMicrotask(() => {
    if (disposed || props.content === undefined || event.defaultPrevented) return
    event.preventDefault()
    emit("dismiss")
  })
})
onUnmounted(() => {
  disposed = true
  restoreBackground()
  if (present.value !== undefined || pendingLeave) props.onAfterLeave?.()
})
</script>

<template>
  <div v-if="present !== undefined" ref="overlay" v-bind="$attrs" :inert="content === undefined" :aria-hidden="content === undefined || undefined" :style="{ opacity: Math.max(0, Math.min(1, opacity.position.value)) }">
    <slot :content="present" />
  </div>
</template>
