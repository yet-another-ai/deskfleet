<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { applyStorybookAction, mountNshViewer, type BridgeSnapshot, type ToolbarAction } from "./nsh-viewer.ts"

const props = withDefaults(
  defineProps<{ snapshot: BridgeSnapshot; width?: number; height?: number }>(),
  { width: 960, height: 580 },
)

const hostRef = ref<HTMLElement | null>(null)
const error = ref<string | null>(null)
const loading = ref(true)
const regionText = ref("capturing=false · rects=0")
const actions = ref<string[]>([])

let mounted: Awaited<ReturnType<typeof mountNshViewer>> | null = null
let mountSeq = 0
let live = structuredClone(props.snapshot)

const resolveDark = (s: BridgeSnapshot) =>
  s.toolbar.ui.theme === "dark" ? true : s.toolbar.ui.theme === "light" ? false : s.toolbar.dark
const isDark = computed(() => resolveDark(props.snapshot))

async function remount() {
  if (!hostRef.value) return
  const seq = ++mountSeq
  mounted?.dispose()
  mounted = null
  loading.value = true
  error.value = null
  live = structuredClone(props.snapshot)
  try {
    const instance = await mountNshViewer({
      container: hostRef.value,
      snapshot: live,
      dark: resolveDark(live),
      onAction(action: ToolbarAction) {
        const label = "value" in action ? `${action.type}(${JSON.stringify(action.value)})` : action.type
        actions.value = [label, ...actions.value.slice(0, 5)]
        live = applyStorybookAction(live, action)
        instance.pushPatch({ toolbar: live.toolbar, stats: live.stats, zoom: live.zoom })
      },
      onUiRegion: (capturing, count) => { regionText.value = `capturing=${capturing} · rects=${count}` },
      onError: (msg) => { error.value = msg },
    })
    if (seq !== mountSeq) { instance.dispose(); return }
    mounted = instance
  } catch (err) {
    if (seq === mountSeq) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (seq === mountSeq) loading.value = false
  }
}

watch(() => props.snapshot.toolbar.mobile, () => { void remount() })
watch(() => props.snapshot, (next) => {
  live = structuredClone(next)
  if (!mounted) return
  mounted.setDark(resolveDark(live))
  mounted.pushPatch({ toolbar: live.toolbar, stats: live.stats, zoom: live.zoom })
}, { deep: true })

onMounted(() => { void remount() })
onBeforeUnmount(() => { mountSeq++; mounted?.dispose(); mounted = null })
</script>

<template>
  <div class="flex flex-col gap-3" :style="{ width: `${width}px`, maxWidth: '100%' }">
    <div
      class="relative overflow-hidden rounded-xl border border-ui-border shadow-md"
      :class="isDark ? 'bg-[#12151d] text-[#e7e9ef]' : 'bg-[#dde3ef] text-[#1b1f2b]'"
      :style="{ height: `${height}px` }"
    >
      <div class="pointer-events-none absolute inset-0 flex flex-col justify-between p-6">
        <div
          class="max-w-md rounded-lg border p-4 font-mono text-xs leading-relaxed"
          :class="isDark ? 'border-white/10 bg-black/35 text-white/80' : 'border-black/10 bg-white/65 text-black/80'"
        >
          <div class="font-semibold">{{ snapshot.toolbar.ui.title }}</div>
          <div class="mt-1 opacity-65">$ deskfleet-viewer --nsh-web-runtime<br>Remote desktop video frame</div>
        </div>
        <div class="flex justify-between font-mono text-[11px] opacity-55">
          <span>idiom: {{ snapshot.toolbar.mobile ? "phone" : "desktop" }}</span>
          <span>{{ regionText }}</span>
        </div>
      </div>
      <div ref="hostRef" class="absolute inset-0" />
      <div v-if="loading" class="pointer-events-none absolute inset-0 flex items-center justify-center text-xs opacity-70">
        Loading NSH WebAssembly runtime…
      </div>
      <div v-if="error" class="absolute inset-x-4 bottom-4 rounded-lg border border-red-500/40 bg-red-950/90 p-3 font-mono text-xs text-red-100">
        {{ error }}
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2 rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-xs text-ui-text-muted">
      <span class="font-medium text-ui-text">Recent NSH actions:</span>
      <span v-if="!actions.length" class="opacity-65">Click controls above to dispatch ToolbarAction events</span>
      <code v-for="(item, i) in actions" :key="i" class="rounded border border-ui-border bg-ui-bg px-1.5 py-0.5 font-mono text-[11px] text-ui-text">{{ item }}</code>
    </div>
  </div>
</template>
