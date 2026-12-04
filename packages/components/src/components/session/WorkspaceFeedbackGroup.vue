<script setup lang="ts">
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, type RouteLocationRaw } from "vue-router"
import type { SuperFeedbackItem, SuperMessage, SuperTicket } from "@deskfleet/protocol/super-agent"
import { accentSlotOfTicket, attributedTicketsForFeedbackItem, singleAccentSlotFor } from "../../services/workspace-agent-helpers.ts"
import type { WorkspaceReplyProgress as ReplyProgress, WorkspaceRow } from "../../services/workspace-message-timeline.ts"
import AgentContent from "./AgentContent.vue"
import AgentMessageActions from "./AgentMessageActions.vue"
import WorkspaceProgressDetails from "./WorkspaceProgressDetails.vue"
import WorkspaceReplyProgress from "./WorkspaceReplyProgress.vue"
import WorkspaceStoppedActions from "./WorkspaceStoppedActions.vue"
import WorkspaceTicketBrief from "./WorkspaceTicketBrief.vue"
import WorkspaceTicketToggle from "./WorkspaceTicketToggle.vue"

const props = defineProps<{
  row: WorkspaceRow
  foldedTurnId?: string
  assistantDisplayName: string
  feedback?: WorkspaceRow["feedback"]
  progress?: ReplyProgress
  tickets: Map<string, SuperTicket>
  activeProgressSources: ReadonlySet<string>
  locatedMessage?: string
  details?: string
  detailsPanelId: (key: string) => string
  providerName: (id: string) => string
  progressText: (summary: string) => string
  touch: boolean
  supportsStop: boolean
  stopDisabled: boolean
  stopUnreachable: boolean
  sending: boolean
  stoppedActionSourceId?: string
  onLoadProcess: (sourceMessageId: string, append?: boolean) => Promise<void>
  sessionRoute: (sessionId: string) => RouteLocationRaw
}>()

const emit = defineEmits<{
  quote: [message: Pick<SuperMessage, "id">]
  stop: [progress: ReplyProgress, ticketId?: string]
  reEdit: [sourceMessageId: string]
  fold: [sourceMessageId: string]
  toggleDetails: [key: string]
}>()

const { t } = useI18n()
const detailKey = (itemId: string) => `feedback:${itemId}`
const detailSummary = (ticket?: SuperTicket) => (ticket?.summary && ticket.summary !== ticket.scope ? ticket.summary : undefined)

function itemTickets(item: SuperFeedbackItem): SuperTicket[] {
  if (item.kind === "ack") return attributedTicketsForFeedbackItem(item, props.row.linkedTickets, props.tickets)
  const owned = item.ticketId ? props.tickets.get(item.ticketId) : undefined
  return owned ? [owned] : []
}

function itemSessions(item: SuperFeedbackItem, list: readonly SuperTicket[]) {
  const links = new Map<string, string | undefined>()
  if (item.kind !== "milestone" && item.sessionId) links.set(item.sessionId, undefined)
  if (list.length === 1) {
    const sid = list[0]!.sessionId
    if (sid && !(item.kind === "milestone" && item.sessionId === sid)) links.set(sid, undefined)
  } else {
    for (const linked of list) {
      if (linked.sessionId && !(item.kind === "milestone" && item.sessionId === linked.sessionId)) links.set(linked.sessionId, linked.title)
    }
  }
  return [...links].map(([id, title]) => ({ id, title }))
}

interface FeedbackCard {
  kind: "ack" | "milestone" | "finalPreview"
  item: SuperFeedbackItem
  tickets: SuperTicket[]
}

const cards = computed<FeedbackCard[]>(() => {
  const list: FeedbackCard[] = []
  if (props.feedback?.ack) list.push({ kind: "ack", item: props.feedback.ack, tickets: itemTickets(props.feedback.ack) })
  for (const item of props.feedback?.milestones ?? []) list.push({ kind: "milestone", item, tickets: itemTickets(item) })
  for (const item of props.feedback?.finalPreviews ?? []) list.push({ kind: "finalPreview", item, tickets: itemTickets(item) })
  return list
})

const groupAccentSlot = computed<number | undefined>(() => {
  const ids = new Set<string>()
  for (const step of props.progress?.steps ?? []) if (step.ticketId) ids.add(step.ticketId)
  for (const { item } of cards.value) {
    for (const ticket of attributedTicketsForFeedbackItem(item, props.row.linkedTickets, props.tickets)) ids.add(ticket.id)
  }
  if (ids.size === 0) return singleAccentSlotFor(props.row.linkedTickets)
  if (ids.size !== 1) return undefined
  const [ticketId] = ids
  return accentSlotOfTicket(props.tickets.get(ticketId!))
})
</script>

<template>
  <li
    :data-feedback-group-for="row.message.id"
    :data-folded-history-member="foldedTurnId"
    :data-outline-source="row.message.id"
    :aria-label="assistantDisplayName"
    class="mr-auto flex min-w-0 max-w-full flex-col gap-2"
    :class="[{ 'workspace-touch-actions': touch }, foldedTurnId && 'border-l-2 border-ui-border/70 pl-3 opacity-90']"
  >
    <div v-if="progress || cards.length" class="flex items-center gap-1 text-xs text-ui-text-muted">
      <span v-if="groupAccentSlot !== undefined" data-sa-role-dot :data-sa-accent-slot="groupAccentSlot" aria-hidden="true" class="sa-ticket-accent sa-ticket-dot">·</span>
      <span data-sa-role-name>{{ assistantDisplayName }}</span>
    </div>
    <div
      v-for="{ kind, item, tickets: cardTickets } in cards"
      :key="item.itemId"
      :data-feedback-ack="kind === 'ack' ? item.itemId : undefined"
      :data-feedback-milestone="kind === 'milestone' ? item.itemId : undefined"
      :data-feedback-final-preview="kind === 'finalPreview' ? item.itemId : undefined"
      :data-conversation-located="kind !== 'finalPreview' && locatedMessage === item.itemId || undefined"
      :data-feedback-status="kind !== 'ack' ? item.status : undefined"
      class="flex min-w-0 max-w-full flex-col items-start gap-1.5"
      :class="[kind !== 'finalPreview' && 'group scroll-mt-6', kind === 'milestone' && 'border-l-2 border-ui-border pl-3']"
    >
      <div v-if="kind === 'milestone'" class="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs text-ui-text-muted">
        <span>{{ t("superAgent.feedback.milestone") }}</span>
        <WorkspaceTicketToggle v-if="cardTickets.length" :tickets="cardTickets" :expanded="details === detailKey(item.itemId)" :controls-id="detailsPanelId(detailKey(item.itemId))" :touch="touch" @toggle="emit('toggleDetails', detailKey(item.itemId))" />
        <RouterLink v-if="item.sessionId" :to="sessionRoute(item.sessionId)" class="text-ui-accent no-underline hover:underline">{{ t("superAgent.openSession") }}</RouterLink>
      </div>
      <WorkspaceTicketToggle v-else-if="cardTickets.length" class="text-xs" :tickets="cardTickets" :expanded="details === detailKey(item.itemId)" :controls-id="detailsPanelId(detailKey(item.itemId))" :touch="touch" @toggle="emit('toggleDetails', detailKey(item.itemId))" />
      <div v-if="cardTickets.length && details === detailKey(item.itemId)" :id="detailsPanelId(detailKey(item.itemId))" data-execution-details class="mb-0.5 max-w-full rounded-lg border border-ui-border px-3 py-2 text-xs">
        <WorkspaceTicketBrief :tickets="cardTickets" :provider-name="providerName" :progress-text="progressText" :detail-summary="detailSummary(cardTickets[0])" :sessions="itemSessions(item, cardTickets)" :session-route="sessionRoute" :touch="touch" :show-multi-scope="kind === 'ack'" />
      </div>
      <AgentContent class="max-w-full" :content="[{ type: 'text', text: item.text }]" markdown :final="item.status !== 'streaming'" />
      <p v-if="kind === 'milestone' && item.status === 'aborted'" data-milestone-aborted role="status" class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.feedback.draftAborted") }}</p>
      <p v-if="kind === 'finalPreview' && item.status === 'aborted'" data-draft-aborted role="status" class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.feedback.draftAborted") }}</p>
      <p v-if="kind === 'finalPreview' && item.truncated" data-excerpt-notice class="m-0 text-xs text-ui-text-muted">{{ t("superAgent.feedback.excerptNotice") }}</p>
      <RouterLink v-if="kind === 'finalPreview' && (item.truncated || item.status === 'aborted') && item.sessionId" :to="sessionRoute(item.sessionId)" class="text-xs text-ui-accent no-underline hover:underline">{{ t("superAgent.openSession") }}</RouterLink>
      <AgentMessageActions v-if="kind !== 'finalPreview'" :text="item.text" :always-visible="touch" can-quote @quote="emit('quote', { id: item.itemId })" />
    </div>
    <div v-if="progress" class="flex flex-wrap items-start gap-x-3 gap-y-1">
      <WorkspaceReplyProgress :progress="progress" :supports-stop="supportsStop" :disabled="stopDisabled" :unreachable="stopUnreachable" :feedback="feedback" :tickets="tickets" :fallback-tickets="row.linkedTickets" :touch="touch" :on-load-process="onLoadProcess" @stop="(prog, tid) => emit('stop', prog, tid)" />
      <WorkspaceStoppedActions v-if="!foldedTurnId && stoppedActionSourceId" :source-message-id="row.message.id" :touch="touch" :re-edit-disabled="sending" @re-edit="emit('reEdit', row.message.id)" @fold="emit('fold', row.message.id)" />
    </div>
    <WorkspaceProgressDetails v-else-if="feedback?.hasProcess && !activeProgressSources.has(row.message.id)" :feedback="feedback" :active="false" :tickets="tickets" :touch="touch" :on-load="onLoadProcess" />
  </li>
</template>
