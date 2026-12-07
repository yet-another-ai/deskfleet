<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { useElementVisibility } from "@vueuse/core"
import { computed, nextTick, onMounted, ref, watch } from "vue"
import { Bot, MonitorPlay, MousePointerClick, Users } from "@lucide/vue"
import ProductDemo from "../demos/ProductDemo.vue"
import type { ProductDemoOptions } from "../demos/product-demo-runtime.ts"
import { useRevealOnce } from "./home-motion.ts"
import { homeCopy } from "./home-locales.ts"

type ChapterKey = "agents" | "remote" | "team"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const root = ref<HTMLElement>()
const tabs = ref<HTMLButtonElement[]>([])
const shown = useRevealOnce(root, 0.12)
const t = computed(() => homeCopy[props.locale].showcase)

// Each chapter opens on the view that shows its point without a click first.
// Narrow windows cannot fit a conversation beside its changes, so agents start on a new session there.
const demos: Record<ChapterKey, { icon: typeof Bot } & Pick<ProductDemoOptions, "kind" | "initialRoute">> = {
  agents: { icon: Bot, kind: "agents", initialRoute: "/sessions/301" },
  remote: { icon: MonitorPlay, kind: "remote" },
  team: { icon: Users, kind: "team" },
}
const narrow = ref(false)
const chapters = computed(() => t.value.panels.map(panel => {
  const demo = demos[panel.key as ChapterKey]
  return { ...panel, ...demo, initialRoute: narrow.value ? undefined : demo.initialRoute }
}))

const selected = ref(0)
// Demos mount when the showcase nears the viewport (or on tab click) and stay alive
// afterward so reader changes survive switching without competing with the hero load.
const opened = ref<boolean[]>([false, false, false])
const nearby = useElementVisibility(root, { rootMargin: "300px", once: true })
onMounted(() => {
  narrow.value = matchMedia("(max-width: 760px)").matches
  if (nearby.value) opened.value[selected.value] = true
})
watch(nearby, visible => {
  if (!visible) return
  narrow.value = matchMedia("(max-width: 760px)").matches
  opened.value[selected.value] = true
}, { once: true })
const current = computed(() => chapters.value[selected.value]!)

function select(index: number, focus = false) {
  selected.value = index
  opened.value[index] = true
  const tab = tabs.value[index]
  if (!tab) return
  if (focus) tab.focus()
  // Narrow layouts scroll the tab strip; keep the chosen chapter in view.
  nextTick(() => tab.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" }))
}

function onKeydown(event: KeyboardEvent, index: number) {
  const last = chapters.value.length - 1
  const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key]
  if (next === undefined) return
  event.preventDefault()
  select((next + last + 1) % (last + 1), true)
}
</script>

<template>
  <section id="explore" ref="root" class="reveal relative isolate mx-auto w-[min(1180px,calc(100%-48px))] scroll-mt-[var(--home-sticky-top,0px)] pt-[clamp(96px,12vw,150px)] max-[760px]:w-[calc(100%-32px)]" :class="{ 'is-shown': shown }" :aria-label="t.label">
    <header class="mb-[clamp(32px,4vw,48px)] grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] items-end gap-x-12 gap-y-3 max-[960px]:grid-cols-1">
      <p class="home-kicker reveal-line col-span-full m-0" style="--line: 0">{{ t.kicker }}</p>
      <h2 class="home-display-title reveal-line" style="--line: 1">{{ t.title }}</h2>
      <p class="reveal-line m-0 mb-1.5 text-[clamp(16px,1.5vw,18px)] leading-[1.55] text-pretty text-home-ink-2" style="--line: 2">{{ t.note }}</p>
    </header>

    <!-- Chapter tabs: every value proposition is readable before any interaction. -->
    <div class="reveal-line mb-4.5 grid grid-cols-3 gap-3 max-[760px]:-mx-4 max-[760px]:mb-3.5 max-[760px]:auto-cols-[min(300px,82%)] max-[760px]:grid-flow-col max-[760px]:grid-cols-none max-[760px]:snap-x max-[760px]:snap-mandatory max-[760px]:scroll-px-4 max-[760px]:overflow-x-auto max-[760px]:px-4 max-[760px]:pt-0.5 max-[760px]:pb-1.5 max-[760px]:scrollbar-none" style="--line: 3" role="tablist" :aria-label="t.chooseDemo">
      <button
        v-for="(chapter, i) in chapters"
        :id="`showcase-tab-${chapter.key}`"
        :key="chapter.key"
        ref="tabs"
        type="button"
        role="tab"
        class="group/tab relative flex cursor-pointer flex-col gap-2.5 overflow-hidden rounded-[18px] border border-home-edge bg-transparent px-5 pt-4.5 pb-5 text-left font-inherit text-home-ink-2 transition-[background-color,border-color,box-shadow] duration-200 ease-out before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:origin-left before:scale-x-0 before:bg-ui-action before:transition-[scale] before:duration-500 before:ease-home before:content-[''] hover:bg-home-fill focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus aria-selected:border-[color-mix(in_srgb,var(--ui-color-action)_40%,var(--home-edge))] aria-selected:bg-home-panel aria-selected:shadow-[0_22px_44px_-28px_var(--home-shadow)] aria-selected:before:scale-x-100 max-[760px]:snap-start motion-reduce:transition-none motion-reduce:before:transition-none"
        :aria-selected="i === selected"
        :aria-controls="`showcase-panel-${chapter.key}`"
        :tabindex="i === selected ? 0 : -1"
        @click="select(i)"
        @keydown="onKeydown($event, i)"
      >
        <span class="flex items-center gap-2.5 text-[13px] font-[650] group-aria-selected/tab:text-home-ink">
          <span class="grid size-7 flex-none place-items-center rounded-lg bg-home-fill transition-colors duration-200 group-aria-selected/tab:bg-ui-action group-aria-selected/tab:text-ui-action-text"><component :is="chapter.icon" :size="16" :stroke-width="2" aria-hidden="true" /></span>
          <span>{{ chapter.tab }}</span>
          <span class="ml-auto [font-family:var(--vp-font-family-mono)] text-[12px] font-medium text-ui-text-faint" aria-hidden="true">{{ String(i + 1).padStart(2, "0") }}</span>
        </span>
        <span class="text-[19px] font-[720] leading-[1.25] tracking-[-0.02em] text-balance text-[color-mix(in_srgb,var(--home-ink)_78%,transparent)] transition-colors duration-200 [word-break:auto-phrase] group-hover/tab:text-home-ink group-aria-selected/tab:text-home-ink max-[900px]:text-[17px]">{{ chapter.title }}</span>
        <span class="text-[14px] leading-[1.55] text-pretty max-[900px]:text-[13px]">{{ chapter.body }}</span>
      </button>
    </div>

    <!-- The demo window: real application, framed as a desktop window. -->
    <div class="reveal-line relative" style="--line: 4">
      <div class="pointer-events-none absolute inset-[8%_6%_-6%] -z-1 rounded-full bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--ui-color-action)_26%,transparent),transparent)] blur-[60px]" aria-hidden="true" />
      <div class="flex min-h-[46px] items-center gap-4 rounded-t-2xl border border-b-0 border-home-edge bg-ui-sidebar py-2 pr-3.5 pl-4 max-[760px]:px-3.5 max-[760px]:py-2.5">
        <span class="flex flex-none gap-[7px] max-[760px]:hidden" aria-hidden="true"><i v-for="dot in 3" :key="dot" class="size-[11px] rounded-full bg-ui-border-strong" /></span>
        <p class="m-0 flex min-w-0 flex-1 items-start justify-center gap-2 text-left text-[13px] leading-[1.45] text-home-ink-2 max-[760px]:justify-start max-[760px]:text-[12px]" aria-live="polite">
          <MousePointerClick :size="15" :stroke-width="2" class="mt-0.5 flex-none text-ui-action" aria-hidden="true" />
          <span><strong class="mr-1 font-[650] text-home-ink">{{ t.tryIt }}</strong> {{ current.hint }}</span>
        </p>
        <span class="inline-flex flex-none items-center gap-1.5 rounded-full border border-home-edge px-2.5 py-[3px] text-[11px] font-[650] uppercase tracking-[0.04em] text-home-ink-2 max-[760px]:hidden"><i class="size-1.5 rounded-full bg-ui-success shadow-[0_0_0_3px_color-mix(in_srgb,var(--ui-color-success)_22%,transparent)]" aria-hidden="true" />{{ t.live }}</span>
      </div>
      <div class="relative grid h-[clamp(500px,74svh,680px)] overflow-hidden rounded-b-2xl border border-home-edge bg-home-window shadow-[0_40px_80px_-36px_var(--home-shadow),0_3px_12px_var(--home-shadow-near)] max-[760px]:h-[clamp(460px,72svh,620px)]">
        <div
          v-for="(chapter, i) in chapters"
          :id="`showcase-panel-${chapter.key}`"
          :key="chapter.key"
          role="tabpanel"
          class="col-start-1 row-start-1 min-h-0 min-w-0 motion-reduce:transition-none! [&>.product-demo]:h-full"
          :class="i === selected
            ? 'is-active visible translate-y-0 scale-100 opacity-100 [transition:opacity_320ms_ease_60ms,translate_520ms_var(--home-ease)_60ms,scale_520ms_var(--home-ease)_60ms,visibility_0s]'
            : 'invisible translate-y-2.5 scale-99 opacity-0 [transition:opacity_280ms_ease,translate_420ms_var(--home-ease),scale_420ms_var(--home-ease),visibility_0s_linear_420ms]'"
          :aria-labelledby="`showcase-tab-${chapter.key}`"
          :inert="i !== selected"
          :data-demo-panel="chapter.key"
        >
          <ProductDemo v-if="opened[i]" :kind="chapter.kind" :initial-route="chapter.initialRoute" :locale="locale" :standalone-session="narrow && chapter.key === 'team'" />
        </div>
      </div>
    </div>
  </section>
</template>
