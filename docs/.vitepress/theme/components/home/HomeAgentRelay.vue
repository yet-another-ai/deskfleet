<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { computed, ref } from "vue"
import { withBase } from "vitepress"
import { Blocks, Camera, Check, FolderSync, Laptop, LoaderCircle, Monitor, MousePointer2, MousePointerClick, Network, Server, ShieldCheck, Upload } from "@lucide/vue"
import { useAnimationClock, usePrefersReducedMotion, useRevealOnce } from "./home-motion.ts"
import { cursorAt, packetsAt, progress, relayLoop, relayMoments, relayRestTime, relaySteps, stepState, type RelayStepKey } from "./agent-relay-scenario.ts"
import { agentRelayCopy } from "./agent-relay-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const t = computed(() => agentRelayCopy[props.locale])
const root = ref<HTMLElement>()
const scene = ref<HTMLElement>()
const shown = useRevealOnce(root, 0.12)
const reduced = usePrefersReducedMotion()
const clock = useAnimationClock(scene, reduced, relayRestTime)
// The clock starts at the rest frame; animated playback begins at the start of the loop.
const time = computed(() => reduced.value ? relayRestTime : (clock.value - relayRestTime) % relayLoop)

const stepIcons: Record<RelayStepKey, typeof Network> = { machines: Network, upload: Upload, open: MousePointerClick, capture: Camera }
const packetLabels: Record<RelayStepKey, string> = { machines: "machines", upload: "file", open: "invoke", capture: "screenshot" }
const featureIcons = [Blocks, MousePointer2, FolderSync, ShieldCheck]
const logo = withBase("/logo.svg")

const steps = computed(() => relaySteps.map(step => ({
  ...step,
  icon: stepIcons[step.key],
  copy: t.value.steps[step.key],
  state: stepState(time.value, step),
})))
const packets = computed(() => packetsAt(time.value).map(packet => ({ ...packet, label: packetLabels[packet.kind] })))
const uploaded = computed(() => progress(time.value, relaySteps[1]!.out))
const cursor = computed(() => cursorAt(time.value))
const at = (moment: number) => time.value >= moment
const operating = computed(() => steps.value.some(step => (step.key === "open" || step.key === "capture") && step.state === "running"))
const flash = computed(() => {
  const since = time.value - relayMoments.flash
  return since < 0 ? 0 : Math.max(0, 1 - since / 0.55)
})
const toast = computed(() => time.value >= relayMoments.flash && time.value < relayMoments.flash + 1.8)
// Fade the scene out before the loop restarts. After the wrap, keep it hidden
// until items finish their 480ms transition back to hidden, so the finished
// scene never ghosts through.
const presence = computed(() => Math.min(progress(time.value, relayMoments.fadeIn), 1 - progress(time.value, [relayMoments.fadeOut, relayLoop - 0.1])))
</script>

<template>
  <section
    id="everywhere"
    ref="root"
    class="home-section reveal scroll-mt-[var(--home-sticky-top,0px)] pt-[clamp(96px,12vw,150px)]"
    :class="{ 'is-shown': shown }"
    aria-labelledby="relay-title"
  >
    <header class="mb-[clamp(32px,4vw,48px)] grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] items-end gap-x-12 gap-y-3 max-[960px]:grid-cols-1">
      <p class="home-kicker reveal-line col-span-full mb-0" style="--line: 0">{{ t.kicker }}</p>
      <h2 id="relay-title" class="home-display-title reveal-line" style="--line: 1">{{ t.title }}</h2>
      <p class="reveal-line m-0 mb-1.5 text-[clamp(16px,1.5vw,18px)] leading-[1.55] text-pretty text-home-ink-2" style="--line: 2">{{ t.lead }}</p>
    </header>

    <div
      ref="scene"
      class="reveal-line relative grid grid-cols-[minmax(0,1fr)_clamp(110px,12vw,150px)_minmax(0,1.15fr)] items-stretch rounded-3xl border border-home-edge bg-ui-sidebar bg-[radial-gradient(90%_70%_at_50%_0%,color-mix(in_srgb,var(--ui-color-action)_9%,transparent),transparent_70%)] p-[clamp(18px,2.4vw,28px)] max-[860px]:grid-cols-[minmax(0,1fr)] max-[860px]:grid-rows-[auto_120px_auto] max-[560px]:rounded-[18px] max-[560px]:p-3"
      style="--line: 3"
      role="img"
      :aria-label="t.sceneLabel"
    >
      <div
        class="pointer-events-none absolute inset-x-[8%] top-[10%] -bottom-[4%] -z-1 rounded-full bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--ui-color-accent-alt)_20%,transparent),transparent)] blur-[60px]"
        aria-hidden="true"
      />

      <!-- The agent's own machine: a conversation with remote tool-call cards. -->
      <div class="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-home-edge bg-home-window shadow-[0_30px_60px_-34px_var(--home-shadow),0_2px_8px_var(--home-shadow-near)]" aria-hidden="true">
        <div class="flex min-h-[42px] items-center gap-2 border-b border-home-edge bg-ui-sidebar px-3 py-2 text-[13px] text-home-ink-2">
          <Laptop :size="15" :stroke-width="2" />
          <span class="min-w-0 truncate font-[650] text-home-ink">{{ t.local.name }}</span>
          <span class="ml-auto inline-flex flex-none items-center gap-1.5 rounded-full border border-home-edge px-[9px] py-0.5 text-[11px] font-semibold whitespace-nowrap">{{ t.local.agent }}</span>
        </div>
        <div class="flex h-full min-h-[430px] flex-col gap-2 p-3.5 max-[860px]:min-h-0" :style="{ opacity: presence }">
          <div
            class="mb-1 max-w-[86%] self-end text-right transition-[opacity,translate] duration-[360ms,480ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none"
            :class="[at(relayMoments.prompt) ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0', reduced && 'transition-none!']"
          >
            <span class="mb-1 block text-[11px] font-[650] text-home-ink-2">{{ t.author }}</span>
            <p class="m-0 rounded-[14px_14px_4px_14px] bg-home-fill px-[13px] py-[9px] text-left text-[13px] leading-[1.45] text-home-ink">{{ t.prompt }}</p>
          </div>
          <div
            v-for="step in steps"
            :key="step.key"
            class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5 rounded-xl border bg-home-panel px-[11px] py-[9px] transition-[opacity,translate] duration-[360ms,480ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none"
            :class="[
              step.state === 'hidden' ? 'translate-y-2 opacity-0' : 'translate-y-0 opacity-100',
              step.state === 'running' ? 'border-[color-mix(in_srgb,var(--ui-color-action)_45%,var(--home-edge))]' : 'border-home-edge',
              reduced && 'transition-none!',
            ]"
          >
            <span class="grid size-[26px] place-items-center rounded-lg bg-ui-action/12 text-ui-action">
              <component :is="step.icon" :size="14" :stroke-width="2.1" />
            </span>
            <span class="grid min-w-0 gap-0.5">
              <span class="flex min-w-0 items-center gap-2 text-[12.5px]">
                <strong class="truncate font-[650] text-home-ink">{{ step.copy.action }}</strong>
                <span class="inline-flex flex-none items-center gap-1 text-[11px] text-home-ink-2"><Monitor :size="11" :stroke-width="2.2" />{{ t.remote.name }}</span>
              </span>
              <code class="truncate [font-family:var(--vp-font-family-mono)] text-[10.5px] text-home-ink-2">{{ step.tool }}</code>
              <span v-if="step.key === 'upload' && step.state === 'running'" class="mt-1.5 mb-1 block h-1 overflow-hidden rounded-[2px] bg-home-fill">
                <i class="block h-full origin-left bg-ui-action" :style="{ transform: `scaleX(${uploaded})` }" />
              </span>
              <span v-else class="text-[12px]" :class="step.state === 'done' ? 'text-home-ink' : 'text-home-ink-2'">{{ step.copy.result }}</span>
              <span
                v-if="step.key === 'capture'"
                class="mt-2 block h-[82px] w-[132px] origin-top-left overflow-hidden rounded-md bg-[linear-gradient(135deg,color-mix(in_srgb,var(--ui-color-accent)_55%,var(--home-window)),color-mix(in_srgb,var(--ui-color-accent-alt)_45%,var(--home-window)))] shadow-[0_0_0_1px_var(--home-edge)] transition-[opacity,scale] duration-[300ms,420ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none"
                :class="[step.state === 'done' ? 'scale-100 opacity-100' : 'scale-92 opacity-0', reduced && 'transition-none!']"
              >
                <span class="relative mx-auto mt-[18%] grid h-[56%] w-[58%] content-start gap-[3px] rounded-[3px] bg-home-window p-1.5 [&_b]:h-[3px] [&_b]:rounded-[2px] [&_b]:bg-ui-border-strong [&_b+b]:w-[70%] [&_em]:absolute [&_em]:right-[5px] [&_em]:bottom-[5px] [&_em]:h-1.5 [&_em]:w-4 [&_em]:rounded-[2px] [&_em]:bg-ui-action [&_i]:size-[9px] [&_i]:rounded-[2px] [&_i]:bg-ui-action"><i /><b /><b /><em /></span>
              </span>
            </span>
            <span class="grid h-[26px] w-[18px] place-items-center" :class="step.state === 'running' ? 'text-ui-action' : 'text-ui-success'">
              <LoaderCircle
                v-if="step.state === 'running'"
                class="animate-spin [animation-duration:0.9s] motion-reduce:animate-none"
                :class="reduced && 'animate-none!'"
                :size="14"
                :stroke-width="2.2"
              />
              <Check v-else :size="14" :stroke-width="2.6" />
            </span>
          </div>
          <p
            class="m-0 mt-1.5 text-[13px] leading-[1.5] text-home-ink transition-[opacity,translate] duration-[360ms,480ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none"
            :class="[at(relayMoments.reply) ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0', reduced && 'transition-none!']"
          >{{ t.reply }}</p>
        </div>
      </div>

      <!-- Requests and results pass through the Team server's management transport. -->
      <div class="relative z-2" aria-hidden="true">
        <span class="absolute inset-x-[-1px] top-1/2 h-0 border-t-[1.5px] border-dashed border-ui-border-strong max-[860px]:inset-y-[-1px] max-[860px]:right-auto max-[860px]:left-1/2 max-[860px]:h-auto max-[860px]:border-t-0 max-[860px]:border-l-[1.5px]" />
        <span class="absolute top-1/2 left-1/2 grid size-11 -translate-1/2 place-items-center rounded-[14px] border border-home-edge bg-home-window text-home-ink shadow-[0_10px_24px_-12px_var(--home-shadow)]">
          <Server :size="16" :stroke-width="2" />
          <small class="absolute top-[calc(100%+8px)] left-1/2 -translate-x-1/2 text-[11px] font-semibold whitespace-nowrap text-home-ink-2 max-[860px]:top-1/2 max-[860px]:left-[calc(100%+10px)] max-[860px]:translate-x-0 max-[860px]:-translate-y-1/2">{{ t.server }}</small>
        </span>
        <span
          v-for="packet in packets"
          :key="packet.key"
          class="absolute top-1/2 left-[calc(var(--at)*100%)] grid -translate-1/2 place-items-center max-[860px]:top-[calc(var(--at)*100%)] max-[860px]:left-1/2"
          :style="{ '--at': packet.at }"
        >
          <i
            class="size-2.5 rounded-full"
            :class="packet.direction === 'back'
              ? 'bg-ui-success shadow-[0_0_0_4px_color-mix(in_srgb,var(--ui-color-success)_22%,transparent),0_0_18px_var(--ui-color-success)]'
              : 'bg-ui-action shadow-[0_0_0_4px_color-mix(in_srgb,var(--ui-color-action)_22%,transparent),0_0_18px_var(--ui-color-action)]'"
          />
          <code
            v-if="packet.direction === 'out'"
            class="absolute bottom-[calc(100%+8px)] rounded-md border border-home-edge bg-home-window px-[7px] py-0.5 [font-family:var(--vp-font-family-mono)] text-[10.5px] whitespace-nowrap text-home-ink max-[860px]:right-[calc(100%+10px)] max-[860px]:bottom-auto"
          >{{ packet.label }}</code>
        </span>
      </div>

      <!-- The target machine's desktop, operated through computer use. -->
      <div class="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-home-edge bg-home-window shadow-[0_30px_60px_-34px_var(--home-shadow),0_2px_8px_var(--home-shadow-near)]" aria-hidden="true">
        <div class="flex min-h-[42px] items-center gap-2 border-b border-home-edge bg-ui-sidebar px-3 py-2 text-[13px] text-home-ink-2">
          <Monitor :size="15" :stroke-width="2" />
          <span class="min-w-0 truncate font-[650] text-home-ink">{{ t.remote.name }}</span>
          <span
            class="ml-auto inline-flex flex-none items-center gap-1.5 rounded-full border px-[9px] py-0.5 text-[11px] font-semibold whitespace-nowrap"
            :class="operating ? 'border-[color-mix(in_srgb,var(--ui-color-success)_45%,var(--home-edge))] text-home-ink' : 'border-home-edge'"
          >
            <i
              class="size-1.5 rounded-full transition-[background-color,box-shadow] duration-200 ease-out"
              :class="operating ? 'bg-ui-success shadow-[0_0_0_3px_color-mix(in_srgb,var(--ui-color-success)_25%,transparent)]' : 'bg-ui-border-strong'"
            />{{ t.remote.agent }}
          </span>
        </div>
        <div class="relative min-h-[360px] flex-1 overflow-hidden bg-[color-mix(in_srgb,var(--ui-color-accent)_16%,var(--home-window))] bg-[radial-gradient(70%_90%_at_15%_10%,color-mix(in_srgb,var(--ui-color-accent)_45%,transparent),transparent_60%),radial-gradient(70%_80%_at_90%_90%,color-mix(in_srgb,var(--ui-color-accent-alt)_40%,transparent),transparent_60%)] max-[860px]:min-h-[300px]">
          <div class="absolute inset-x-0 top-0 bottom-[34px]" :style="{ opacity: presence }">
            <span
              class="absolute top-[calc(20%-25px)] left-[calc(15%-56px)] grid w-28 justify-items-center gap-[5px] rounded-lg px-1 py-1.5 transition-[opacity,scale,background-color] duration-[300ms,420ms,120ms] ease-[ease,var(--ui-ease-spring,var(--home-ease)),ease] motion-reduce:transition-none max-[560px]:left-[4%]"
              :class="[
                at(relayMoments.fileArrives) ? 'scale-100 opacity-100' : 'scale-60 opacity-0',
                at(relayMoments.doubleClick) && 'bg-white/22',
                reduced && 'transition-none!',
              ]"
            >
              <span class="grid size-[38px] place-items-center rounded-[9px] bg-home-window shadow-[0_6px_14px_-6px_var(--home-shadow)]"><img class="size-6 rounded-[5px]" :src="logo" alt=""></span>
              <span class="text-center text-[10.5px] font-semibold whitespace-nowrap text-home-ink">{{ t.file }}</span>
            </span>
            <div
              class="absolute top-1/2 left-[56%] w-[min(300px,64%)] overflow-hidden rounded-[10px] border border-home-edge bg-home-window shadow-[0_24px_50px_-18px_rgb(0_0_0/50%)] transition-[opacity,transform] duration-[260ms,420ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none max-[560px]:left-[58%] max-[560px]:w-[76%]"
              :class="[
                at(relayMoments.installerOpens) ? 'opacity-100 [transform:translate(-50%,-50%)]' : 'opacity-0 [transform:translate(-50%,-46%)_scale(0.92)]',
                reduced && 'transition-none!',
              ]"
            >
              <div class="flex items-center justify-between border-b border-home-edge bg-ui-sidebar px-2.5 py-[7px] text-[11px] font-semibold text-home-ink-2">
                <span>{{ t.installer.title }}</span>
                <span class="flex gap-2 [&_i]:size-2 [&_i]:rounded-[2px] [&_i]:border-[1.5px] [&_i]:border-ui-border-strong"><i /><i /><i /></span>
              </div>
              <div class="flex gap-3 px-3.5 pt-3.5 pb-2.5">
                <img class="size-[34px] flex-none rounded-lg" :src="logo" alt="">
                <div>
                  <strong class="block text-[14px] font-bold text-home-ink">{{ t.installer.heading }}</strong>
                  <p class="mt-1 mb-0 text-[11.5px] leading-[1.45] text-home-ink-2">{{ t.installer.body }}</p>
                </div>
              </div>
              <div class="flex justify-end px-3.5 pb-3"><span class="rounded-md bg-ui-action px-3.5 py-1 text-[11px] font-[650] text-ui-action-text">{{ t.installer.next }}</span></div>
            </div>
            <span
              class="absolute top-[20%] left-[15%] z-2 -mt-[17px] -ml-[17px] size-[34px] scale-30 rounded-full border-2 border-white opacity-0"
              :class="at(relayMoments.doubleClick) && !at(relayMoments.doubleClick + 0.6) && 'relay-ripple'"
            />
            <span
              class="absolute z-3 -mt-0.5 -ml-0.5 drop-shadow-[0_2px_3px_rgb(0_0_0/45%)] [&_path]:fill-white [&_path]:stroke-[#111] [&_path]:stroke-[1.1] [&_path]:[stroke-linejoin:round]"
              :style="{ left: `${cursor.x}%`, top: `${cursor.y}%` }"
            >
              <svg viewBox="0 0 16 16" width="18" height="18"><path d="M2 1.5v12.2l3.3-3.1 2.2 4.6 2-1-2.1-4.5h4.5z" /></svg>
            </span>
            <span class="pointer-events-none absolute inset-0 z-4 bg-white" :style="{ opacity: flash }" />
            <span
              class="absolute top-3 right-3 z-5 inline-flex items-center gap-1.5 rounded-full bg-home-window px-2.5 py-1 text-[11px] font-[650] text-home-ink shadow-[0_8px_20px_-10px_var(--home-shadow)] transition-[opacity,translate] duration-[240ms,320ms] ease-[ease,var(--home-ease)] motion-reduce:transition-none"
              :class="[toast ? 'translate-y-0 opacity-100' : '-translate-y-1.5 opacity-0', reduced && 'transition-none!']"
            ><Camera :size="12" :stroke-width="2.2" />{{ t.captured }}</span>
          </div>
          <div class="absolute inset-x-0 bottom-0 flex h-[34px] items-center justify-center gap-2 border-t border-white/14 bg-[color-mix(in_srgb,var(--home-window)_72%,transparent)] backdrop-blur-[12px] [&_i]:size-[18px] [&_i]:rounded-[5px] [&_i]:bg-[color-mix(in_srgb,var(--home-ink)_18%,transparent)] [&_i:first-child]:bg-ui-action"><i /><i /><i /><i /></div>
        </div>
      </div>
    </div>

    <ul class="mt-[clamp(32px,4vw,44px)] mb-0 grid list-none grid-cols-4 gap-7 p-0 max-[960px]:grid-cols-2 max-[560px]:grid-cols-1 max-[560px]:gap-[22px]">
      <li v-for="(feature, i) in t.features" :key="feature.title" class="reveal-line" :style="{ '--line': 4 + i }">
        <span class="mb-3.5 grid size-9 place-items-center rounded-[10px] bg-home-fill text-home-ink"><component :is="featureIcons[i]" :size="18" :stroke-width="1.9" aria-hidden="true" /></span>
        <h3 class="mt-0 mb-1.5 text-[16px] font-bold leading-[1.3] tracking-[-0.01em] text-balance text-home-ink">{{ feature.title }}</h3>
        <p class="m-0 text-[14px] leading-[1.55] text-pretty text-home-ink-2">
          <template v-for="(part, j) in feature.body.split('{auv}')" :key="j"><a v-if="j > 0" class="[font-family:var(--vp-font-family-mono)] text-[0.92em] text-ui-action underline decoration-[color-mix(in_srgb,currentColor_40%,transparent)] underline-offset-[3px] transition-[text-decoration-color] duration-160 ease-out hover:decoration-current" href="https://github.com/moeru-ai/auv" target="_blank" rel="noreferrer">@moeru-ai/auv</a>{{ part }}</template>
        </p>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.relay-ripple { animation: relay-ripple 0.6s ease-out; }
@keyframes relay-ripple {
  0% { opacity: 0.9; transform: scale(0.3); }
  100% { opacity: 0; transform: scale(1.6); }
}
</style>
