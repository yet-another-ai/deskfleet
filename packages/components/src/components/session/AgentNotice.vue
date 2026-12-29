<script setup lang="ts">
import { CircleAlert, CircleX, Info } from "@lucide/vue"
import { computed } from "vue"
import WorkingSpinner from "../common/WorkingSpinner.vue"
/** One line of Session state shown above the composer; the default slot holds its action. */
const props = defineProps<{ tone?: "info" | "progress" | "warning" | "danger"; text: string; detail?: string | null }>()
const icon = computed(() => ({ info: Info, warning: CircleAlert, danger: CircleX })[props.tone === "progress" ? "info" : (props.tone ?? "info")])
const surface = { info: "border-ui-border bg-ui-surface", progress: "border-ui-border bg-ui-surface", warning: "border-ui-warning/30 bg-ui-warning/8", danger: "border-ui-danger/30 bg-ui-danger/8" }
</script>

<template>
  <div class="ui-notice select-text" :class="surface[tone ?? 'info']" :role="tone === 'danger' ? 'alert' : 'status'">
    <WorkingSpinner v-if="tone === 'progress'" :size="15" :stroke-width="2" class="text-ui-text-muted" />
    <component :is="icon" v-else :size="15" :stroke-width="2" class="shrink-0" :class="[tone === 'warning' && 'text-ui-warning', tone === 'danger' && 'text-ui-danger', (!tone || tone === 'info') && 'text-ui-text-muted']" aria-hidden="true" />
    <p class="m-0 min-w-0 flex-1 break-words">{{ text }}<span v-if="detail" class="block text-xs text-ui-text-muted">{{ detail }}</span></p>
    <slot />
  </div>
</template>
