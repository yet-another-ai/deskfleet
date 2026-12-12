<script setup lang="ts">
import BrandLogo from "../common/BrandLogo.vue"
</script>

<template>
  <div class="fleet">
    <div class="ripple" />
    <svg class="routes" viewBox="0 0 500 300" fill="none">
      <g stroke="#b7efff" stroke-width=".7">
        <ellipse cx="250" cy="150" rx="202" ry="86" transform="rotate(17 250 150)" stroke-dasharray="2 5" opacity=".55" />
        <ellipse cx="250" cy="150" rx="162" ry="104" transform="rotate(-33 250 150)" opacity=".24" />
        <circle cx="250" cy="150" r="59" opacity=".32" />
        <circle cx="250" cy="150" r="73" opacity=".18" />
      </g>
      <g v-for="(path, index) in [
        'M250 150 Q194 88 90 103',
        'M250 150 Q272 63 355 54',
        'M250 150 Q308 241 407 215',
      ]" :key="path" :style="{ '--delay': index * .22 + 's' }">
        <path :d="path" stroke="#bffaff" opacity=".65" stroke-width="1.5" />
        <path :d="path" class="pulse" stroke="#afffff" pathLength="100" stroke-dasharray="12 100" stroke-width="3" stroke-linecap="round" />
      </g>
    </svg>
    <div class="hub"><BrandLogo decorative :size="84" /></div>
    <div class="machine mac">
      <svg viewBox="0 0 116 85">
        <path fill="#abcaff" d="M8 17Q8 14 12 13L77 2Q81 1 82 5L87 54 13 68Z"/>
        <path fill="#0c1636" d="M10 18Q10 16 13 15L78 4Q80 4 81 6L86 55 15 69Z"/>
        <path fill="#4068f4" d="M14 19L78 8 82 52 18 63Z"/>
        <path fill="#70ddff" d="M16 42Q31 12 55 29T79 20L81 43 18 63Z"/>
        <path fill="#b9f6ff" d="M17 55Q46 3 81 42L82 52 18 63Z"/>
        <path fill="#4567e2" d="M18 63Q36 16 82 49V52Z"/>
        <path fill="#bcdfff" d="M13 68L86 54 112 64 40 81Z"/>
        <path fill="#53688c" d="M23 68L85 56 100 62 39 74Z"/>
        <path fill="#8dabe3" d="M51 74L74 69 79 71 56 76Z"/>
        <path fill="#6987bc" d="M13 68L40 80 112 64 110 68 40 84 15 73Z"/>
      </svg>
      <span>Studio Mac</span>
    </div>
    <div class="machine linux">
      <svg viewBox="0 0 96 80">
        <g v-for="n in 3" :key="n" :transform="`translate(0 ${(3 - n) * 19})`">
          <path fill="#badbff" d="M3 12L32 1 92 10 64 23Z" />
          <path fill="#526eaa" d="M64 23L92 10V26L64 39Z" />
          <path fill="#101c45" stroke="#87acde" d="M3 12L64 23V39L3 28Z"/>
          <path stroke="#5972a0" stroke-width="2" d="M10 20L33 24M10 24L33 28"/>
          <circle cx="55" cy="29" r="2.5" fill="#7fffd8"/>
          <circle cx="47" cy="27.5" r="1.5" fill="#64bfff"/>
        </g>
      </svg>
      <span>Linux Build</span>
    </div>
    <div class="machine windows">
      <svg viewBox="0 0 108 90">
        <path fill="#badbff" d="M43 62L63 65 64 76 72 82 63 85 30 80 40 75Z"/>
        <path fill="#7290c8" d="M43 62L63 65 64 76 40 72Z"/>
        <path fill="#132049" stroke="#c3dcff" stroke-width="2" d="M3 6Q3 3 7 4L99 14Q103 15 103 18V72Q103 76 99 75L6 62Q3 62 3 59Z"/>
        <path fill="#5850d4" d="M8 9L98 19V70L8 58Z"/>
        <path fill="#8380ff" d="M8 15Q40 62 64 29T98 27V70L8 58Z"/>
        <path fill="#a6cdff" d="M8 58C30 6 46 57 98 34V70Z"/>
        <path fill="#426bee" d="M8 58C69 62 59 14 98 28V70Z"/>
        <path fill="#87adff" d="M38 62Q89 11 98 61V70Z"/>
      </svg>
      <span>Windows PC</span>
    </div>
  </div>
</template>

<style scoped>
.fleet, .routes { position: absolute; inset: 0; width: 100%; height: 100%; }
.hub, .machine {
  position: absolute;
  translate: -50% -50%;
  display: grid;
  justify-items: center;
}
.hub {
  left: 50%;
  top: 50%;
  width: 16cqi;
  border-radius: 16%;
  box-shadow: 0 0 0 1px #c3faff, 0 0 0 1.25cqi #9beaff22, 0 0 8cqi #60caff, 0 2cqi 5cqi #041334;
}
.hub img { display: block; width: 100%; height: auto; }
.machine { width: max-content; }
.mac { left: 18%; top: 38%; --delay: .15s; }
.linux { left: 71%; top: 22%; --delay: .35s; }
.windows { left: 80%; top: 74%; --delay: .55s; }
.machine svg {
  width: 18cqi;
  height: 14cqi;
  filter: drop-shadow(0 1.5cqi 1cqi #08103988);
}
.linux svg { width: 14cqi; height: 12cqi; }
.machine span {
  display: flex;
  align-items: center;
  gap: 1.1cqi;
  margin-top: 1cqi;
  border: 1px solid #c2e3ff55;
  border-radius: 5cqi;
  padding: .8cqi 2cqi;
  font-size: 2.65cqi;
  font-weight: 500;
  background: #081532de;
  box-shadow: 0 1cqi 3cqi #07123055;
}
.machine span::before {
  content: "";
  width: 1.2cqi;
  height: 1.2cqi;
  background: #66f6c1;
  box-shadow: 0 0 1.6cqi #32ffc6;
  border-radius: 50%;
}
.pulse { filter: drop-shadow(0 0 5px #62ffff); stroke-dashoffset: -47; }
@media (prefers-reduced-motion: no-preference) {
  .ripple {
    position: absolute;
    inset: 50% auto auto 50%;
    width: 24cqi;
    height: 24cqi;
    translate: -50% -50%;
    border: 1px solid #adffff;
    border-radius: 50%;
    animation: ping 1.45s ease-out infinite;
  }
  .machine, .hub { animation: launch .62s var(--ui-ease-out) var(--delay, 0s) both; }
  .routes { animation: launch .78s var(--ui-ease-out) both; }
  .pulse { animation: transmit 1.45s linear var(--delay) infinite both; }
  .machine svg { animation: float 2.6s ease-in-out var(--delay) infinite alternate; }
}
@keyframes launch {
  from { opacity: 0; transform: scale(.45) rotate(-8deg); }
  64% { opacity: 1; transform: scale(1.05) rotate(2deg); }
  to { transform: scale(1); }
}
@keyframes transmit { from { stroke-dashoffset: 12; } to { stroke-dashoffset: -100; } }
@keyframes ping { from { transform: scale(.6); } to { transform: scale(2.5); opacity: 0; } }
@keyframes float { to { transform: translateY(-1.3cqi); } }
</style>
