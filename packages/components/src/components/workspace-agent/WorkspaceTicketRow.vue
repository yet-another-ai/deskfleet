<script setup lang="ts">
import { Archive, ArchiveRestore, ChevronRight, Copy, ExternalLink, Focus, MapPin } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, useRouter, type RouteLocationRaw } from "vue-router"
import { hasTicketStatus } from "../../services/workspace-message-timeline.ts"
import { isValidAccentSlot, type FollowUpRunRecord, type SuperTicket } from "@deskfleet/protocol/super-agent"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import WorkspaceTicketStatus from "./WorkspaceTicketStatus.vue"
import "../../styles/sa-ticket-accents.css"

/**
 * One ticket in the orchestrator's work list.
 *
 * The row leads with the accent-coloured title and its status so a column of tickets can
 * be read top-to-bottom at a glance; everything else (scope, acceptance, progress, linked
 * runs) stays folded inside the `details` until asked for. Row actions are always present
 * rather than hover-revealed, kept quiet with muted colour, so they are never invisible
 * click targets for pointer or assistive-technology users.
 */
const props = defineProps<{
  ticket: SuperTicket
  archived?: boolean
  touch?: boolean
  busy?: boolean
  focused?: boolean
  canArchive?: boolean
  canLocate?: boolean
  /** Linked follow-up runs rendered under the ticket body. */
  runs?: readonly FollowUpRunRecord[]
  sessionRoute: (sessionId: string) => RouteLocationRaw
  sessionTo?: RouteLocationRaw
  /** Pre-resolved reference ticket title, when this ticket builds on another. */
  referenceTitle?: string
  progressText: (summary: string) => string
}>()

const emit = defineEmits<{ focus: []; locate: []; archive: [] }>()
const { t } = useI18n()
const router = useRouter()

const accentSlot = computed(() => isValidAccentSlot(props.ticket.accentSlot) ? props.ticket.accentSlot : undefined)
const archiving = computed(() => props.ticket.archiveState === "archiving")
const showStatus = computed(() => !props.ticket.archiveState && hasTicketStatus(props.ticket.status))
const progress = computed(() => {
  const summary = props.ticket.summary
  return summary && summary !== props.ticket.scope ? props.progressText(summary) : undefined
})
</script>

<template>
  <UiContextMenu :label="ticket.title" menu-class="w-48">
    <div
      :data-archived-item="archived ? 'ticket' : undefined"
      :data-archived-ticket="archived ? ticket.id : undefined"
      :data-ticket-row="ticket.id"
      class="group/ticket squircle-lg -mx-1 px-1 ui-motion hover:bg-ui-hover/50"
      :class="focused && 'bg-ui-accent/8 hover:bg-ui-accent/12'"
    >
    <div class="flex items-start gap-1">
      <details class="min-w-0 flex-1 break-words py-1.5">
        <summary
          class="flex cursor-pointer list-none items-start gap-1.5 [&::-webkit-details-marker]:hidden"
          :class="touch && 'min-h-11 py-1'"
        >
          <ChevronRight
            :size="13"
            :stroke-width="2"
            aria-hidden="true"
            class="mt-[3px] shrink-0 text-ui-text-faint ui-motion [details[open]>summary_&]:rotate-90"
          />
          <span class="min-w-0 flex-1">
            <span
              data-sa-ticket-menu-title
              :data-sa-ticket-id="ticket.id"
              :data-sa-accent-slot="accentSlot"
              class="text-sm"
              :class="accentSlot !== undefined ? 'sa-ticket-accent sa-ticket-label' : 'font-medium text-ui-text'"
            >{{ ticket.title }}</span>
          </span>
          <WorkspaceTicketStatus
            v-if="showStatus || archiving"
            :status="ticket.status"
            :archiving="archiving"
            class="mt-px"
          />
        </summary>

        <div class="mt-1 flex flex-col gap-1.5 pl-[18px]">
          <p v-if="ticket.scope" class="m-0 select-text whitespace-pre-wrap text-[13px] leading-relaxed text-ui-text">{{ ticket.scope }}</p>
          <p v-if="ticket.latestAcceptance" class="m-0 select-text whitespace-pre-wrap text-[13px] leading-relaxed text-ui-text-muted">{{ t("superAgent.acceptance", { text: ticket.latestAcceptance }) }}</p>
          <p v-if="progress" class="m-0 select-text whitespace-pre-wrap text-[13px] leading-relaxed text-ui-text-muted">{{ progress }}</p>
          <ul v-if="ticket.objective" class="m-0 list-disc space-y-1 pl-4 text-[13px] leading-relaxed" :class="touch && 'workspace-touch-actions'">
            <li v-for="assignment in ticket.objective.assignments" :key="assignment.key" class="break-words">
              <RouterLink v-if="assignment.sessionId" :to="sessionRoute(assignment.sessionId)" class="inline-flex items-center text-ui-accent hover:underline">{{ assignment.title }}</RouterLink>
              <span v-else>{{ assignment.title }}</span>
              <span class="text-ui-text-muted"> · {{ t(`superAgent.assignmentStatus.${assignment.state}`) }}</span>
              <p v-if="assignment.evidence" class="my-0.5 select-text">{{ assignment.evidence.artifact }} · {{ assignment.evidence.conclusion }}</p>
              <p v-else-if="assignment.reason" class="my-0.5 select-text">{{ assignment.reason }}</p>
            </li>
          </ul>
          <p v-if="referenceTitle" class="m-0 text-xs text-ui-text-faint">{{ t("superAgent.reference", { name: referenceTitle }) }}</p>

          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ui-accent" :class="touch && 'workspace-touch-actions'">
            <RouterLink v-if="sessionTo" :to="sessionTo" class="inline-flex items-center no-underline hover:underline">{{ t("superAgent.openSession") }}</RouterLink>
            <button v-if="canArchive" type="button" :disabled="busy" class="hover:underline disabled:op-50" @click="emit('archive')">{{ t(ticket.archiveState === "archived" ? "superAgent.restoreTicket" : "superAgent.archiveTicket") }}</button>
            <span v-else-if="ticket.archiveState && ticket.sessionId && !ticket.workerContext" class="text-ui-text-muted">{{ t("superAgent.workerUnavailable") }}</span>
          </div>

          <div v-if="runs?.length" data-ticket-linked-runs class="mt-0.5 flex flex-col gap-1 border-t border-ui-border pt-2">
            <span class="text-[11px] font-medium text-ui-text-faint">{{ t("superAgent.followUp.linkedRuns") }}</span>
            <slot name="runs" />
          </div>
        </div>
      </details>

      <div class="mt-1 flex shrink-0 items-center text-ui-text-faint">
        <UiButton
          variant="ghost"
          size="icon"
          data-ticket-focus
          :data-ticket-focus-id="ticket.id"
          :aria-pressed="focused"
          :class="[touch && 'min-h-11 min-w-11', focused ? 'text-ui-accent' : 'group-hover/ticket:text-ui-text-muted']"
          :label="focused ? t('superAgent.exitFocusTicket', { name: ticket.title }) : t('superAgent.focusTicket', { name: ticket.title })"
          @click="emit('focus')"
        >
          <Focus :size="15" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
        <UiButton
          variant="ghost"
          size="icon"
          :class="[touch && 'min-h-11 min-w-11', 'group-hover/ticket:text-ui-text-muted']"
          :label="t('superAgent.locateTicketMessage', { name: ticket.title })"
          :disabled="!canLocate"
          @click="emit('locate')"
        >
          <MapPin :size="15" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
        <UiButton
          v-if="!archived && canArchive"
          variant="ghost"
          size="icon"
          :class="[touch && 'min-h-11 min-w-11', 'group-hover/ticket:text-ui-text-muted']"
          :label="`${t('superAgent.archiveTicket')} · ${ticket.title}`"
          :disabled="busy"
          @click="emit('archive')"
        >
          <Archive :size="15" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
      </div>
    </div>
    </div>
    <template #menu>
      <UiMenuItem :icon="Focus" data-ticket-action="focus" @select="emit('focus')">{{ t(focused ? "superAgent.showAll" : "contextMenu.focusTicket") }}</UiMenuItem>
      <UiMenuItem :icon="MapPin" :disabled="!canLocate" data-ticket-action="locate" @select="emit('locate')">{{ t("contextMenu.locateTicketMessage") }}</UiMenuItem>
      <UiMenuItem v-if="sessionTo" :icon="ExternalLink" data-ticket-action="open-session" @select="router.push(sessionTo)">{{ t("superAgent.openSession") }}</UiMenuItem>
      <UiMenuItem :icon="Copy" data-ticket-action="copy-title" @select="copyClipboardText(ticket.title)">{{ t("contextMenu.copyTitle") }}</UiMenuItem>
      <template v-if="canArchive">
        <UiMenuSeparator />
        <UiMenuItem :icon="ticket.archiveState === 'archived' ? ArchiveRestore : Archive" :disabled="busy" data-ticket-action="archive" @select="emit('archive')">{{ t(ticket.archiveState === "archived" ? "superAgent.restoreTicket" : "superAgent.archiveTicket") }}</UiMenuItem>
      </template>
    </template>
  </UiContextMenu>
</template>
