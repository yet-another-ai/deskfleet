<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import ProductDemo from "../demos/ProductDemo.vue"

withDefaults(defineProps<{
  kind: "agents" | "team" | "session"
  initialRoute: string
  locale?: AppLocale
}>(), { locale: "en-US" })
const emit = defineEmits<{ ready: [] }>()

// The application renders at its normal desktop size. Only the presentation
// layer scales it into a hero slot; the product components stay unchanged.
const width = 1280
const height = 800
const target = ref<HTMLElement>()
const scale = ref(0.3)
const frameStyle = computed(() => ({ width: `${width * scale.value}px`, height: `${height * scale.value}px` }))
const contentStyle = computed(() => ({ width: `${width}px`, height: `${height}px`, transform: `scale(${scale.value})` }))
let observer: ResizeObserver | undefined

onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry) scale.value = Math.min(entry.contentRect.width / width, entry.contentRect.height / height)
  })
  if (target.value) observer.observe(target.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="target" class="flex h-full w-full items-center justify-center">
    <div class="app-window__frame relative flex-none overflow-hidden rounded-lg border border-ui-border bg-ui-canvas shadow-[0_24px_42px_-16px_var(--home-shadow),0_3px_10px_-2px_var(--home-shadow-near)]" :style="frameStyle">
      <div class="app-window__content origin-top-left" :style="contentStyle">
        <ProductDemo :kind="kind" :initial-route="initialRoute" :locale="locale" @ready="emit('ready')" />
      </div>
    </div>
  </div>
</template>
