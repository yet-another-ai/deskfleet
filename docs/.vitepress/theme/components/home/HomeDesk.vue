<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { trackMarketingEvent } from "@deskfleet/components/services/analytics.ts"
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import { deskWindows } from "./desk-scenario.ts"
import { usePrefersReducedMotion, useScrollProgress } from "./home-motion"
import { useHeroMotion } from "./hero-motion.ts"
import AppWindow from "./AppWindow.vue"
import { homeCopy } from "./home-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const t = computed(() => homeCopy[props.locale].desk)
const hero = ref<HTMLElement>()
const reduced = usePrefersReducedMotion()
const leave = useScrollProgress(hero, "leave")
const { x, y, active } = useHeroMotion(hero, reduced)
const assembled = ref(false)
const readyWindows = new Set<string>()
let arrivalScheduled = false
let arrivalFrame = 0
let arrivalTimer = 0

const windows = [
  { key: "fleet", kind: "agents", route: "/", rect: deskWindows.fleet },
  { key: "providers", kind: "agents", route: "/settings/agents", rect: deskWindows.providers },
  { key: "activity", kind: "team", route: "/sessions/303", rect: deskWindows.activity },
  { key: "session", kind: "session", route: "/sessions/301", rect: deskWindows.session },
] as const

const leaveProgress = computed(() => (reduced.value ? 0 : leave.value))

// Bind non-inherited transform / translate styles directly on the moving layers
// instead of mutating inherited custom properties on `.desk__stage`, which would
// invalidate styles across all 4 embedded `<AppWindow>` subtrees every frame.
const stageStyle = computed(() => {
  const p = leaveProgress.value
  return {
    opacity: 1 - p * 0.85,
    filter: p > 0.01 ? `blur(${(p * 6).toFixed(3)}px)` : "none",
  }
})

const cameraStyle = computed(() => {
  const p = leaveProgress.value
  return {
    transform: `rotateX(${(y.value * -3 + p * 12).toFixed(4)}deg) rotateY(${(x.value * 4).toFixed(4)}deg)`,
  }
})

const floorStyle = computed(() => ({
  transform: `perspective(600px) rotateX(68deg) translateY(${(y.value * 12).toFixed(3)}px)`,
}))

const slotStyles = computed(() => {
  const p = leaveProgress.value
  return windows.map(({ rect }, index) => {
    const exitX = (rect.x + rect.w / 2 - 50) * 14
    const exitY = (rect.y + rect.h / 2 - 50) * 7 - 100
    const exitRoll = rect.roll * 1.8
    return {
      left: `${rect.x}%`, top: `${rect.y}%`, width: `${rect.w}%`, height: `${rect.h}%`,
      "--i": index,
      "--depth": `${rect.depth}px`,
      "--pitch": `${rect.pitch}deg`,
      "--yaw": `${rect.yaw}deg`,
      "--roll": `${rect.roll}deg`,
      "--gather-x": `${50 - (rect.x + rect.w / 2)}cqw`,
      "--gather-y": `${(48 - (rect.y + rect.h / 2)) * 0.48}cqw`,
      transform: `translate3d(${(p * exitX).toFixed(2)}px, ${(p * exitY).toFixed(2)}px, ${(p * 260).toFixed(2)}px) rotateZ(${(p * exitRoll).toFixed(3)}deg)`,
    }
  })
})

const poseStyles = computed(() =>
  windows.map(({ rect }) => ({
    translate: `${(x.value * rect.parallax).toFixed(3)}px ${(y.value * rect.parallax * 0.65).toFixed(3)}px`,
  }))
)

function startArrival() {
  if (arrivalScheduled) return
  arrivalScheduled = true
  clearTimeout(arrivalTimer)
  // Wait two frames so the freshly mounted demo windows finish initial layout
  // and paint before the arrival animation begins.
  arrivalFrame = requestAnimationFrame(() => {
    arrivalFrame = requestAnimationFrame(() => { assembled.value = true })
  })
}

function onWindowReady(key: string) {
  readyWindows.add(key)
  if (readyWindows.size >= windows.length) startArrival()
}

onMounted(() => {
  if (reduced.value) {
    assembled.value = true
    return
  }
  arrivalTimer = window.setTimeout(startArrival, 1500)
})
onBeforeUnmount(() => {
  clearTimeout(arrivalTimer)
  cancelAnimationFrame(arrivalFrame)
})
</script>

<template>
  <!-- VitePress already reserves the nav's height. Copy sizes itself; the scene
       receives the remaining first-screen space, including after text wraps. -->
  <section
    ref="hero"
    class="relative grid h-[min(1040px,calc(100svh-var(--vp-nav-height)-var(--vp-layout-top-height,0px)))] min-h-min grid-rows-[minmax(180px,1fr)_auto] overflow-clip pb-6 max-[959px]:max-h-[760px] max-[760px]:max-h-[740px] max-[440px]:max-h-[660px] [@media(max-height:500px)]:h-auto [@media(max-height:500px)]:max-h-none"
    :class="{ 'is-assembled': assembled, 'is-reduced': reduced }"
  >
    <div class="relative min-h-0 [container-type:size] [@media(max-height:500px)]:h-[clamp(180px,38vw,300px)]">
      <div
        class="absolute bottom-[-40px] left-1/2 @container aspect-[1440/690] w-[min(1600px,130vw,calc((100cqh+40px)*1440/690))] [perspective:1100px] [perspective-origin:50%_42%] [transform:translateX(-50%)] max-[760px]:bottom-[-24px] max-[760px]:w-[min(780px,calc((100cqh+24px)*1440/690))] max-[760px]:[perspective:1000px] max-[440px]:max-w-[680px]"
        role="img"
        :aria-label="t.deskLabel"
        :style="stageStyle"
      >
        <div
          class="pointer-events-none absolute inset-x-[-10%] top-0 bottom-[8%] bg-[radial-gradient(ellipse_at_53%_42%,color-mix(in_srgb,var(--ui-color-text)_10%,transparent),transparent_62%)] transition-opacity delay-300 duration-1600 ease-out motion-reduce:transition-none"
          :class="[assembled ? 'opacity-100' : 'opacity-0', reduced && 'transition-none!']"
          aria-hidden="true"
        />
        <div
          class="pointer-events-none absolute inset-x-[-15%] top-[36%] bottom-[-20%] bg-[linear-gradient(var(--ui-color-border)_1px,transparent_1px),linear-gradient(90deg,var(--ui-color-border)_1px,transparent_1px)] bg-[size:64px_64px] opacity-40 [mask-image:radial-gradient(ellipse,black,transparent_65%)] max-[760px]:bg-[size:48px_48px]"
          :class="active && 'will-change-transform'"
          aria-hidden="true"
          :style="floorStyle"
        />
        <div
          class="absolute inset-0 transform-3d [transform:rotateX(0deg)_rotateY(0deg)]"
          :class="active && 'will-change-transform'"
          :style="cameraStyle"
        >
          <div
            v-for="(win, i) in windows"
            :key="win.key"
            class="absolute transform-3d [transform:translate3d(0,0,0)_rotateZ(0deg)]"
            :class="win.key === 'session' && 'desk__slot--session'"
            :style="slotStyles[i]"
          >
            <div class="desk__arrival size-full transform-3d opacity-0">
              <div
                class="size-full transform-3d [transform:translateZ(var(--depth))_rotateX(var(--pitch))_rotateY(var(--yaw))_rotateZ(var(--roll))] [translate:0px_0px]"
                :class="active && '[will-change:translate,transform]'"
                :style="poseStyles[i]"
              >
                <div
                  class="desk__float size-full transform-3d"
                  :class="active && 'is-running'"
                  inert
                  aria-hidden="true"
                >
                  <AppWindow :kind="win.kind" :initial-route="win.route" :locale="locale" @ready="onWindowReady(win.key)" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="relative z-2 mx-auto w-full max-w-[1060px] px-6 text-center max-[760px]:px-4">
      <p
        class="mt-0 mb-3.5 text-[12px] font-[650] tracking-[0.12em] text-ui-text-muted uppercase delay-[320ms] max-[760px]:text-[10px] max-[760px]:tracking-[0.08em]"
        :class="[
          assembled
            ? 'translate-y-0 opacity-100 blur-none transition-[opacity,translate,filter] duration-[800ms,1000ms,800ms] ease-[ease,var(--home-ease),ease] motion-reduce:transition-none'
            : 'translate-y-6 opacity-0 blur-[8px]',
          reduced && 'transition-none!',
        ]"
      >{{ t.heroEyebrow }}</p>
      <h1
        class="mt-0 mb-[18px] text-[clamp(48px,min(6.1vw,8.5svh),76px)] font-extrabold leading-[0.98] tracking-[-0.05em] text-ui-text max-[760px]:tracking-[-0.045em]"
        :class="locale === 'ja-JP' ? 'max-[760px]:text-[clamp(28px,8vw,60px)] max-[760px]:leading-[1.15]' : 'max-[760px]:text-[clamp(38px,10.8vw,60px)]'"
      >
        <span
          v-for="(line, i) in t.heroLines"
          :key="line"
          class="block [transition-delay:calc(0.44s+var(--line)*0.12s)]"
          :class="[
            assembled
              ? 'translate-y-0 opacity-100 blur-none transition-[opacity,translate,filter] duration-[800ms,1000ms,800ms] ease-[ease,var(--home-ease),ease] motion-reduce:transition-none'
              : 'translate-y-6 opacity-0 blur-[8px]',
            reduced && 'transition-none!',
          ]"
          :style="{ '--line': i }"
        >{{ line }}</span>
      </h1>
      <p
        class="mx-auto max-w-[620px] text-[clamp(17px,1.7vw,20px)] leading-[1.55] text-ui-text-muted delay-[700ms] max-[760px]:max-w-[480px] max-[760px]:text-[17px]"
        :class="[
          assembled
            ? 'translate-y-0 opacity-100 blur-none transition-[opacity,translate,filter] duration-[800ms,1000ms,800ms] ease-[ease,var(--home-ease),ease] motion-reduce:transition-none'
            : 'translate-y-6 opacity-0 blur-[8px]',
          reduced && 'transition-none!',
        ]"
      >{{ t.heroLead }}</p>
      <div
        class="mt-[26px] flex flex-wrap justify-center gap-2.5 delay-[800ms] max-[440px]:mt-[22px]"
        :class="[
          assembled
            ? 'translate-y-0 opacity-100 blur-none transition-[opacity,translate,filter] duration-[800ms,1000ms,800ms] ease-[ease,var(--home-ease),ease] motion-reduce:transition-none'
            : 'translate-y-6 opacity-0 blur-[8px]',
          reduced && 'transition-none!',
        ]"
      >
        <a class="home-button home-button--solid" href="#get-deskfleet" @click="trackMarketingEvent('marketing_hero_cta_clicked', { target: 'get_deskfleet' })">{{ t.heroPrimary }}</a>
        <a class="home-button" href="#explore" @click="trackMarketingEvent('marketing_hero_cta_clicked', { target: 'explore' })">{{ t.heroSecondary }}</a>
      </div>
      <div
        class="mt-2.5 flex flex-wrap justify-center gap-2.5 delay-[880ms]"
        :class="[
          assembled
            ? 'translate-y-0 opacity-100 blur-none transition-[opacity,translate,filter] duration-[800ms,1000ms,800ms] ease-[ease,var(--home-ease),ease] motion-reduce:transition-none'
            : 'translate-y-6 opacity-0 blur-[8px]',
          reduced && 'transition-none!',
        ]"
      >
        <a class="home-button" href="https://discord.gg/YmxPdN4HvD" target="_blank" rel="noreferrer" @click="trackMarketingEvent('marketing_social_clicked', { network: 'discord' })">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true" focusable="false">
            <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
          </svg>
          <span>{{ t.heroDiscord }}</span>
        </a>
        <a class="home-button" href="https://x.com/askdeskfleet" target="_blank" rel="noreferrer" @click="trackMarketingEvent('marketing_social_clicked', { network: 'x' })">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false">
            <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
          </svg>
          <span>{{ t.heroX }}</span>
        </a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.is-assembled .desk__arrival { animation: desk-arrive 1.9s cubic-bezier(0.2, 0.8, 0.2, 1) calc(var(--i) * 110ms) both; }
/* Keep blur on the flat 2D window frame so `.desk__arrival` stays pure transform/opacity on preserve-3d. */
.is-assembled .desk__arrival :deep(.app-window__frame) { animation: desk-arrive-blur 1.9s cubic-bezier(0.2, 0.8, 0.2, 1) calc(var(--i) * 110ms) both; }
.desk__float { animation: desk-float 8s ease-in-out calc(var(--i) * -1.9s) infinite alternate; animation-play-state: paused; }
.desk__float.is-running { animation-play-state: running; }
.desk__slot--session .desk__float { animation-duration: 10s; }
/* Hero windows are decorative 0.3x previews; suppress inner demo animations
   (especially paint-triggering background-position shimmers and box-shadow
   pulses) so arrival and mouse parallax stay paint-free on the compositor. */
.desk__float :deep(.app-window__content *),
.desk__float :deep(.app-window__content *::before),
.desk__float :deep(.app-window__content *::after) { animation: none !important; }
.is-reduced .desk__arrival { animation: none; opacity: 1; transform: none; }
.is-reduced .desk__arrival :deep(.app-window__frame) { animation: none; filter: none; }
.is-reduced .desk__float { animation: none; }

@keyframes desk-arrive {
  0% { opacity: 0; transform: translate3d(var(--gather-x), calc(var(--gather-y) + 28cqw), -1100px) rotateX(70deg) rotateY(-35deg) rotateZ(-38deg) scale(0.35); }
  35% { opacity: 1; }
  60% { opacity: 1; transform: translate3d(calc(var(--gather-x) * 0.15), calc(var(--gather-y) * 0.15), -80px) rotateX(24deg) rotateZ(-12deg) scale(0.92); }
  82% { transform: translate3d(0, -12px, 35px) rotateX(-2deg) rotateZ(1deg) scale(1.02); }
  100% { opacity: 1; transform: none; }
}
@keyframes desk-arrive-blur {
  0% { filter: blur(18px); }
  35% { filter: blur(2px); }
  60%, 100% { filter: none; }
}
@keyframes desk-float {
  from { transform: translate3d(0, -12px, -5px) rotateZ(-0.6deg); }
  to { transform: translate3d(0, 12px, 8px) rotateZ(0.6deg); }
}
</style>
