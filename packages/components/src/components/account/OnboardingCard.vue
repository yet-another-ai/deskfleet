<script setup lang="ts">
import OnboardingReel from "./OnboardingReel.vue"

defineProps<{ demo?: boolean; credentials?: boolean }>()
</script>

<template>
  <div v-if="demo" class="ui-card mx-auto my-auto grid w-full max-w-[65rem] shrink-0 shadow-ui-raised md:grid-cols-[1.2fr_1fr]">
    <div class="flex min-w-0 flex-col justify-center p-7 md:min-h-110 md:p-9 lg:p-12">
      <slot />
    </div>
    <!-- Keep the primary action first in the keyboard order. On small screens
         the full credentials form also comes before the demo visually. -->
    <OnboardingReel class="md:order-first" :class="!credentials && '[@media(min-height:48rem)]:order-first'" />
  </div>
  <slot v-else-if="credentials" />
  <div v-else class="ui-card mx-auto my-auto grid w-full max-w-4xl shrink-0 md:grid-cols-[0.9fr_1.1fr]">
    <slot />
  </div>
</template>
