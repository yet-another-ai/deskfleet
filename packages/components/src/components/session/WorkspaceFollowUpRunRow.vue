<script setup lang="ts">
import { Archive, ChevronRight, MapPin } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import { RouterLink, type RouteLocationRaw } from "vue-router"
import type { FollowUpRunRecord } from "@deskfleet/protocol/super-agent"
import UiButton from "../common/UiButton.vue"

defineProps<{
  run: FollowUpRunRecord
  archived?: boolean
  touchWorkspace?: boolean
  busy?: boolean
  canArchive?: boolean
  canLocate?: boolean
  statusLabel: string
  timeLabel: string
  sourceLabel: string
  providerLabel?: string
  evidenceLabel?: string
  locateLabel: string
  archiveLabel: string
  sessionTo?: RouteLocationRaw
  scheduleTo?: RouteLocationRaw
}>()

const emit = defineEmits<{
  locate: []
  archive: []
}>()

const { t } = useI18n()
</script>

<template>
  <div :data-ticket-run="run.id" :data-archived-item="archived ? 'run' : undefined" class="flex items-start gap-1">
    <details class="min-w-0 flex-1 break-words py-1.5">
      <summary
        :class="touchWorkspace && 'min-h-11 py-2'"
        class="flex cursor-pointer list-none items-start gap-1.5 text-sm [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight :size="13" :stroke-width="2" aria-hidden="true" class="run-chevron mt-[3px] shrink-0 text-ui-text-faint ui-motion" />
        <span class="min-w-0 flex-1">
          <span class="font-medium">{{ run.scheduleTitle ?? run.sourceId }}</span>
          <small class="ml-1.5 font-normal text-ui-text-muted">{{ statusLabel }}</small>
          <small v-if="timeLabel" class="ml-1 font-normal text-ui-text-faint">{{ timeLabel }}</small>
        </span>
      </summary>
      <p class="my-1 pl-[18px] text-[11px] text-ui-text-muted">
        {{ sourceLabel }}<template v-if="providerLabel"> · {{ providerLabel }}</template>
      </p>
      <p class="my-1.5 select-text whitespace-pre-wrap pl-[18px] text-sm">{{ run.summary }}</p>
      <p v-if="run.detail && run.detail.trim() !== run.summary.trim()" data-ticket-run-detail class="my-1.5 ml-[18px] select-text whitespace-pre-wrap rounded border border-ui-border px-2 py-1.5 text-xs text-ui-text-muted">{{ run.detail }}</p>
      <p v-else-if="run.error && !run.summary.includes(run.error)" class="my-1.5 select-text whitespace-pre-wrap pl-[18px] text-xs text-ui-danger">{{ run.error }}</p>
      <p v-if="evidenceLabel" class="my-1 pl-[18px] text-[11px] text-ui-text-faint">{{ evidenceLabel }}</p>
      <div class="flex flex-wrap items-center gap-x-3 pl-[18px] text-xs text-ui-accent" :class="touchWorkspace && 'workspace-touch-actions'">
        <RouterLink v-if="sessionTo" :to="sessionTo" data-ticket-run-open-session class="inline-flex items-center">{{ t("superAgent.openSession") }}</RouterLink>
        <RouterLink v-if="scheduleTo" :to="scheduleTo" data-ticket-run-open-schedule class="inline-flex items-center">{{ t("superAgent.followUp.openSchedule") }}</RouterLink>
        <button
          v-if="canArchive"
          type="button"
          :data-ticket-run-restore="archived ? '' : undefined"
          :data-ticket-run-archive-inline="!archived ? '' : undefined"
          :disabled="busy"
          @click="emit('archive')"
        >{{ t(archived ? "superAgent.followUp.restoreRun" : "superAgent.followUp.archiveRun") }}</button>
      </div>
    </details>
    <div class="mt-0.5 flex shrink-0 items-center">
      <UiButton
        variant="ghost"
        size="icon"
        :class="touchWorkspace && 'min-h-11 min-w-11'"
        data-ticket-run-locate
        :label="locateLabel"
        :disabled="!canLocate"
        @click="canLocate && emit('locate')"
      >
        <MapPin :size="16" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
      <UiButton
        v-if="!archived && canArchive"
        variant="ghost"
        size="icon"
        :class="touchWorkspace && 'min-h-11 min-w-11'"
        data-ticket-run-archive
        :label="archiveLabel"
        :disabled="busy"
        @click="emit('archive')"
      >
        <Archive :size="16" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
details[open] > summary .run-chevron {
  rotate: 90deg;
}
</style>
