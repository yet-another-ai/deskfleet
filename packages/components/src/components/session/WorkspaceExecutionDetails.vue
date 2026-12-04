<script setup lang="ts">
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, type RouteLocationRaw } from "vue-router"
import type { FollowUpRunRecord, SuperMessage, SuperTicket } from "@deskfleet/protocol/super-agent"
import { accentSlotOfTicket, correctionSourceOf, evidenceAvailabilityKey, formatRunTime, visibleSessionsFor, type FollowUpMessageRunInfo } from "../../services/workspace-agent-helpers.ts"
import type { WorkspaceRow } from "../../services/workspace-message-timeline.ts"
import UiButton from "../common/UiButton.vue"
import WorkspaceTicketBrief from "./WorkspaceTicketBrief.vue"

const props = defineProps<{
  panelId: string
  row: WorkspaceRow
  runInfo?: FollowUpMessageRunInfo
  activeTickets: readonly SuperTicket[]
  archivedTickets: readonly SuperTicket[]
  byId: ReadonlyMap<string, SuperMessage>
  touch: boolean
  busy: boolean
  supportsLinkMutation: boolean
  supportsCreateTicket: boolean
  providerName: (id: string) => string
  progressText: (summary: string) => string
  sessionRoute: (sessionId: string) => RouteLocationRaw
  scheduleRoute: (scheduleId: string) => RouteLocationRaw
  linkMessage: (messageId: string, ticketIds: string[]) => Promise<boolean>
  correct: (sourceMessageId: string, ticketId: string) => Promise<boolean>
  createTicket: (messageId: string, title: string) => Promise<boolean>
}>()

const { t, locale } = useI18n()

const mode = ref<"none" | "attribute" | "create">("none")
const target = ref("")
const selectedLinkTickets = ref<string[]>([])
const newTicketTitle = ref("")

const canEditLinks = computed(() => {
  const m = props.row.message
  if (!props.supportsLinkMutation || m.command || m.state === "transferred" || m.state === "stopped" || m.state === "routing") return false
  return props.activeTickets.length > 0 || props.row.ticketIds.length > 0
})
const canCreate = computed(() => {
  const m = props.row.message
  return props.supportsCreateTicket && !m.command && m.state !== "transferred" && m.state !== "stopped" && m.state !== "routing"
})
const original = computed(() => correctionSourceOf(props.row.message, props.byId))
const correctionChoices = computed(() => props.activeTickets.filter(ticket => ticket.id !== original.value?.ticketId))
const canCorrect = computed(() => !!original.value && !original.value.command && correctionChoices.value.length > 0)
const sessions = computed(() => visibleSessionsFor(props.row.sessions, props.runInfo))
const linkableTickets = computed<SuperTicket[]>(() => {
  const current = new Set(props.row.ticketIds)
  return [...props.activeTickets, ...props.archivedTickets.filter(item => current.has(item.id))]
})

function openAttributionEditor() {
  mode.value = "attribute"
  target.value = ""
  selectedLinkTickets.value = [...props.row.ticketIds]
}
function openCreateForm() {
  mode.value = "create"
  const m = props.row.message
  const source = m.role === "assistant" && m.sourceMessageId ? props.byId.get(m.sourceMessageId) : undefined
  newTicketTitle.value = (source?.text || m.text || "").trim().replace(/\s+/gu, " ").slice(0, 48)
}

// Auto-open the inline editor when inspecting a pure unattributed message.
const pureUnattributed = props.row.linkedTickets.length === 0
  && !props.runInfo
  && sessions.value.length === 0
  && !(props.row.message.reason && props.row.message.state !== "failed" && props.row.message.state !== "uncertain")
if (pureUnattributed) {
  if (canEditLinks.value || canCorrect.value) openAttributionEditor()
  else if (canCreate.value) openCreateForm()
}

function toggleLink(ticketId: string) {
  selectedLinkTickets.value = selectedLinkTickets.value.includes(ticketId)
    ? selectedLinkTickets.value.filter(id => id !== ticketId)
    : [...selectedLinkTickets.value, ticketId]
}
async function applyLinkEdit() {
  await props.linkMessage(props.row.message.id, [...selectedLinkTickets.value])
}
async function clearLinkEdit() {
  if (await props.linkMessage(props.row.message.id, [])) selectedLinkTickets.value = []
}
async function applyCorrection() {
  if (original.value && target.value && await props.correct(original.value.id, target.value)) mode.value = "none"
}
async function applyCreateTicket() {
  const title = newTicketTitle.value.trim()
  if (title) await props.createTicket(props.row.message.id, title)
}
const runStatusLabel = (status?: FollowUpRunRecord["status"]) => (status ? t(`superAgent.followUp.runStatus.${status}`) : "")
const evidenceAvailabilityLabel = (availability: FollowUpRunRecord["evidenceAvailability"]) => t(evidenceAvailabilityKey(availability))
</script>

<template>
  <div :id="panelId" data-execution-details class="mb-2 rounded-lg border border-ui-border px-3 py-2 text-xs">
    <template v-if="runInfo">
      <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-text-muted">
        <span v-if="runInfo.provider" class="font-medium text-ui-text">{{ providerName(runInfo.provider) }}</span>
        <span v-if="runInfo.status"><template v-if="runInfo.provider"> · </template>{{ runStatusLabel(runInfo.status) }}</span>
        <span v-if="runInfo.sourceTitle"> · {{ t(runInfo.sourceKind === 'schedule' ? 'superAgent.followUp.fromSchedule' : 'superAgent.followUp.fromSession', { title: runInfo.sourceTitle }) }}</span>
        <time v-if="runInfo.timestamp" :datetime="runInfo.timestamp"> · {{ formatRunTime(runInfo.timestamp, locale) }}</time>
      </div>
      <p v-if="row.ticket?.scope" class="my-1 select-text whitespace-pre-wrap text-ui-text-muted">{{ row.ticket.scope }}</p>
      <p v-if="runInfo.detail" data-execution-detail-body class="my-1.5 select-text whitespace-pre-wrap text-ui-text">{{ runInfo.detail }}</p>
      <p v-else-if="runInfo.error" data-execution-detail-body class="my-1.5 select-text whitespace-pre-wrap text-ui-danger">{{ runInfo.error }}</p>
      <p v-if="runInfo.evidenceAvailability !== 'available'" class="my-1 text-[11px] text-ui-text-faint">{{ evidenceAvailabilityLabel(runInfo.evidenceAvailability) }}</p>
    </template>
    <WorkspaceTicketBrief v-else-if="row.linkedTickets.length" :tickets="row.linkedTickets" :provider-name="providerName" :progress-text="progressText" :detail-summary="row.detailSummary" />
    <p v-if="row.message.reason && row.message.state !== 'failed' && row.message.state !== 'uncertain'" class="my-1 select-text whitespace-pre-wrap text-ui-text-muted">{{ row.message.reason }}</p>
    <div :class="touch && 'workspace-touch-actions'" class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <RouterLink v-for="session in sessions" :key="session.id" :to="sessionRoute(session.id)" data-message-open-session class="inline-flex items-center text-ui-accent">{{ session.title ? t('superAgent.openTicketSession', { name: session.title }) : t('superAgent.openSession') }}</RouterLink>
      <RouterLink v-if="runInfo?.scheduleId" :to="scheduleRoute(runInfo.scheduleId)" data-message-open-schedule class="inline-flex items-center text-ui-accent">{{ t('superAgent.followUp.openSchedule') }}</RouterLink>
      <button v-if="row.linkedTickets.length > 0 && (canEditLinks || canCorrect) && mode !== 'attribute'" type="button" data-message-edit-attribution class="text-ui-accent" @click="openAttributionEditor">{{ t('superAgent.correct') }}</button>
      <button v-else-if="row.linkedTickets.length === 0 && (canEditLinks || canCorrect) && mode !== 'attribute'" type="button" data-message-link-ticket class="text-ui-accent" @click="openAttributionEditor">{{ t('superAgent.linkToTicket') }}</button>
      <button v-if="canCreate && mode !== 'create'" type="button" data-message-create-ticket class="text-ui-accent" @click="openCreateForm">{{ t('superAgent.createTicket') }}</button>
    </div>
    <form v-if="mode === 'attribute' && canEditLinks" data-link-tickets-form class="mt-2 flex flex-col gap-2" @submit.prevent="applyLinkEdit">
      <div v-if="linkableTickets.length" class="flex flex-col gap-1">
        <label v-for="item in linkableTickets" :key="item.id" class="flex cursor-pointer items-center gap-2 text-xs text-ui-text">
          <input type="checkbox" :value="item.id" :checked="selectedLinkTickets.includes(item.id)" :data-link-ticket-option="item.id" @change="toggleLink(item.id)" />
          <span :data-sa-accent-slot="accentSlotOfTicket(item)" class="truncate" :class="accentSlotOfTicket(item) !== undefined ? 'sa-ticket-accent sa-ticket-label' : undefined">{{ item.title }}</span>
        </label>
      </div>
      <p v-else class="m-0 text-ui-text-muted">{{ t('superAgent.noTicketsAvailable') }}</p>
      <div class="flex flex-wrap items-center gap-2">
        <UiButton v-if="linkableTickets.length" type="submit" size="sm" data-link-tickets-apply :disabled="busy">{{ t('superAgent.apply') }}</UiButton>
        <UiButton v-if="row.linkedTickets.length > 0" type="button" variant="ghost" size="sm" data-link-tickets-clear :disabled="busy" @click="clearLinkEdit">{{ t('superAgent.clearAttribution') }}</UiButton>
        <UiButton type="button" variant="ghost" size="sm" @click="mode = 'none'">{{ t('catalog.cancel') }}</UiButton>
      </div>
    </form>
    <form v-else-if="mode === 'attribute'" class="mt-2 flex flex-wrap gap-2" @submit.prevent="applyCorrection">
      <select v-model="target" :aria-label="t('superAgent.targetTicket')" class="max-w-full rounded border border-ui-border bg-ui-canvas p-1 text-sm">
        <option value="" disabled>{{ t('superAgent.targetTicket') }}</option>
        <option v-for="item in correctionChoices" :key="item.id" :value="item.id">{{ item.title }}</option>
      </select>
      <UiButton type="submit" size="sm" :disabled="!target || busy">{{ t('superAgent.apply') }}</UiButton>
      <UiButton variant="ghost" size="sm" @click="mode = 'none'">{{ t('catalog.cancel') }}</UiButton>
    </form>
    <form v-if="mode === 'create'" data-create-ticket-form class="mt-2 flex flex-wrap items-center gap-2" @submit.prevent="applyCreateTicket">
      <input v-model="newTicketTitle" type="text" maxlength="200" data-create-ticket-title :aria-label="t('superAgent.createTicketTitle')" :placeholder="t('superAgent.createTicketPlaceholder')" class="min-w-44 flex-1 rounded border border-ui-border bg-ui-canvas px-2 py-1 text-xs text-ui-text" />
      <UiButton type="submit" size="sm" data-create-ticket-submit :disabled="!newTicketTitle.trim() || busy">{{ t('superAgent.createTicket') }}</UiButton>
      <UiButton type="button" variant="ghost" size="sm" @click="mode = 'none'">{{ t('catalog.cancel') }}</UiButton>
    </form>
  </div>
</template>
