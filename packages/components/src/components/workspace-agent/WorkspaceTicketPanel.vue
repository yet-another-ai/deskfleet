<script setup lang="ts">
import { ChevronRight } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import type { RouteLocationRaw } from "vue-router"
import type { FollowUpRunRecord, SuperTicket } from "@deskfleet/protocol/super-agent"
import type { ArchivedWorkspaceItem } from "../../services/workspace-archived-items.ts"
import UiButton from "../common/UiButton.vue"
import WorkspaceFollowUpRunRow from "../session/WorkspaceFollowUpRunRow.vue"
import WorkspaceLinkedRunCard from "./WorkspaceLinkedRunCard.vue"
import WorkspaceTicketRow from "./WorkspaceTicketRow.vue"

/**
 * The orchestrator's work list: every ticket this project has dispatched, plus the
 * follow-up runs that arrived outside any ticket.
 *
 * Active work is listed flat and unfolded so it reads as a status board. Archived tickets
 * and runs share one chronological `details` further down, because once work is finished
 * the question is "when did this happen", not "was it a ticket or a run". The same panel
 * body serves the header popover and the docked rail, so the two can never drift.
 */
defineProps<{
  activeTickets: readonly SuperTicket[]
  archivedEntries: readonly ArchivedWorkspaceItem[]
  activeStandaloneRuns: readonly FollowUpRunRecord[]
  runsByTicketId: ReadonlyMap<string, FollowUpRunRecord[]>
  focusedTicketId?: string
  busy?: boolean
  touch?: boolean
  hasMoreRuns?: boolean
  runsLoading?: boolean
  error?: string
  canArchiveTicket: (ticket: SuperTicket) => boolean
  canArchiveRun: () => boolean
  canLocateTicket: (ticketId: string) => boolean
  canLocateRun: (run: FollowUpRunRecord) => boolean
  ticketSessionTo: (ticket: SuperTicket) => RouteLocationRaw | undefined
  referenceTitleFor: (ticket: SuperTicket) => string | undefined
  progressText: (summary: string) => string
  providerName: (id: string) => string
  runStatusLabel: (status?: FollowUpRunRecord["status"]) => string
  formatRunTime: (iso?: string) => string
  evidenceLabelFor: (run: FollowUpRunRecord) => string | undefined
  runSourceLabel: (run: FollowUpRunRecord) => string
  /** `linked` distinguishes a run shown inside its ticket from a standalone run record. */
  runLocateLabel: (run: FollowUpRunRecord, linked: boolean) => string
  runArchiveLabel: (run: FollowUpRunRecord, archive: boolean) => string
  sessionRoute: (sessionId: string) => RouteLocationRaw
  scheduleRoute: (scheduleId: string) => RouteLocationRaw
}>()

const emit = defineEmits<{
  focusTicket: [ticketId: string]
  locateTicket: [ticketId: string]
  archiveTicket: [ticket: SuperTicket]
  locateRun: [messageId: string]
  archiveRun: [run: FollowUpRunRecord]
  loadMoreRuns: []
}>()

const { t } = useI18n()

function runSessionTo(run: FollowUpRunRecord, sessionRoute: (id: string) => RouteLocationRaw) {
  return run.sessionId && run.evidenceAvailability !== "deleted" ? sessionRoute(run.sessionId) : undefined
}
</script>

<template>
  <div class="flex flex-col gap-1" :class="touch && 'workspace-ticket-panel-touch'">
    <section v-if="activeTickets.length" :aria-label="t('superAgent.ticketList')">
      <WorkspaceTicketRow
        v-for="ticket in activeTickets"
        :key="ticket.id"
        :ticket="ticket"
        :touch="touch"
        :busy="busy"
        :focused="focusedTicketId === ticket.id"
        :can-archive="canArchiveTicket(ticket)"
        :can-locate="canLocateTicket(ticket.id)"
        :runs="runsByTicketId.get(ticket.id)"
        :session-to="ticketSessionTo(ticket)"
        :session-route="sessionRoute"
        :reference-title="referenceTitleFor(ticket)"
        :progress-text="progressText"
        @focus="emit('focusTicket', ticket.id)"
        @locate="emit('locateTicket', ticket.id)"
        @archive="emit('archiveTicket', ticket)"
      >
        <template #runs>
          <WorkspaceLinkedRunCard
            v-for="run in runsByTicketId.get(ticket.id)"
            :key="run.id"
            :run="run"
            :touch="touch"
            :status-label="runStatusLabel(run.status)"
            :time-label="formatRunTime(run.finishedAt ?? run.startedAt)"
            :provider-label="run.provider ? providerName(run.provider) : undefined"
            :evidence-label="evidenceLabelFor(run)"
            :locate-label="runLocateLabel(run, true)"
            :can-locate="canLocateRun(run)"
            :session-to="runSessionTo(run, sessionRoute)"
            :schedule-to="run.scheduleId ? scheduleRoute(run.scheduleId) : undefined"
            @locate="run.deliveredMessageId && emit('locateRun', run.deliveredMessageId)"
          />
        </template>
      </WorkspaceTicketRow>
    </section>

    <details v-if="archivedEntries.length" data-archived-list class="mt-1 border-t border-ui-border pt-1">
      <summary
        class="flex cursor-pointer list-none items-center gap-1.5 py-1.5 text-[13px] text-ui-text-muted hover:text-ui-text [&::-webkit-details-marker]:hidden"
        :class="touch && 'min-h-11 py-2'"
      >
        <ChevronRight :size="13" :stroke-width="2" aria-hidden="true" class="panel-chevron shrink-0 text-ui-text-faint ui-motion" />
        {{ t("superAgent.archivedTickets", { count: archivedEntries.length }) }}
      </summary>
      <div class="flex flex-col gap-1 pt-0.5">
        <template v-for="entry in archivedEntries" :key="`${entry.kind}:${entry.id}`">
          <WorkspaceTicketRow
            v-if="entry.kind === 'ticket'"
            :ticket="entry.ticket"
            archived
            :touch="touch"
            :busy="busy"
            :focused="focusedTicketId === entry.ticket.id"
            :can-archive="canArchiveTicket(entry.ticket)"
            :can-locate="canLocateTicket(entry.ticket.id)"
            :runs="runsByTicketId.get(entry.ticket.id)"
            :session-to="ticketSessionTo(entry.ticket)"
            :session-route="sessionRoute"
            :reference-title="referenceTitleFor(entry.ticket)"
            :progress-text="progressText"
            @focus="emit('focusTicket', entry.ticket.id)"
            @locate="emit('locateTicket', entry.ticket.id)"
            @archive="emit('archiveTicket', entry.ticket)"
          >
            <template #runs>
              <WorkspaceLinkedRunCard
                v-for="run in runsByTicketId.get(entry.ticket.id)"
                :key="run.id"
                :run="run"
                :touch="touch"
                :status-label="runStatusLabel(run.status)"
                :time-label="formatRunTime(run.finishedAt ?? run.startedAt)"
                :provider-label="run.provider ? providerName(run.provider) : undefined"
                :evidence-label="evidenceLabelFor(run)"
                :locate-label="runLocateLabel(run, true)"
                :can-locate="canLocateRun(run)"
                :session-to="runSessionTo(run, sessionRoute)"
                :schedule-to="run.scheduleId ? scheduleRoute(run.scheduleId) : undefined"
                @locate="run.deliveredMessageId && emit('locateRun', run.deliveredMessageId)"
              />
            </template>
          </WorkspaceTicketRow>
          <WorkspaceFollowUpRunRow
            v-else
            :run="entry.run"
            archived
            :touch-workspace="touch"
            :busy="busy"
            :can-archive="canArchiveRun()"
            :can-locate="canLocateRun(entry.run)"
            :status-label="runStatusLabel(entry.run.status)"
            :time-label="entry.run.finishedAt || entry.run.startedAt ? formatRunTime(entry.run.finishedAt ?? entry.run.startedAt) : ''"
            :source-label="runSourceLabel(entry.run)"
            :provider-label="entry.run.provider ? providerName(entry.run.provider) : undefined"
            :evidence-label="evidenceLabelFor(entry.run)"
            :locate-label="runLocateLabel(entry.run, false)"
            :archive-label="runArchiveLabel(entry.run, false)"
            :session-to="runSessionTo(entry.run, sessionRoute)"
            :schedule-to="entry.run.scheduleId ? scheduleRoute(entry.run.scheduleId) : undefined"
            @locate="entry.run.deliveredMessageId && emit('locateRun', entry.run.deliveredMessageId)"
            @archive="emit('archiveRun', entry.run)"
          />
        </template>
      </div>
    </details>

    <section
      v-if="activeStandaloneRuns.length || hasMoreRuns"
      data-ticket-runs-section
      :class="(activeTickets.length > 0 || archivedEntries.length > 0) && 'mt-1 border-t border-ui-border pt-2'"
    >
      <h3 v-if="activeStandaloneRuns.length" class="m-0 pb-1 text-[11px] font-medium uppercase tracking-wide text-ui-text-faint">{{ t("superAgent.followUp.runsHeading", { count: activeStandaloneRuns.length }) }}</h3>
      <WorkspaceFollowUpRunRow
        v-for="run in activeStandaloneRuns"
        :key="run.id"
        :run="run"
        :touch-workspace="touch"
        :busy="busy"
        :can-archive="canArchiveRun()"
        :can-locate="canLocateRun(run)"
        :status-label="runStatusLabel(run.status)"
        :time-label="run.finishedAt || run.startedAt ? formatRunTime(run.finishedAt ?? run.startedAt) : ''"
        :source-label="runSourceLabel(run)"
        :provider-label="run.provider ? providerName(run.provider) : undefined"
        :evidence-label="evidenceLabelFor(run)"
        :locate-label="runLocateLabel(run, false)"
        :archive-label="runArchiveLabel(run, true)"
        :session-to="runSessionTo(run, sessionRoute)"
        :schedule-to="run.scheduleId ? scheduleRoute(run.scheduleId) : undefined"
        @locate="run.deliveredMessageId && emit('locateRun', run.deliveredMessageId)"
        @archive="emit('archiveRun', run)"
      />
      <UiButton v-if="hasMoreRuns" type="button" size="sm" class="mt-2" :loading="runsLoading" @click="emit('loadMoreRuns')">{{ t("superAgent.followUp.loadMore") }}</UiButton>
    </section>

    <p v-if="error" role="alert" class="my-1 text-xs text-ui-danger">{{ error }}</p>
  </div>
</template>

<style scoped>
/* The panel is also mounted outside WorkspaceAgentView in a docked rail. */
.workspace-ticket-panel-touch :deep(.workspace-touch-actions :is(a, button)) {
  min-height: 44px;
  min-width: 44px;
}
details[open] > summary .panel-chevron {
  rotate: 90deg;
}
</style>
