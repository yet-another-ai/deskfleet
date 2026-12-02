<script setup lang="ts">
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { SuperTicketStatus } from "@deskfleet/protocol/super-agent"

/**
 * Status of one ticket, rendered as a tone-coded pill. The orchestrator's whole job is
 * running work in parallel, so status has to survive a glance down a column of tickets:
 * `working` animates, `attention` and `blocked` carry warning and danger tones, and the
 * resting states stay quiet so they recede.
 */
const props = defineProps<{ status?: SuperTicketStatus; archiving?: boolean }>()
const { t } = useI18n()

const TONES: Record<SuperTicketStatus, string> = {
  queued: "bg-ui-hover text-ui-text-muted",
  working: "bg-ui-accent/12 text-ui-accent",
  attention: "bg-ui-warning/15 text-ui-warning",
  stopped: "bg-ui-hover text-ui-text-muted",
  blocked: "bg-ui-danger/12 text-ui-danger",
}

const tone = computed(() => props.archiving || !props.status ? "bg-ui-hover text-ui-text-faint" : TONES[props.status])
const label = computed(() => props.archiving || !props.status ? t("superAgent.archivingTicket") : t(`superAgent.status.${props.status}`))
</script>

<template>
  <span
    data-ticket-status
    :data-ticket-status-value="archiving ? 'archiving' : status"
    class="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-4"
    :class="tone"
  >
    <span
      v-if="status === 'working' && !archiving"
      aria-hidden="true"
      class="h-1.5 w-1.5 rounded-full bg-current motion-safe:animate-pulse"
    />
    {{ label }}
  </span>
</template>
