<script setup lang="ts">
import { computed } from "vue"
import { isChristmasSeason } from "../../services/seasonal.ts"

const props = withDefaults(defineProps<{ size?: number; decorative?: boolean; christmas?: boolean }>(), {
  size: 32,
  decorative: false,
  christmas: undefined,
})

const defaultSource = new URL("../../assets/deskfleet.svg", import.meta.url).href
const christmasSource = new URL("../../assets/deskfleet-christmas.svg", import.meta.url).href
const festive = computed(() => props.christmas ?? isChristmasSeason())
const source = computed(() => festive.value ? christmasSource : defaultSource)
</script>

<template>
  <img
    :src="source"
    :alt="decorative ? '' : 'DeskFleet'"
    :aria-hidden="decorative || undefined"
    :data-seasonal="festive ? 'christmas' : undefined"
    :width="size"
    :height="size"
    class="shrink-0 object-contain"
    draggable="false"
  />
</template>
