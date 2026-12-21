<script setup lang="ts">
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { LoaderCircle } from "@lucide/vue"
import { computed } from "vue"
import { useActiveTheme } from "../../composables/useActiveTheme.ts"

const props = withDefaults(defineProps<{
  size?: number
  strokeWidth?: number
  theme?: string
  ariaLabel?: string
}>(), {
  size: 14,
  strokeWidth: 2,
  theme: undefined,
  ariaLabel: undefined,
})

const { themes, activeTheme } = useActiveTheme()
const resolvedTheme = computed(() =>
  props.theme !== undefined
    ? resolveActiveThemeEntry(themes.value, props.theme)
    : activeTheme.value,
)
const customIndicator = computed(() => resolvedTheme.value?.workingIndicator)
</script>

<template>
  <component
    :is="customIndicator"
    v-if="customIndicator"
    :size="size"
    :stroke-width="strokeWidth"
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
