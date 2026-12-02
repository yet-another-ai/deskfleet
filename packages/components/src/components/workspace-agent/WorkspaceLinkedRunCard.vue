<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { RouterLink, type RouteLocationRaw } from "vue-router"
import type { FollowUpRunRecord } from "@deskfleet/protocol/super-agent"

/**
 * A follow-up run that belongs to a ticket, shown inside that ticket's body.
 * Status and timestamp lead the card; the summary carries the result, and the detail or
 * error line only appears when it adds something the summary does not already say.
 */
const props = defineProps<{
  run: FollowUpRunRecord
  statusLabel: string
  timeLabel: string
  providerLabel?: string
  evidenceLabel?: string
  locateLabel: string
  sessionTo?: RouteLocationRaw
  scheduleTo?: RouteLocationRaw
  canLocate?: boolean
  touch?: boolean
}>()

const emit = defineEmits<{ locate: [] }>()
const { t } = useI18n()

const showDetail = () => !!props.run.detail && props.run.detail.trim() !== props.run.summary.trim()
</script>

<template>
  <div :data-ticket-run="run.id" class="squircle-md border border-ui-border px-2 py-1.5 text-xs">
    <div class="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ui-text-muted">
      <span>{{ statusLabel }}<template v-if="providerLabel"> · {{ providerLabel }}</template></span>
      <time :datetime="run.finishedAt ?? run.startedAt">{{ timeLabel }}</time>
    </div>
    <p class="my-1 select-text whitespace-pre-wrap text-xs text-ui-text">{{ run.summary }}</p>
    <p v-if="showDetail()" data-ticket-run-detail class="my-1 select-text whitespace-pre-wrap text-[11px] text-ui-text-muted">{{ run.detail }}</p>
    <p v-else-if="run.error && !run.summary.includes(run.error)" class="my-1 select-text whitespace-pre-wrap text-[11px] text-ui-danger">{{ run.error }}</p>
    <p v-if="evidenceLabel" class="my-0.5 text-[11px] text-ui-text-faint">{{ evidenceLabel }}</p>
    <div class="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-ui-accent" :class="touch && 'workspace-touch-actions'">
      <RouterLink v-if="sessionTo" :to="sessionTo" data-ticket-run-open-session class="inline-flex items-center no-underline hover:underline">{{ t("superAgent.openSession") }}</RouterLink>
      <RouterLink v-if="scheduleTo" :to="scheduleTo" data-ticket-run-open-schedule class="inline-flex items-center no-underline hover:underline">{{ t("superAgent.followUp.openSchedule") }}</RouterLink>
      <button v-if="canLocate" type="button" data-ticket-run-locate class="text-ui-accent hover:underline" @click="emit('locate')">{{ locateLabel }}</button>
    </div>
  </div>
</template>
