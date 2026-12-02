<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { RouterLink, type RouteLocationRaw } from "vue-router"
import { isValidAccentSlot, type SuperTicket } from "@deskfleet/protocol/super-agent"
import { hasTicketStatus } from "../../services/workspace-message-timeline.ts"
import "../../styles/sa-ticket-accents.css"

defineProps<{
  tickets: readonly SuperTicket[]
  providerName: (id: string) => string
  progressText: (summary: string) => string
  detailSummary?: string
  showMultiScope?: boolean
  sessions?: readonly { id: string; title?: string }[]
  sessionRoute?: (id: string) => RouteLocationRaw
  touch?: boolean
}>()
const { t } = useI18n()

function accentSlotOf(ticket: SuperTicket): number | undefined {
  return isValidAccentSlot(ticket.accentSlot) ? ticket.accentSlot : undefined
}

function ticketSummary(ticket: SuperTicket): string | undefined {
  return ticket.summary && ticket.summary !== ticket.scope ? ticket.summary : undefined
}
</script>

<template>
  <template v-if="tickets.length === 1">
    <span v-if="hasTicketStatus(tickets[0]!.status)">{{ t(`superAgent.status.${tickets[0]!.status}`) }}<template v-if="tickets[0]!.provider"> · </template></span><span v-if="tickets[0]!.provider">{{ providerName(tickets[0]!.provider) }}</span>
    <p class="my-1 select-text whitespace-pre-wrap">{{ tickets[0]!.scope }}</p>
    <p v-if="tickets[0]!.latestAcceptance" class="my-1 select-text whitespace-pre-wrap text-sm">{{ t('superAgent.acceptance', { text: tickets[0]!.latestAcceptance }) }}</p>
    <p v-if="detailSummary" class="my-1 select-text whitespace-pre-wrap text-ui-text-muted">{{ progressText(detailSummary) }}</p>
  </template>
  <ul v-else-if="tickets.length > 1" class="m-0 mb-1.5 flex list-none flex-col gap-1.5 p-0">
    <li v-for="linked in tickets" :key="linked.id" class="flex flex-col gap-0.5">
      <div class="flex flex-wrap items-center gap-1.5">
        <span
          :data-sa-ticket-id="linked.id"
          :data-sa-accent-slot="accentSlotOf(linked)"
          :title="linked.title"
          :class="accentSlotOf(linked) !== undefined ? 'sa-ticket-accent sa-ticket-label' : 'font-medium text-ui-text'"
        >{{ linked.title }}</span>
        <span v-if="showMultiScope && (hasTicketStatus(linked.status) || linked.provider)" class="text-ui-text-muted">
          <template v-if="hasTicketStatus(linked.status)">{{ t(`superAgent.status.${linked.status}`) }}<template v-if="linked.provider"> · </template></template><template v-if="linked.provider">{{ providerName(linked.provider) }}</template>
        </span>
      </div>
      <template v-if="showMultiScope">
        <p v-if="linked.scope && linked.scope !== linked.title" class="my-0.5 select-text whitespace-pre-wrap">{{ linked.scope }}</p>
        <p v-if="linked.latestAcceptance" class="my-0.5 select-text whitespace-pre-wrap text-sm">{{ t('superAgent.acceptance', { text: linked.latestAcceptance }) }}</p>
        <p v-if="ticketSummary(linked)" class="my-0.5 select-text whitespace-pre-wrap text-ui-text-muted">{{ progressText(ticketSummary(linked)!) }}</p>
      </template>
    </li>
  </ul>
  <div v-if="sessions?.length && sessionRoute" :class="touch && 'workspace-touch-actions'" class="flex flex-wrap items-center gap-x-3 gap-y-1">
    <RouterLink
      v-for="session in sessions"
      :key="session.id"
      :to="sessionRoute(session.id)"
      data-message-open-session
      class="inline-flex items-center text-ui-accent"
    >{{ session.title ? t('superAgent.openTicketSession', { name: session.title }) : t('superAgent.openSession') }}</RouterLink>
  </div>
</template>
