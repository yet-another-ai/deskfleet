<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { useDocumentVisibility, useElementVisibility, useIntervalFn, usePreferredReducedMotion, useResizeObserver } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, watch } from "vue"
import { useData } from "vitepress"
import { networkCopy } from "./network-locales.ts"
import type { createRelayGlobe } from "./relay-globe.ts"

const props = defineProps<{ locale: AppLocale }>()
const root = ref<HTMLElement>()
const canvas = ref<HTMLElement>()
const { isDark } = useData()
const nearby = useElementVisibility(root, { rootMargin: "240px", once: true })
const visible = useElementVisibility(root)
const documentVisibility = useDocumentVisibility()
const preferredMotion = usePreferredReducedMotion()
const moving = computed(() => visible.value && documentVisibility.value === "visible" && preferredMotion.value !== "reduce")
const t = computed(() => networkCopy[props.locale])
const status = ref<"loading" | "ready" | "unavailable">("loading")
let globe: ReturnType<typeof createRelayGlobe> | undefined
let disposed = false

// Refresh sunlight while the globe is visible, and immediately on return.
const lightingActive = computed(() => status.value === "ready" && visible.value && documentVisibility.value === "visible")
const { pause, resume } = useIntervalFn(() => globe?.updateLighting(), 60_000, {
  immediate: false, immediateCallback: true,
})
watch(lightingActive, active => active ? resume() : pause())

watch(nearby, async () => {
  try {
    // ECharts GL touches browser globals; keep it out of SSR and the initial page load.
    const { createRelayGlobe } = await import("./relay-globe.ts")
    if (disposed || !canvas.value) return
    globe = createRelayGlobe(canvas.value, t.value, moving.value)
    status.value = "ready"
  } catch {
    if (!disposed) status.value = "unavailable"
  }
}, { once: true })

watch(moving, enabled => globe?.setMotion(enabled))
watch(t, labels => globe?.setLabels(labels))
watch(isDark, () => globe?.setTheme(), { flush: "post" })
useResizeObserver(root, () => globe?.resize())
onBeforeUnmount(() => {
  disposed = true
  globe?.dispose()
})
</script>

<template>
  <div ref="root" class="relative h-full w-full overflow-hidden" role="img" :aria-label="t.globeLabel" :aria-busy="status === 'loading'">
    <div ref="canvas" class="h-full w-full cursor-grab active:cursor-grabbing" aria-hidden="true" />
    <div v-if="status !== 'ready'" class="absolute inset-0 grid content-center justify-items-center gap-5 p-8">
      <div class="aspect-square w-[min(68%,340px)] rounded-full border border-home-edge bg-[radial-gradient(circle_at_35%_30%,var(--home-panel),var(--home-window))]" aria-hidden="true" />
      <p role="status" class="m-0 max-w-[300px] text-center text-[12px] text-home-ink-2">{{ status === 'loading' ? t.loading : t.unavailable }}</p>
    </div>
  </div>
</template>
