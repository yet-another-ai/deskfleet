<script setup lang="ts">
import { Check, FileCode2, GitBranch, Monitor, Moon, MousePointer2, SquareTerminal } from "@lucide/vue"
import claude from "@lobehub/icons-static-svg/icons/claudecode-color.svg?url"
import codex from "@lobehub/icons-static-svg/icons/codex-color.svg?url"
import cursor from "@lobehub/icons-static-svg/icons/cursor.svg?url"
import { useI18n } from "vue-i18n"
import OnboardingFleet from "./OnboardingFleet.vue"

defineProps<{ chapter: "machines" | "agents" | "review" | "desktop" }>()
const { t } = useI18n()
const sessions = [
  { icon: codex, provider: "Codex", task: "task", branch: "theme", machine: "Studio Mac" },
  { icon: claude, provider: "Claude Code", task: "chart", branch: "chart", machine: "Linux Build" },
  { icon: cursor, provider: "Cursor", task: "test", branch: "tests", machine: "Windows PC" },
]
</script>

<template>
  <div class="shot">
    <OnboardingFleet v-if="chapter === 'machines'" />
    <template v-else-if="chapter === 'agents'">
      <div
        v-for="(agent, index) in sessions" :key="agent.provider"
        class="panel agent"
        :style="{ '--i': index }"
      >
        <img :src="agent.icon" alt="" />
        <div>
          <strong>{{ agent.provider }}</strong>
          <span>{{ t(`welcome.tour.${agent.task}`) }}</span>
          <small>{{ agent.machine }} <GitBranch /> {{ agent.branch }}</small>
        </div>
        <Check class="done" />
        <div class="bar" />
      </div>
    </template>
    <template v-else-if="chapter === 'review'">
      <div class="panel code">
        <div class="title"><FileCode2 /> theme.ts <span>+2</span><span>−1</span></div>
        <div class="lines">
          <div><em>14</em><b>const</b> themes = [</div>
          <div class="minus"><em>15</em>−  'light'</div>
          <div class="plus"><em>15</em>+  'light',</div>
          <div class="plus"><em>16</em>+  'dark'</div>
          <div><em>17</em>]</div>
        </div>
      </div>
      <div class="panel terminal">
        <div class="title"><SquareTerminal /> Linux Build <i>~/orbit</i></div>
        <div class="command"><b>❯</b> pnpm test theme</div>
        <div class="result"><Check /> theme.test.ts <span>3/3</span></div>
      </div>
    </template>
    <div v-else class="panel desktop">
      <div class="title"><Monitor /> Windows PC <i>1920 × 1080</i></div>
      <div class="wallpaper">
        <div class="app">
          <div class="app-bar">
            <strong>◒ &nbsp;Orbit</strong>
            <span class="switch"><Moon /></span>
          </div>
          <div class="metric">{{ t('welcome.tour.visitors') }}</div>
          <strong class="value">12,408 <span>↗ 24%</span></strong>
          <svg class="chart" viewBox="0 0 250 54">
            <path d="M0 4H250M0 24H250M0 44H250" stroke="currentColor" opacity=".15" stroke-dasharray="2 2" />
            <path d="M0 39L21 35 34 42 57 26 72 32 81 29 100 39 122 22 135 24 150 12 171 20 187 15 197 22 219 8 229 15 249 3V54H0Z" fill="#6579ff" opacity=".25" />
            <path d="M0 39L21 35 34 42 57 26 72 32 81 29 100 39 122 22 135 24 150 12 171 20 187 15 197 22 219 8 229 15 249 3" fill="none" stroke="#8195ff" stroke-width="2.5" stroke-linejoin="round" />
          </svg>
        </div>
        <MousePointer2 class="pointer" fill="#fff" color="#192545" :stroke-width="1.5" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.shot {
  position: relative;
  width: min(100%, 36rem);
  aspect-ratio: 5/3;
  container-type: inline-size;
}
.panel {
  position: absolute;
  overflow: hidden;
  color: #f3f7ff;
  background: linear-gradient(122deg, #202f56fa, #0c1431f7);
  box-shadow: inset 0 1px #ffffff29, 0 2cqi 4cqi -1cqi #05092570, 0 .5cqi 1cqi #05092542;
  border: 1px solid #abcfff75;
  border-radius: 2.6cqi;
  font-size: 3cqi;
  line-height: 1.4;
}
.panel svg { width: 1.15em; height: 1.15em; }
.agent {
  top: calc(3cqi + var(--i) * 18.7cqi);
  left: calc(8cqi + var(--i) * 8cqi);
  width: 68cqi;
  display: flex;
  align-items: center;
  gap: 2.6cqi;
  padding: 2.8cqi;
  --accent: #75d5ff;
  --delay: calc(var(--i) * .28s);
}
.agent:nth-child(2) { --accent: #ffad85; }
.agent:nth-child(3) { --accent: #bdadff; }
.agent img { width: 8.5cqi; background: white; border-radius: 2cqi; padding: .8cqi; }
.agent span { margin-left: 1.6cqi; color: #e1e9ff; font-size: 2.6cqi; }
.agent small {
  display: flex;
  align-items: center;
  gap: .8cqi;
  margin-top: .5cqi;
  color: #b0c2e2;
}
.agent small svg { margin-left: 1.6cqi; }
.agent .done {
  margin-left: auto;
  border-radius: 50%;
  background: #134845;
  color: #85fdd5;
  width: 4.4cqi;
  height: 4.4cqi;
  padding: .6cqi;
}
.bar {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100%;
  height: .6cqi;
  background: var(--accent);
  box-shadow: 0 0 2cqi var(--accent);
  transform-origin: left;
}
.title {
  display: flex;
  align-items: center;
  gap: 1.6cqi;
  padding: 1.8cqi 3cqi;
  border-bottom: 1px solid #dfedff28;
  font: 500 2.6cqi var(--ui-font-interface);
}
.title svg { color: #99cfff; }
.title span:first-of-type { margin-left: auto; color: #77ecc0; }
.title span:last-of-type { color: #ffa5b6; }
.title i { margin-left: auto; color: #bdcae6; font: 2.3cqi var(--ui-font-mono); }
.code, .terminal { font: 2.85cqi/1.68 var(--ui-font-mono); }
.code { width: 62%; left: 9%; top: 7%; transform: rotate(-4deg); }
.lines { padding: 2cqi 0; white-space: pre; }
.lines em { display: inline-block; width: 10cqi; text-align: center; color: #9daccc; font-style: normal; }
.lines b { color: #daafff; }
.minus { background: #ff688426; color: #ffb3c1; }
.plus { background: #34d59d29; color: #85f1c4; }
.terminal {
  right: 7%;
  top: 53%;
  width: 58%;
  background: #080f23;
  transform: rotate(3deg);
}
.command { margin: 1.9cqi 3cqi .6cqi; width: 17ch; white-space: nowrap; overflow: hidden; }
.command b { color: #96b3ff; }
.result { display: flex; align-items: center; gap: 1.4cqi; margin: 0 3cqi 2.4cqi; color: #83f3cb; }
.result span { margin-left: auto; }
.desktop { width: 82%; top: 4%; left: 9%; }
.wallpaper {
  display: grid;
  place-items: center;
  height: 48cqi;
  background: radial-gradient(ellipse at 20% 120%, #8cdcff, #4761e0 43%, transparent 44%),
    radial-gradient(ellipse at 90% -90%, #6c69eb, #9bd2ff 70%, #5857d3 70%, #314cca);
}
.app {
  width: 58cqi;
  border-radius: 1.6cqi;
  padding: 2.6cqi 3cqi;
  font-size: 2.7cqi;
  color: #f3f6ff;
  background: #111831;
  box-shadow: 0 2cqi 6cqi #0c143380;
}
.app-bar { display: flex; align-items: center; justify-content: space-between; }
.switch { display: flex; align-items: center; padding: .6cqi; width: 8cqi; border-radius: 3cqi; background: #576efa; }
.switch svg { padding: .4cqi; border-radius: 50%; background: #fff; color: #152054; transform: translateX(3.7cqi); }
.metric { margin-top: 2.5cqi; font-size: 2.4cqi; opacity: .8; }
.value { display: flex; align-items: center; gap: 2cqi; font-size: 4.5cqi; }
.value span { padding: .3cqi .8cqi; border-radius: .6cqi; font-size: 2.4cqi; background: #a4f6d3; color: #00533f; }
.app .chart { display: block; width: 100%; height: auto; margin-top: 1.4cqi; }
.desktop .pointer {
  width: 6cqi;
  height: 6cqi;
  position: absolute;
  top: 33%;
  left: 77%;
  filter: drop-shadow(0 .5cqi .6cqi #070c3033);
}
@media (prefers-reduced-motion: no-preference) {
  .shot { animation: camera var(--shot) both; }
  .agent { animation: fan .68s var(--ui-ease-out) var(--delay) both; }
  .bar { animation: work 2s ease-in-out calc(var(--delay) + .35s) both; }
  .done { animation: pop .44s var(--ui-ease-spring) calc(var(--delay) + 2.25s) both; }
  .code, .desktop { animation: unfold .68s var(--ui-ease-out) both; }
  .minus, .plus, .result { animation: reveal .32s ease-out .6s both; }
  .plus { animation-delay: .85s; }
  .plus + .plus { animation-delay: 1.1s; }
  .terminal { animation: rise .62s var(--ui-ease-out) 1.4s both; }
  .command { animation: type .75s steps(17) 1.85s both; }
  .result { animation-delay: 2.9s; }
  .pointer { animation: click var(--shot) ease-in-out both; }
  .app { animation: darken var(--shot) both; }
  .switch { animation: toggle var(--shot) both; }
  .switch svg { animation: slide var(--shot) both; }
}
@keyframes camera {
  0% { opacity: .6; transform: perspective(60rem) rotateY(-12deg) scale(1.18); }
  12%, 93% { opacity: 1; transform: none; }
  100% { opacity: .2; transform: perspective(60rem) rotateY(10deg) scale(1.3); }
}
@keyframes fan { from { opacity: 0; transform: translate(-25%, 80%) rotate(-12deg); } }
@keyframes work { 0% { transform: scaleX(.04); } 50% { transform: scaleX(.64); } }
@keyframes pop { from { opacity: 0; transform: scale(.3); } }
@keyframes unfold { from { opacity: 0; transform: perspective(50rem) rotateX(36deg) rotateY(-20deg) translateY(15%); } }
@keyframes reveal { from { opacity: 0; transform: translateX(-3cqi); } }
@keyframes rise { from { opacity: 0; transform: translate(20%, 55%) rotate(12deg); } }
@keyframes type { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0); } }
@keyframes click {
  0%, 16% { transform: translate(-38cqi, 18cqi); }
  44%, 52% { transform: translate(0, 0); }
  48% { transform: scale(.75); }
  70%, 100% { transform: translate(7cqi, 9cqi); }
}
@keyframes darken { 0%, 48% { background: #fff; color: #192545; } 56% { background: #111831; color: #f3f6ff; } }
@keyframes toggle { 0%, 48% { background: #bec8de; } 54% { background: #576efa; } }
@keyframes slide { 0%, 48% { transform: translateX(0); } 54% { transform: translateX(3.7cqi); } }
</style>
