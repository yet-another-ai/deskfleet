<script setup lang="ts">
import { Pause, Play } from "@lucide/vue"
import { useDocumentVisibility, useElementVisibility, usePreferredReducedMotion, useSessionStorage } from "@vueuse/core"
import { computed, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import OnboardingScene from "./OnboardingScene.vue"

const { t } = useI18n()
const chapters = ["machines", "agents", "review", "desktop"] as const
const current = ref(0)
const reel = useTemplateRef("reel")
const visibility = useDocumentVisibility()
const visible = useElementVisibility(reel, { initialValue: true })
const motion = usePreferredReducedMotion()
// A pause should survive the jump from the welcome page to /auth/login.
const paused = useSessionStorage("deskfleet.tour-paused", false, { writeDefaults: false })
const running = computed(() => !paused.value && motion.value === "no-preference" && visible.value && visibility.value === "visible")
const still = ref(paused.value)

function select(index: number) {
  if (index === current.value) return
  // A new shot selected while paused should show the finished illustration.
  still.value = paused.value
  current.value = index
}

function toggle() {
  paused.value = !paused.value
  still.value = false
}

// The active segment is the clock. CSS pauses both the shot and the clock,
// so background tabs and manual pauses never need a catch-up timer.
function advance() {
  if (running.value) select((current.value + 1) % chapters.length)
}
</script>

<template>
  <aside ref="reel" class="reel" :class="{ paused: !running, still }" :aria-label="t('welcome.tour.label')">
    <div class="stage" aria-hidden="true">
      <div class="sky" />
      <div class="stars" />
      <OnboardingScene :key="current" :chapter="chapters[current]!" />
    </div>
    <p class="welcome">{{ t("welcome.title") }}</p>
    <div class="copy">
      <div class="captions">
        <div v-for="(chapter, index) in chapters" :key="chapter" :class="{ active: current === index }">
          <h2>{{ t(`welcome.tour.${chapter}.title`) }}</h2>
          <p>{{ t(`welcome.tour.${chapter}.detail`) }}</p>
        </div>
      </div>
      <div class="controls">
        <button
          v-if="motion === 'no-preference'"
          type="button"
          class="toggle"
          :aria-label="t(paused ? 'welcome.tour.play' : 'welcome.tour.pause')"
          @click="toggle"
        >
          <component :is="paused ? Play : Pause" :size="14" fill="currentColor" aria-hidden="true" />
        </button>
        <div class="segments">
          <button
            v-for="(chapter, index) in chapters"
            :key="chapter"
            type="button"
            :aria-label="t(`welcome.tour.${chapter}.title`)"
            :aria-current="current === index ? 'step' : undefined"
            @click="select(index)"
          >
            <span class="track">
              <span v-if="current === index" class="progress" @animationend.self="advance" />
              <span v-else-if="index < current" class="past" />
            </span>
          </button>
        </div>
        <span class="count" aria-hidden="true">0{{ current + 1 }} <span>/ 0{{ chapters.length }}</span></span>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.reel {
  --shot: 4.25s;
  container-type: inline-size;
  isolation: isolate;
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
  background: #080f29;
  color: #fff;
}
.stage {
  flex: 1;
  display: grid;
  place-items: center;
  position: relative;
  padding-top: 2.5rem;
}
.sky, .stars {
  position: absolute;
  inset: -5% -7% -15%;
  background: url("../../assets/onboarding-sky.svg") center / 100% 100% no-repeat;
  mask-image: linear-gradient(black 64%, transparent 100%);
}
.stars {
  background:
    radial-gradient(closest-side, #fff, transparent) 10% 26% / 4px 4px,
    radial-gradient(closest-side, #fff, transparent) 76% 32% / 5px 5px,
    radial-gradient(closest-side, #fff, transparent) 79% 12% / 4px 4px,
    radial-gradient(closest-side, #fff, transparent) 28% 20% / 5px 5px,
    radial-gradient(closest-side, #fff, transparent) 57% 49% / 4px 4px;
  background-repeat: no-repeat;
}
.copy {
  position: relative;
  padding: 2cqi 7cqi 5cqi;
}
.welcome {
  position: absolute;
  top: 1.25rem;
  left: 7cqi;
  margin: 0;
  font-size: .8125rem;
  font-weight: 500;
  color: #e0eaff;
}
.captions { display: grid; }
.captions > div { grid-area: 1 / 1; visibility: hidden; }
.captions .active { visibility: visible; }
h2 {
  margin: 0;
  font-size: clamp(1.25rem, 5.3cqi, 2rem);
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -.035em;
  text-wrap: balance;
}
.captions p {
  margin: .55rem 0 0;
  font-size: clamp(.8125rem, 2.65cqi, 1rem);
  line-height: 1.5;
  text-wrap: pretty;
  color: #bfcee9;
}
.controls, .segments, button {
  display: flex;
  align-items: center;
}
.controls { gap: min(3cqi, 1rem); margin-top: 1rem; }
button {
  justify-content: center;
  min-height: 2.25rem;
  min-width: 2.25rem;
  cursor: pointer;
  border-radius: .4rem;
}
button:focus-visible { outline: 2px solid #fff; outline-offset: 1px; }
.toggle { border-radius: 50%; border: 1px solid #ffffff50; background: #ffffff0a; }
.segments { flex: 1; }
.segments button { min-width: 1.5rem; flex: 1; padding: 0 .2rem; }
.track {
  background: #56627e;
  height: 4px;
  border-radius: 4px;
  width: 100%;
  overflow: hidden;
}
.progress, .past {
  display: block;
  height: 100%;
  background: #89e7ff;
  transform-origin: left;
}
.past { background: #adb7d0; }
.count { font: .75rem var(--ui-font-mono); }
.count span { color: #a2b1d0; }
@media (hover: hover) {
  .toggle:hover { background: #ffffff25; }
  button:hover .track { background: #879bbf; }
}
@media (pointer: coarse) {
  button { min-height: 2.75rem; }
  .toggle { min-width: 2.75rem; }
}
@media (prefers-reduced-motion: no-preference) {
  .sky { animation: drift 14s ease-in-out infinite alternate; }
  .stars { animation: glimmer 3s ease-in-out infinite alternate; }
  .active { animation: caption .48s var(--ui-ease-out) both; }
  .progress { animation: fill var(--shot) linear both; }
  .paused :deep(*) { animation-play-state: paused !important; }
  .still :deep(*) { animation: none !important; }
}
@keyframes drift { from { transform: translateX(-3%); } to { transform: translateX(3%) scale(1.05); } }
@keyframes glimmer { from { opacity: .2; } to { opacity: 1; } }
@keyframes caption { from { opacity: .35; transform: translateY(.75rem); } }
@keyframes fill { from { transform: scaleX(0); } }
</style>
