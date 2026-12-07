<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { computed, ref } from "vue"
import RelayGlobe from "./RelayGlobe.vue"
import { useRevealOnce } from "./home-motion.ts"
import { networkCopy } from "./network-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const root = ref<HTMLElement>()
const shown = useRevealOnce(root, 0.1)
const t = computed(() => networkCopy[props.locale])
</script>

<template>
  <section id="network" ref="root" class="home-section reveal pt-[clamp(96px,12vw,156px)]" :class="{ 'is-shown': shown }" aria-labelledby="network-title">
    <header class="text-center">
      <h2 id="network-title" class="home-display-title reveal-line leading-[1.08] text-home-ink" style="--line: 0">{{ t.title }}</h2>
      <p class="reveal-line mx-auto mt-4.5 mb-0 text-[17px] leading-[1.6] text-balance text-home-ink-2 max-[560px]:mt-3.5 max-[560px]:max-w-[330px] max-[560px]:text-[15px]" style="--line: 1">{{ t.lead }}</p>
    </header>
    <div class="reveal-line mx-auto mt-4 min-w-0 max-w-[960px] max-[560px]:mt-2" style="--line: 2">
      <div class="h-[clamp(380px,48vw,560px)] w-full min-w-0 max-[560px]:h-[clamp(320px,92vw,400px)]"><RelayGlobe :locale="locale" /></div>
    </div>
  </section>
</template>
