<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import { Monitor } from "@lucide/vue"
import { useAnimationClock, usePrefersReducedMotion, useRevealOnce } from "./home-motion.ts"
import { remoteDesktopCopy } from "./remote-desktop-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const t = computed(() => remoteDesktopCopy[props.locale])
const root = ref<HTMLElement>()
const screen = ref<HTMLElement>()
const shown = useRevealOnce(root, 0.12)
const reduced = usePrefersReducedMotion()
const time = useAnimationClock(screen, reduced, 1.2)

// The remote cursor follows the reader's pointer; otherwise it wanders on its own.
const pointer = ref<{ x: number; y: number }>()
let fine: MediaQueryList | undefined
onMounted(() => { fine = matchMedia("(hover: hover) and (pointer: fine)") })
onBeforeUnmount(() => { fine = undefined })
function track(event: PointerEvent) {
  if (!fine?.matches || event.pointerType === "touch" || !screen.value) return
  const rect = screen.value.getBoundingClientRect()
  pointer.value = { x: (event.clientX - rect.left) / rect.width * 100, y: (event.clientY - rect.top) / rect.height * 100 }
}
const cursor = computed(() => pointer.value ?? {
  x: 58 + Math.sin(time.value * 0.62) * 22,
  y: 52 + Math.sin(time.value * 0.94 + 0.8) * 18,
})
</script>

<template>
  <section
    id="remote-desktop"
    ref="root"
    class="home-section reveal scroll-mt-[var(--home-sticky-top,0px)] pt-[clamp(96px,12vw,150px)] max-[640px]:w-[calc(100%-32px)]"
    :class="{ 'is-shown': shown }"
    aria-labelledby="remote-title"
  >
    <header class="mx-auto mb-[clamp(32px,4vw,48px)] max-w-[820px] text-center">
      <p class="home-kicker reveal-line" style="--line: 0">{{ t.kicker }}</p>
      <h2 id="remote-title" class="home-display-title reveal-line" style="--line: 1">{{ t.title }}</h2>
      <p class="reveal-line mx-auto mt-[18px] max-w-[680px] text-[clamp(16px,1.5vw,18px)] leading-[1.6] text-balance text-home-ink-2" style="--line: 2">{{ t.lead }}</p>
    </header>

    <div class="reveal-line relative mx-auto max-w-[1040px]" style="--line: 3">
      <div
        class="pointer-events-none absolute inset-x-[4%] top-[6%] -bottom-[8%] -z-1 rounded-full bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--ui-color-action)_30%,transparent),transparent)] blur-[70px]"
        aria-hidden="true"
      />
      <div
        class="flex min-h-[42px] items-center gap-3.5 rounded-t-2xl border border-b-0 border-home-edge bg-ui-sidebar px-3.5 py-2 text-[13px] text-home-ink-2"
        aria-hidden="true"
      >
        <span class="flex gap-[7px] max-[640px]:hidden [&_i]:size-[11px] [&_i]:rounded-full [&_i]:bg-ui-border-strong"><i /><i /><i /></span>
        <span class="inline-flex min-w-0 flex-1 items-center justify-center gap-[7px] overflow-hidden font-semibold whitespace-nowrap text-home-ink max-[640px]:justify-start max-[640px]:text-[12px]">
          <Monitor :size="14" :stroke-width="2" />{{ t.viewer }} · {{ t.machine }}
        </span>
        <span class="inline-flex items-center gap-1.5 rounded-full border border-home-edge px-2.5 py-[3px] text-[11px] font-[650] tracking-[0.04em] uppercase max-[640px]:hidden">
          <i class="remote-live-dot size-1.5 rounded-full bg-ui-danger motion-reduce:animate-none" :class="reduced && 'animate-none!'" />{{ t.live }}
        </span>
      </div>
      <div
        ref="screen"
        class="relative @container aspect-16/9 cursor-none overflow-hidden rounded-b-2xl border border-home-edge bg-[#141826] bg-[radial-gradient(60%_80%_at_80%_10%,color-mix(in_srgb,var(--ui-color-accent-alt)_50%,transparent),transparent_60%),radial-gradient(70%_90%_at_10%_100%,color-mix(in_srgb,var(--ui-color-accent)_55%,transparent),transparent_60%)] shadow-[0_40px_80px_-36px_var(--home-shadow),0_3px_12px_var(--home-shadow-near)] max-[640px]:aspect-4/3"
        role="img"
        :aria-label="t.viewerLabel"
        @pointermove="track"
        @pointerleave="pointer = undefined"
      >
        <div
          class="absolute inset-x-0 bottom-0 flex h-[5.5cqw] max-h-[34px] items-center justify-center gap-[1.2cqw] bg-[rgb(12_14_22/55%)] backdrop-blur-[12px] [&_i]:aspect-square [&_i]:w-[2.4cqw] [&_i]:max-w-[18px] [&_i]:rounded-[22%] [&_i]:bg-white/22 [&_i:first-child]:bg-[#8e9bff]"
          aria-hidden="true"
        ><i /><i /><i /><i /></div>
        <div
          class="absolute top-[9%] left-[5%] h-[72%] w-[54%] overflow-hidden rounded-[1cqw] border border-white/10 bg-[rgb(16_18_28/92%)] shadow-[0_2cqw_4cqw_-1.5cqw_rgb(0_0_0/60%)] max-[640px]:h-[62%] max-[640px]:w-[64%]"
          aria-hidden="true"
        >
          <div class="flex h-[3.4cqw] max-h-[26px] items-center gap-[0.7cqw] border-b border-white/8 px-[1.2cqw] [font-family:var(--vp-font-family-mono)] text-[clamp(8px,1.1cqw,12px)] text-white/55 [&_i]:aspect-square [&_i]:w-[0.9cqw] [&_i]:max-w-2 [&_i]:rounded-full [&_i]:bg-white/20 [&_span]:ml-[1cqw]"><i /><i /><i /><span>main.rs</span></div>
          <div class="absolute inset-x-0 top-[3.4cqw] bottom-0 overflow-hidden [mask-image:linear-gradient(transparent,black_12%,black_88%,transparent)]">
            <div class="remote-editor-code grid gap-[1.15cqw] px-[2cqw] py-[1.4cqw] motion-reduce:animate-none" :class="reduced && 'animate-none!'">
              <template v-for="copy in 2" :key="copy">
                <span
                  v-for="n in 24"
                  :key="`${copy}-${n}`"
                  class="block ml-[calc(var(--indent)*2.4cqw)] h-[0.75cqw] w-[var(--w)] rounded-[0.4cqw] bg-[hsl(calc(230+var(--hue)*28)_70%_72%/0.75)]"
                  :style="{ '--indent': (n * 7) % 4, '--w': 28 + ((n * 37) % 58) + '%', '--hue': n % 5 }"
                />
              </template>
            </div>
          </div>
        </div>
        <div
          class="absolute top-[34%] right-[5%] h-[46%] w-[36%] overflow-hidden rounded-[1cqw] border border-white/10 bg-[rgb(16_18_28/92%)] shadow-[0_2cqw_4cqw_-1.5cqw_rgb(0_0_0/60%)] max-[640px]:top-[30%] max-[640px]:h-[40%] max-[640px]:w-[44%]"
          aria-hidden="true"
        >
          <div class="flex h-[3.4cqw] max-h-[26px] items-center gap-[0.7cqw] border-b border-white/8 px-[1.2cqw] [font-family:var(--vp-font-family-mono)] text-[clamp(8px,1.1cqw,12px)] text-white/55 [&_i]:aspect-square [&_i]:w-[0.9cqw] [&_i]:max-w-2 [&_i]:rounded-full [&_i]:bg-white/20 [&_span]:ml-[1cqw]"><i /><i /><i /><span>cargo test</span></div>
          <div class="grid gap-[1cqw] px-[1.6cqw] py-[1.4cqw]">
            <span
              v-for="n in 9"
              :key="n"
              class="remote-term-line block h-[0.7cqw] w-[var(--w)] rounded-[0.35cqw] bg-white/30 opacity-0 [&:nth-child(3n)]:bg-[#4cc38a] motion-reduce:animate-none motion-reduce:opacity-100"
              :class="reduced && 'animate-none! opacity-100!'"
              :style="{ '--n': n, '--w': 30 + ((n * 23) % 55) + '%' }"
            />
          </div>
        </div>

        <dl class="absolute top-[4cqw] right-[3cqw] m-0 grid min-w-[180px] gap-1.5 rounded-xl border border-white/14 bg-[rgb(10_12_20/62%)] px-3.5 py-3 text-[12px] text-white backdrop-blur-[14px] backdrop-saturate-130 max-[640px]:inset-x-2.5 max-[640px]:top-auto max-[640px]:bottom-[calc(5.5cqw+8px)] max-[640px]:min-w-0 max-[640px]:grid-flow-col max-[640px]:justify-between max-[640px]:rounded-full max-[640px]:px-3 max-[640px]:py-[7px] max-[640px]:text-[11px] [&_dd]:m-0 [&_dd]:inline-flex [&_dd]:items-center [&_dd]:gap-1.5 [&_dd]:[font-family:var(--vp-font-family-mono)] [&_dd]:font-semibold [&_dd_i]:size-1.5 [&_dd_i]:rounded-full [&_dd_i]:bg-[#4cc38a] [&_dd_i]:shadow-[0_0_0_3px_rgb(76_195_138/25%)] [&_div]:flex [&_div]:justify-between [&_div]:gap-[18px] [&_dt]:text-white/60 max-[640px]:[&_dt]:hidden">
          <div><dt>{{ t.hud.codec }}</dt><dd>AV1</dd></div>
          <div><dt>{{ t.hud.encoder }}</dt><dd>NVENC</dd></div>
          <div><dt>{{ t.hud.rate }}</dt><dd>60 fps</dd></div>
          <div><dt>{{ t.hud.path }}</dt><dd><i aria-hidden="true" />{{ t.hud.pathValue }}</dd></div>
        </dl>

        <span
          class="pointer-events-none absolute z-3 -mt-0.5 -ml-0.5 drop-shadow-[0_2px_3px_rgb(0_0_0/50%)] [&_path]:fill-white [&_path]:stroke-[#111] [&_path]:stroke-[1.1] [&_path]:[stroke-linejoin:round]"
          aria-hidden="true"
          :style="{ left: `${cursor.x}%`, top: `${cursor.y}%` }"
        >
          <svg viewBox="0 0 16 16" width="20" height="20"><path d="M2 1.5v12.2l3.3-3.1 2.2 4.6 2-1-2.1-4.5h4.5z" /></svg>
        </span>
      </div>
    </div>

    <ul class="mx-auto mt-[clamp(36px,4.5vw,56px)] mb-0 grid max-w-[1040px] list-none grid-cols-4 gap-7 p-0 max-[960px]:grid-cols-2 max-[640px]:grid-cols-1">
      <li v-for="(stat, i) in t.stats" :key="stat.value" class="reveal-line relative border-t border-home-edge pt-4" :style="{ '--line': 4 + i }">
        <strong class="block text-[clamp(26px,2.8vw,34px)] font-[780] leading-[1.1] tracking-[-0.035em] text-home-ink">{{ stat.value }}</strong>
        <p class="mt-2 mb-0 text-[14px] leading-[1.55] text-pretty text-home-ink-2">{{ stat.body }}</p>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.remote-live-dot { animation: remote-pulse 1.6s ease-in-out infinite; }
.remote-editor-code { animation: remote-scroll 14s linear infinite; animation-play-state: var(--play, running); }
.remote-term-line { animation: remote-type 6s steps(1) infinite; animation-delay: calc(var(--n) * 0.45s); }
@keyframes remote-scroll { to { transform: translateY(-50%); } }
@keyframes remote-type { 0% { opacity: 0; } 8%, 100% { opacity: 1; } }
@keyframes remote-pulse { 50% { opacity: 0.35; } }
</style>
