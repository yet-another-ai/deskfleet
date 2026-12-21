<script setup lang="ts">
import { LoaderCircle } from "@lucide/vue"
import { computed } from "vue"
import { isChristmasSeason } from "../../services/seasonal.ts"
import WorkingSnowflake from "./WorkingSnowflake.vue"

const props = withDefaults(defineProps<{
  size?: number
  strokeWidth?: number
  christmas?: boolean
  ariaLabel?: string
}>(), {
  size: 14,
  strokeWidth: 2,
  christmas: undefined,
  ariaLabel: undefined,
})

const festive = computed(() => props.christmas ?? isChristmasSeason())
</script>

<template>
  <WorkingSnowflake
    v-if="festive"
    :size="size + 2"
    :stroke-width="Math.max(strokeWidth, 2)"
    :aria-label="ariaLabel"
  />
  <LoaderCircle
    v-else
    :size="size"
    :stroke-width="strokeWidth"
    class="shrink-0 animate-spin"
    :aria-label="ariaLabel"
    :aria-hidden="ariaLabel ? undefined : true"
  />
</template>
