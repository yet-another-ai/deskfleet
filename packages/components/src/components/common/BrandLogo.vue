<script setup lang="ts">
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { computed } from "vue"
import { useActiveTheme } from "../../composables/useActiveTheme.ts"

const props = withDefaults(defineProps<{ size?: number; decorative?: boolean; theme?: string }>(), {
  size: 32,
  decorative: false,
  theme: undefined,
})

const defaultSource = new URL("../../assets/deskfleet.svg", import.meta.url).href
const { themes, activeTheme } = useActiveTheme()
const resolvedTheme = computed(() =>
  props.theme !== undefined
    ? resolveActiveThemeEntry(themes.value, props.theme)
    : activeTheme.value,
)
const logoOverride = computed(() => resolvedTheme.value?.brandLogo)
const imageSource = computed(() => typeof logoOverride.value === "string" ? logoOverride.value : defaultSource)
const customComponent = computed(() => typeof logoOverride.value === "string" ? undefined : logoOverride.value)
</script>

<template>
  <component
    :is="customComponent"
    v-if="customComponent"
    :size="size"
    :decorative="decorative"
    :data-theme-id="resolvedTheme?.id"
  />
  <img
    v-else
    :src="imageSource"
    :alt="decorative ? '' : 'DeskFleet'"
    :aria-hidden="decorative || undefined"
    :data-theme-id="logoOverride ? resolvedTheme?.id : undefined"
    :width="size"
    :height="size"
    class="shrink-0 object-contain"
    draggable="false"
  />
</template>
