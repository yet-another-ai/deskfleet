<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue"
import type { ProductDemoOptions } from "./product-demo-runtime.ts"

const props = withDefaults(defineProps<ProductDemoOptions>(), { locale: "en-US", sidebar: undefined })
const emit = defineEmits<{ ready: [] }>()
const target = ref<HTMLElement>()
let dispose: (() => void) | undefined
let generation = 0
async function mount() {
  const current = ++generation
  dispose?.()
  dispose = undefined
  try {
    const { mountProductDemo } = await import("./product-demo-bootstrap.ts")
    if (!target.value || current !== generation) return
    // Each pending app owns its node, so stale cleanup cannot unmount a newer app.
    const container = document.createElement("div")
    container.style.height = "100%"
    target.value.replaceChildren(container)
    const cleanup = await mountProductDemo(container, { ...props })
    if (current !== generation) cleanup()
    else dispose = cleanup
  } finally {
    if (current === generation) emit("ready")
  }
}
onMounted(mount)
watch(() => [props.locale, props.kind, props.initialRoute, props.sidebar, props.standaloneSession], mount)
onBeforeUnmount(() => { generation++; dispose?.() })
</script>

<!-- Small embeds scroll a normal application window instead of compressing its controls. -->
<template><div ref="target" class="vp-raw product-demo h-full min-h-0 w-full min-w-0 overflow-auto bg-ui-canvas [&>div]:min-h-[480px]" /></template>
