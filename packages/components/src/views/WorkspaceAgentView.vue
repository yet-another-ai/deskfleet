<script setup lang="ts">
import { ArrowRight, ChevronRight, ClipboardList, CornerUpLeft, ExternalLink, Folder, MessagesSquare, X } from "@lucide/vue"
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from "reka-ui"
import { useMediaQuery, useOnline, useTimeoutFn } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, ref, useId, useTemplateRef, watch, type FunctionalComponent } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, useRouter } from "vue-router"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { isValidAccentSlot, resolveRoomTicketAccentSlots, type FollowUpRunRecord, type SuperFeedbackItem, type SuperMessage, type SuperTicket, type SuperWorkerRequest, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import ConfirmDialog from "../components/common/ConfirmDialog.vue"
import ResourcePath from "../components/chrome/ResourcePath.vue"
import SpringSurface from "../components/common/SpringSurface.ts"
import AgentOutline from "../components/session/AgentOutline.vue"
import SessionConversationPane from "../components/session/SessionConversationPane.vue"
import SessionHeader from "../components/session/SessionHeader.vue"
import UiButton from "../components/common/UiButton.vue"
import UiDialog from "../components/common/UiDialog.vue"
import ProjectModelMenu from "../components/composer/ProjectModelMenu.vue"
import SessionComposer from "../components/composer/SessionComposer.vue"
import WorkspaceArchivedSegment from "../components/session/WorkspaceArchivedSegment.vue"
import WorkspaceExecutionDetails from "../components/session/WorkspaceExecutionDetails.vue"
import WorkspaceFeedbackGroup from "../components/session/WorkspaceFeedbackGroup.vue"
import WorkspaceMessage from "../components/session/WorkspaceMessage.vue"
import WorkspaceMessageQuote from "../components/session/WorkspaceMessageQuote.vue"
import WorkspaceReEditBanner from "../components/session/WorkspaceReEditBanner.vue"
import WorkspaceReplyProgress from "../components/session/WorkspaceReplyProgress.vue"
import WorkspaceStoppedActions from "../components/session/WorkspaceStoppedActions.vue"
import WorkspaceTicketToggle from "../components/session/WorkspaceTicketToggle.vue"
import WorkspaceWorkerRequest from "../components/session/WorkspaceWorkerRequest.vue"
import WorkspaceTicketPanel from "../components/workspace-agent/WorkspaceTicketPanel.vue"
import "../styles/sa-ticket-accents.css"
import { useFileTarget, useTranscriptFileTarget } from "../composables/useFileTarget.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { useOpenInNewWindow } from "../composables/useOpenInNewWindow.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useConnectionResume } from "../composables/useConnectionResume.ts"
import { useWorkspaceAgentDisplayName } from "../composables/useWorkspaceAgentDisplayName.ts"
import { useWorkspaceAgentSummary } from "../composables/useWorkspaceAgentSummary.ts"
import { useWorkspaceConversation } from "../composables/useWorkspaceConversation.ts"
import { useWorkspaceFollowUpRuns } from "../composables/useWorkspaceFollowUpRuns.ts"
import { useWorkspaceReadTracking } from "../composables/useWorkspaceReadTracking.ts"
import { accentSlotOfTicket, attributedTicketsForFeedbackItem, correctionSourceOf, singleAccentSlotFor, visibleSessionsFor, type FollowUpMessageRunInfo } from "../services/workspace-agent-helpers.ts"
import { sortArchivedWorkspaceItems } from "../services/workspace-archived-items.ts"
import { buildWorkspaceTranscript, filterFeedbackForFocusedTicket, filterProgressForFocusedTicket, filterWorkspaceRowsByTicket, indexWorkspaceTranscriptLocateTargets, missingWorker, previousUserMessageId, resolveWorkspaceStoppedTurns, stoppableSteps, workspaceMessageRows, type ArchivedSegmentEntry, type InnerTranscriptEntry, type WorkspaceLocateTarget, type WorkspaceReplyProgress as ReplyProgress, type WorkspaceRow } from "../services/workspace-message-timeline.ts"
import { workspaceAgentRoute, workspaceSessionRoute } from "../services/workspace-agent-navigation.ts"
import { previewKindFromMime, previewKindFromUri } from "../services/preview.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useConversationReadingStore } from "../stores/conversation-reading.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useProvidersStore } from "../stores/providers.ts"
import type { TranscriptEntry } from "../services/agent-conversation.ts"

const props = defineProps<{ api: NonNullable<DeskfleetDesktopApi["superAgent"]>; workspaceId: SuperWorkspaceId }>()
const router = useRouter()
const account = useAccountSession()
const fleet = useFleetStore()
const newWindow = useOpenInNewWindow()
const agents = useAgentSessionsStore()
const providers = useProvidersStore()
const client = usePlatformClient()
const layout = useLayoutStore()
const coarsePointer = useMediaQuery("(pointer: coarse)")
const saSummaryStore = useWorkspaceAgentSummary()
const touchWorkspace = computed(() => layout.compact || coarsePointer.value || !!(client.mobile && client.remoteWorkspaceAgent))
const { t } = useI18n()
const { displayName: assistantDisplayName } = useWorkspaceAgentDisplayName(() => t("superAgent.role.assistant"))
const workspaceName = (id: string) => fleet.findWorkspace(id)?.workspace.name ?? t("superAgent.workspace")
const conversationName = (id: SuperWorkspaceId) => id === null ? t("superAgent.defaultWorkspace") : workspaceName(id)
const name = computed(() => conversationName(props.workspaceId))
const goToProject = (id: string) => { void router.push(workspaceAgentRoute(fleet.targetId, id, account?.teamId.value)) }
const project = computed(() => props.workspaceId ? fleet.findWorkspace(props.workspaceId) : undefined)
const location = computed(() => {
  if (project.value) return project.value
  const machine = fleet.findMachine(fleet.targetId)
  return machine ? { machine } : null
})
const machineTarget = useFileTarget(() => location.value?.machine.id)
const resourceTarget = useTranscriptFileTarget(() => machineTarget.value, () => props.workspaceId)
const deviceOnline = useOnline()
const machinePresence = computed(() => account?.machines.value.find(item => item.id === fleet.targetId))
const offlineMachine = computed(() => {
  if (deviceOnline.value === false) return machinePresence.value ?? location.value?.machine ?? { id: fleet.targetId, name: fleet.localDesktopTarget.name, online: false }
  if (account) {
    const machine = machinePresence.value
    if (machine?.online === false || account.connected?.value === false) return machine ?? location.value?.machine ?? { id: fleet.targetId, name: fleet.localDesktopTarget.name, online: false }
    return undefined
  }
  if (fleet.localDesktopTarget.online === false && (fleet.localDesktopTarget.error !== undefined || fleet.catalogError !== null)) {
    return location.value?.machine ?? { id: fleet.targetId, name: fleet.localDesktopTarget.name, online: false }
  }
  return undefined
})
const { snapshot, draft, attachments, mentions, missingAttachments, discardMissing, error, sending, saving, refresh, canRefresh, commandMenu, canSendPlain, send, retry, correct, linkMessage, createTicket, saveSettings, stop, localStops, archiveTicket, archiveFollowUpRun, feedbackMap, loadProcess, hasExistingDraft, reEdit, hasStashedDraft, isReEditModified, beginReEdit, hydrateReEditImagePreview, cancelReEdit, manuallyFoldedIds, foldStoppedTurn, unfoldStoppedTurn } = useWorkspaceConversation(
  props.api,
  props.workspaceId,
  goToProject,
  () => !!offlineMachine.value,
  value => {
    saSummaryStore.observeSnapshot(fleet.targetId, value)
    if (value.sessionArchiveStates) { agents.reconcileArchiveStates(value.sessionArchiveStates); return }
    const authoritative = saSummaryStore.machineState(fleet.targetId)?.sessionArchiveStates
    let needsReconcile = false
    for (const ticket of value.tickets) {
      if (!ticket.sessionId || !ticket.archiveState) continue
      const known = authoritative?.[ticket.sessionId]
      if (known) agents.applyArchiveState(ticket.sessionId, known.archiveState, known.lastEventSeq)
      else if (agents.sessions[ticket.sessionId]?.archiveState !== ticket.archiveState) needsReconcile = true
    }
    if (needsReconcile) void agents.reconcileSessionList()
  },
)
useConnectionResume(() => { if (!offlineMachine.value) void refresh() })
const workers = computed(() => snapshot.value?.workerProviders ?? providers.providers)
const providerName = (id: string) => workers.value.find(provider => provider.id === id)?.name ?? id
const progressText = (summary: string) => summary
const messages = computed(() => snapshot.value?.messages ?? [])
const resolvedTicketList = computed<SuperTicket[]>(() => {
  const raw = snapshot.value?.tickets ?? []
  if (!raw.length || raw.every(ticket => isValidAccentSlot(ticket.accentSlot))) return raw
  const resolvedSlots = resolveRoomTicketAccentSlots(raw)
  return raw.map(ticket => {
    if (isValidAccentSlot(ticket.accentSlot)) return ticket
    const slot = resolvedSlots.get(ticket.id)
    return slot === undefined ? ticket : { ...ticket, accentSlot: slot }
  })
})
const tickets = computed(() => new Map(resolvedTicketList.value.map(ticket => [ticket.id, ticket])))
const activeTickets = computed(() => resolvedTicketList.value.filter(ticket => !ticket.archiveState))
const archivedTickets = computed(() => resolvedTicketList.value.filter(ticket => ticket.archiveState))
const ticketMenuOpen = ref(false)
const machineName = computed(() => account?.machine.value?.name ?? location.value?.machine.name ?? fleet.localDesktopTarget.name)
const attachmentScope = computed(() => JSON.stringify([account?.account?.value.serverUrl ?? "", account?.account?.value.user?.id ?? "", account?.teamId.value ?? "", fleet.targetId, props.workspaceId]))

const {
  followUpBusy, followUpError, followUpRuns, followUpRunsCursor, followUpRunsLoading,
  pendingAuthScheduleCount, needsFollowUpConsent, loadFollowUpRuns, consentBackgroundFollowUp,
  patchLocalRunArchive, runStatusLabel, evidenceAvailabilityLabel, formatRunTime,
  canChangeRunArchive, runBaseTitle, runSourceLabel, evidenceLabelFor,
} = useWorkspaceFollowUpRuns({
  api: () => props.api,
  workspaceId: () => props.workspaceId,
  snapshot,
  attachmentScope,
  ticketMenuOpen,
  machineName,
  scopeInfo: () => ({
    serverUrl: account?.account.value.serverUrl,
    userId: account?.account.value.user?.id,
    teamId: account?.teamId.value,
    machineId: fleet.targetId,
    platform: client.platform,
  }),
  refresh,
})

const canOpenInNewWindow = computed(() =>
  newWindow.canOpen({ mode: "workspace", machineId: fleet.targetId, workspaceId: props.workspaceId })
  && newWindow.canOpen({ mode: "chromeless" }),
)
const hasHeaderActions = computed(() => Boolean(canOpenInNewWindow.value || tickets.value.size || followUpRuns.value.length))
function openWorkspaceInNewWindow(): void {
  const machineId = location.value?.machine.id ?? fleet.targetId
  newWindow.openRoute(
    workspaceAgentRoute(machineId, props.workspaceId, account?.teamId?.value),
    { mode: "workspace", machineId, workspaceId: props.workspaceId },
  )
}
const scheduleRoute = (scheduleId: string) => ({ name: "schedules", params: { scheduleId } })
const sessionRoute = (sessionId: string) => workspaceSessionRoute(fleet.targetId, props.workspaceId, sessionId, account?.teamId.value)

type ArchiveConfirmation =
  | { kind: "ticket"; ticket: SuperTicket; archive: boolean; operationId: string }
  | { kind: "run"; run: FollowUpRunRecord; archive: boolean }
const confirmingArchive = ref<ArchiveConfirmation>()
const canChangeTicketArchive = (ticket: SuperTicket) =>
  !ticket.sessionId || !!ticket.workerContext
function chooseArchive(ticket: SuperTicket) {
  confirmingArchive.value = { kind: "ticket", ticket, archive: ticket.archiveState !== "archived", operationId: crypto.randomUUID() }
  ticketMenuOpen.value = false
}
function chooseRunArchive(run: FollowUpRunRecord) {
  confirmingArchive.value = { kind: "run", run, archive: run.archiveState !== "archived" }
  ticketMenuOpen.value = false
}
const archiveTitle = computed(() => {
  const c = confirmingArchive.value
  if (!c) return ""
  return c.kind === "run" ? runArchiveActionLabel(c.run, c.archive) : `${t(c.archive ? "superAgent.archiveTicket" : "superAgent.restoreTicket")} · ${c.ticket.title}`
})
const archiveConfirmLabel = computed(() => {
  const c = confirmingArchive.value
  if (!c) return ""
  return c.kind === "run" ? t(c.archive ? "superAgent.followUp.archiveRun" : "superAgent.followUp.restoreRun") : t(c.archive ? "superAgent.archiveTicket" : "superAgent.restoreTicket")
})
const archiveDescription = computed(() => {
  const c = confirmingArchive.value
  if (!c) return ""
  if (c.kind === "run") return t(c.archive ? "superAgent.followUp.archiveRunQuestion" : "superAgent.followUp.restoreRunQuestion")
  if (!c.ticket.sessionId) return t(c.archive ? "superAgent.archiveUnbound" : "superAgent.restoreUnbound")
  if (c.ticket.workerContext === "worktree") return t(c.archive ? "agent.archiveWorktreeQuestion" : "agent.restoreWorktreeQuestion")
  return t(c.archive ? "agent.archiveQuestion" : "agent.restoreQuestion")
})
const archiveConfirmTone = computed<"primary" | "danger">(() =>
  confirmingArchive.value?.kind === "ticket" && confirmingArchive.value.archive && confirmingArchive.value.ticket.workerContext === "worktree" ? "danger" : "primary",
)
async function confirmArchive() {
  const c = confirmingArchive.value
  if (!c) return
  if (c.kind === "ticket") {
    const sessionId = c.ticket.sessionId ?? null
    await archiveTicket(c.ticket.id, sessionId, c.archive, c.operationId)
    if (!sessionId) return
    const authoritative = snapshot.value?.sessionArchiveStates?.[sessionId] ?? saSummaryStore.machineState(fleet.targetId)?.sessionArchiveStates?.[sessionId]
    if (authoritative) agents.applyArchiveState(sessionId, authoritative.archiveState, authoritative.lastEventSeq)
    else await agents.reconcileSessionList()
    return
  }
  await archiveFollowUpRun(c.run.id, c.archive)
  patchLocalRunArchive(c.run.id, c.archive)
}

const requestKey = (request: SuperWorkerRequest) => JSON.stringify([request.item.sessionId, request.kind, request.item.id])
watch(() => snapshot.value?.pendingRequests, (current, previous) => {
  if (!current || !previous?.length) return
  const pending = new Set(current.filter(request => request.item.state === "pending").map(requestKey))
  for (const { kind, item } of previous.filter(request => !pending.has(requestKey(request)))) agents.clearWorkerRequest(item.sessionId, kind, item.id)
})

const lastUserMessage = computed(() => messages.value.findLast(message => message.role === "user")?.id)
const byId = computed(() => new Map(messages.value.map(message => [message.id, message])))
const feedbackById = computed(() => {
  const map = new Map<string, SuperFeedbackItem>()
  for (const entry of feedbackMap.value.values()) {
    if (entry.ack) map.set(entry.ack.itemId, entry.ack)
    for (const milestone of entry.milestones) map.set(milestone.itemId, milestone)
  }
  return map
})

const editor = useTemplateRef<InstanceType<typeof SessionComposer>>("editor")
const pane = useTemplateRef<InstanceType<typeof SessionConversationPane>>("pane")
const viewport = computed(() => pane.value?.viewport)
const transcript = computed(() => pane.value?.content ?? undefined)
const readingId = computed(() => JSON.stringify(["workspace", account?.account?.value.user?.id, account?.teamId.value, fleet.targetId, props.workspaceId]))
const reading = computed(() => useConversationReadingStore().session(readingId.value))
const stickToBottom = computed({
  get: () => pane.value?.followBottom ?? (reading.value.scroll?.bottom ?? true),
  set: value => { if (pane.value) pane.value.followBottom = value },
})

const unsupportedAttachments = computed(() => !!attachments.value.length && !!snapshot.value && !snapshot.value.supportsAttachments)
const attachmentPreviews = computed(() => !!snapshot.value?.supportsAttachmentPreviews && !offlineMachine.value)
const readAttachment = computed(() => {
  if (!attachmentPreviews.value) return undefined
  const scope = attachmentScope.value
  const { workspaceId, api } = props
  return async (messageId: string, index: number) => {
    const result = await api.snapshot({ workspaceId, attachment: { messageId, index } })
    const preview = result.attachmentPreview
    if (attachmentScope.value === scope && props.api === api && result.workspaceId === workspaceId && preview?.messageId === messageId && preview.index === index) return preview.content
    throw new Error(t("errors.attachmentUnavailable"))
  }
})

let viewDisposed = false
onBeforeUnmount(() => { viewDisposed = true })
const showSettings = ref(false)
watch(() => providers.providers, () => { void refresh() })
watch(showSettings, visible => { if (visible) void refresh() })
const details = ref<string>()
const detailsIdBase = useId()
const detailsPanelId = (key: string) => `${detailsIdBase}-${encodeURIComponent(key).replace(/%/gu, "_")}`
const toggleDetails = (id: string) => { details.value = details.value === id ? undefined : id }
async function handleLinkMessage(messageId: string, ticketIds: string[]) {
  const ok = await linkMessage(messageId, ticketIds)
  if (ok) details.value = undefined
  return ok
}
async function handleCreateTicket(messageId: string, title: string) {
  const ok = await createTicket(messageId, title)
  if (ok) details.value = undefined
  return ok
}
const busy = computed(() => sending.value || saving.value || !!offlineMachine.value)
const supportsLinkMutation = computed(() => !!snapshot.value)
const supportsCreateTicket = computed(() => !!snapshot.value)
const rows = computed(() => workspaceMessageRows(messages.value, tickets.value, localStops.value, feedbackMap.value, snapshot.value?.messageTicketLinks))
const rowById = computed(() => new Map(rows.value.map(row => [row.message.id, row])))
const activeProgressSources = computed(() => new Set(rows.value.flatMap(row => row.progress ? [row.progress.sourceId] : [])))
const lastMessageByTicket = computed(() => {
  const latest = new Map<string, string>()
  for (const { message, ticketIds } of rows.value) for (const ticketId of ticketIds) latest.set(ticketId, message.id)
  return latest
})

function canAttributeMessage(message: SuperMessage): boolean {
  const mutable = !message.command && message.state !== "transferred" && message.state !== "stopped" && message.state !== "routing"
  if (mutable && supportsCreateTicket.value) return true
  if (mutable && supportsLinkMutation.value && (activeTickets.value.length > 0 || (rowById.value.get(message.id)?.ticketIds.length ?? 0) > 0)) return true
  const source = correctionSourceOf(message, byId.value)
  return !!source && !source.command && activeTickets.value.some(ticket => ticket.id !== source.ticketId)
}

interface SavedFocusScroll { top: number; bottom: boolean; activeEntry?: string; anchorId?: string; anchorOffset?: number }
const focusedTicketId = ref<string>()
const savedScrollBeforeFocus = ref<SavedFocusScroll>()
const restoringFocusScroll = ref(false)
const focusedTicket = computed(() => focusedTicketId.value ? tickets.value.get(focusedTicketId.value) : undefined)
const displayedRows = computed(() => filterWorkspaceRowsByTicket(rows.value, focusedTicket.value?.id))
watch([() => !!snapshot.value, focusedTicketId, tickets], ([ready, currentId, ticketMap]) => {
  if (ready && currentId && !ticketMap.has(currentId)) void exitTicketFocus(true)
})

const stopChoices = computed(() => rows.value.flatMap(({ progress }) => progress && stoppableSteps(progress).length ? [progress] : []))
const choosingStop = ref(false)
watch(() => stopChoices.value.length, count => { if (!count) choosingStop.value = false })
const stopUnreachable = computed(() => !!offlineMachine.value || machinePresence.value?.online === false)
const stopDisabled = computed(() => busy.value || stopUnreachable.value)
function stopLabel(choice: ReplyProgress) {
  const steps = stoppableSteps(choice)
  if (steps.length === 1) return t(steps[0]?.sharedTurn ? "superAgent.stop.turn" : "superAgent.stop.request")
  return t(steps.some(step => step.sharedTurn) ? "superAgent.stop.groupShared" : "superAgent.stop.group", { count: steps.length })
}
const cancelLabel = computed(() => stopChoices.value.length === 1 ? stopLabel(stopChoices.value[0]!) : t("superAgent.stop.choose"))
function composerStop() {
  if (stopDisabled.value) return
  if (stopChoices.value.length === 1) void stop(stopChoices.value[0]!)
  else choosingStop.value = stopChoices.value.length > 1
}

const TranscriptPassthrough: FunctionalComponent = (_, { slots }) => slots.default?.()
const stoppedTurns = computed(() => resolveWorkspaceStoppedTurns(messages.value, rows.value, tickets.value, localStops.value))
const allArchivedSegmentIds = computed(() => {
  const ids = new Set<string>()
  for (const entry of buildWorkspaceTranscript(rows.value, stoppedTurns.value, manuallyFoldedIds.value, { foldArchived: true })) {
    if (entry.kind === "archivedSegment") ids.add(entry.id)
  }
  return ids
})
const transcriptEntries = computed(() => buildWorkspaceTranscript(displayedRows.value, stoppedTurns.value, manuallyFoldedIds.value, { foldArchived: !focusedTicket.value }))
const searchableTranscript = computed<TranscriptEntry[]>(() => displayedRows.value.map(row => {
  const content = [{ type: "text" as const, text: row.message.text }]
  if (row.message.role === "user") {
    return {
      id: row.message.id,
      kind: "input" as const,
      input: {
        id: row.message.id,
        author: { kind: "user" as const, userId: row.message.author?.userId ?? "user" },
        content,
        state: "delivered" as const,
        createdAt: row.message.createdAt,
      },
    }
  }
  return {
    id: row.message.id,
    kind: "response" as const,
    live: false,
    last: true,
    steps: [{ id: row.message.id, kind: "message" as const, role: "assistant" as const, content }],
  }
}))
let stopTranscriptSearch: (() => void) | undefined
watch(pane, current => {
  stopTranscriptSearch?.()
  stopTranscriptSearch = current?.registerTranscript(searchableTranscript)
}, { immediate: true })
onBeforeUnmount(() => { stopTranscriptSearch?.() })
const locateTargets = computed(() => indexWorkspaceTranscriptLocateTargets(transcriptEntries.value))
const expandedApprovals = ref(new Set<string>())
const expandedSupersededTurns = ref(new Set<string>())
const expandedArchivedSegments = ref(new Set<string>())
const suppressAutoFollow = ref(false)
watch(allArchivedSegmentIds, validIds => {
  for (const id of expandedArchivedSegments.value) if (!validIds.has(id)) expandedArchivedSegments.value.delete(id)
})
interface TranscriptSection { key: string; archived?: ArchivedSegmentEntry; entries: readonly InnerTranscriptEntry[] }
const transcriptSections = computed<TranscriptSection[]>(() =>
  transcriptEntries.value.map(entry => entry.kind === "archivedSegment"
    ? { key: `archived:${entry.id}`, archived: entry, entries: expandedArchivedSegments.value.has(entry.id) ? entry.entries : [] }
    : { key: entry.kind === "foldedStoppedTurn" ? `folded:${entry.id}` : entry.id, entries: [entry] }),
)

const confirmingReEdit = ref<SuperMessage>()
const confirmingAbandonReEdit = ref(false)
let reEditPreviewToken = 0
let focusComposerAfterReEditDialog = false
const stoppedProgressAnchor = computed(() => {
  const map = new Map<string, string>()
  for (const meta of stoppedTurns.value.values()) if (!meta.supersededById && meta.actionAnchor.kind === "progress") map.set(meta.actionAnchor.messageId, meta.sourceMessageId)
  return map
})
const stoppedActionSourceForProgress = (anchorMessageId: string) => stoppedProgressAnchor.value.get(anchorMessageId)
function stoppedActionSourceForWorkerResult(message: SuperMessage): string | undefined {
  if (!message.sourceMessageId) return undefined
  const meta = stoppedTurns.value.get(message.sourceMessageId)
  return meta && !meta.supersededById && meta.actionAnchor.kind === "workerResult" && meta.actionAnchor.messageId === message.id ? meta.sourceMessageId : undefined
}
const entryGroups = (entry: InnerTranscriptEntry) => entry.kind === "group" ? [entry.group] : (entry.reason === "superseded" && expandedSupersededTurns.value.has(entry.id) ? entry.groups : [])
function toggleFoldedStoppedTurn(entry: Extract<InnerTranscriptEntry, { kind: "foldedStoppedTurn" }>) {
  if (entry.reason === "manual") { unfoldStoppedTurn(entry.id); return }
  if (!expandedSupersededTurns.value.delete(entry.id)) expandedSupersededTurns.value.add(entry.id)
}
function toggleArchivedSegment(id: string) {
  if (expandedArchivedSegments.value.delete(id)) return
  suppressAutoFollow.value = true
  expandedArchivedSegments.value.add(id)
  void nextTick(() => {
    suppressAutoFollow.value = false
    const el = viewport.value
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 100) stickToBottom.value = false
  })
}
const toggleApprovals = (id: string) => { if (!expandedApprovals.value.delete(id)) expandedApprovals.value.add(id) }

function enterReEdit(source: SuperMessage, stashCurrent: boolean) {
  beginReEdit(source, { stashCurrent })
  const read = readAttachment.value
  if (read && source.attachments?.length) {
    const token = ++reEditPreviewToken
    const scope = attachmentScope.value
    for (const [index, item] of source.attachments.entries()) {
      if (item.type !== "image" && !(item.type === "resource_link" && previewKindFromUri(item.name) === "image")) continue
      void read(source.id, index).then(preview => {
        if (viewDisposed || token !== reEditPreviewToken || attachmentScope.value !== scope) return
        if (preview.type === "image" || (preview.type === "resource_link" && previewKindFromMime(preview.mimeType) === "image")) {
          hydrateReEditImagePreview(source.id, index, `data:${preview.mimeType};base64,${preview.data}`)
        }
      }).catch(() => {})
    }
  }
  void nextTick(() => editor.value?.focus(true))
}
function requestReEdit(sourceMessageId: string) {
  if (sending.value) return
  const source = stoppedTurns.value.has(sourceMessageId) ? byId.value.get(sourceMessageId) : undefined
  if (!source || source.role !== "user") return
  if (reEdit.value?.sourceMessageId === source.id) { void nextTick(() => editor.value?.focus(true)); return }
  if (hasExistingDraft.value) { confirmingReEdit.value = source; return }
  enterReEdit(source, false)
}
async function confirmStashAndReEdit() {
  if (!confirmingReEdit.value) return
  focusComposerAfterReEditDialog = true
  enterReEdit(confirmingReEdit.value, true)
}
function onConfirmReEditClose() {
  confirmingReEdit.value = undefined
  if (focusComposerAfterReEditDialog) { focusComposerAfterReEditDialog = false; void nextTick(() => editor.value?.focus(true)) }
}
function handleCancelReEdit() {
  if (!reEdit.value || sending.value) return
  if (isReEditModified.value && hasStashedDraft.value) { confirmingAbandonReEdit.value = true; return }
  cancelReEdit("auto")
  void nextTick(() => editor.value?.focus())
}
function resolveAbandonReEdit(mode: "restore-stashed" | "keep-as-draft") {
  confirmingAbandonReEdit.value = false
  cancelReEdit(mode)
  void nextTick(() => editor.value?.focus())
}

const quoteText = (message: SuperMessage) => message.text || message.attachments?.map(item => item.name).join(", ")
function accentSlotForQuotedTarget(id: string): number | undefined {
  const quotedRow = rowById.value.get(id)
  if (quotedRow) return singleAccentSlotFor(quotedRow.linkedTickets)
  const existing = byId.value.get(id)
  if (existing) {
    if (existing.ticketIds) return singleAccentSlotFor(existing.ticketIds.map(tid => tickets.value.get(tid)).filter((ticket): ticket is SuperTicket => !!ticket))
    return existing.ticketId ? accentSlotOfTicket(tickets.value.get(existing.ticketId)) : undefined
  }
  const item = feedbackById.value.get(id)
  if (item) {
    if (item.ticketId) return accentSlotOfTicket(tickets.value.get(item.ticketId))
    if ((item.kind === "ack" || item.kind === "milestone") && item.sourceMessageId) {
      return singleAccentSlotFor(attributedTicketsForFeedbackItem(item, rowById.value.get(item.sourceMessageId)?.linkedTickets ?? [], tickets.value))
    }
  }
}
const quoted = computed(() => {
  if (!draft.replyTo) return undefined
  const existing = byId.value.get(draft.replyTo)
  if (existing) return existing
  const item = feedbackById.value.get(draft.replyTo)
  return item ? { id: item.itemId, role: "assistant" as const, text: item.text, createdAt: item.createdAt, ticketId: item.ticketId, sourceMessageId: item.sourceMessageId } : undefined
})
const quotedAccentSlot = computed(() => draft.replyTo ? accentSlotForQuotedTarget(draft.replyTo) : undefined)
function replyQuote(id: string): { text: string; locatable: boolean; accentSlot?: number } | undefined {
  const existing = byId.value.get(id)
  if (existing) { const text = quoteText(existing); return text ? { text, locatable: locateTargets.value.has(id), accentSlot: accentSlotForQuotedTarget(id) } : undefined }
  const item = feedbackById.value.get(id)
  if (item) return item.text ? { text: item.text, locatable: locateTargets.value.has(id), accentSlot: accentSlotForQuotedTarget(id) } : undefined
  return { text: t("superAgent.quotedMessageUnavailable"), locatable: false }
}

function linkedTicketIdForRun(run: FollowUpRunRecord): string | undefined {
  if (run.ticketId && tickets.value.has(run.ticketId)) return run.ticketId
  if (run.deliveredMessageId) {
    const row = rowById.value.get(run.deliveredMessageId)
    if (row?.ticketIds.length === 1 && tickets.value.has(row.ticketIds[0]!)) return row.ticketIds[0]!
    const msgTicketId = byId.value.get(run.deliveredMessageId)?.ticketId
    if (msgTicketId && tickets.value.has(msgTicketId)) return msgTicketId
  }
}
const runsByTicketId = computed(() => {
  const map = new Map<string, FollowUpRunRecord[]>()
  for (const run of followUpRuns.value) {
    const tid = linkedTicketIdForRun(run)
    if (tid) map.set(tid, [...(map.get(tid) ?? []), run])
  }
  return map
})
const standaloneFollowUpRuns = computed(() => followUpRuns.value.filter(run => !linkedTicketIdForRun(run)))
const activeStandaloneFollowUpRuns = computed(() => standaloneFollowUpRuns.value.filter(run => !run.archiveState))
const archivedStandaloneFollowUpRuns = computed(() => standaloneFollowUpRuns.value.filter(run => !!run.archiveState))
const archivedEntries = computed(() => sortArchivedWorkspaceItems(archivedTickets.value, archivedStandaloneFollowUpRuns.value))
const ticketBadgeCount = computed(() => activeTickets.value.length + activeStandaloneFollowUpRuns.value.length)

function runActionTitle(run: FollowUpRunRecord): string {
  const title = runBaseTitle(run)
  const stamp = formatRunTime(run.finishedAt ?? run.startedAt)
  const base = stamp ? `${title} · ${stamp}` : title
  let matches = 0
  for (const other of standaloneFollowUpRuns.value) {
    const otherBase = formatRunTime(other.finishedAt ?? other.startedAt) ? `${runBaseTitle(other)} · ${formatRunTime(other.finishedAt ?? other.startedAt)}` : runBaseTitle(other)
    if (otherBase === base && ++matches > 1) return `${base} (${run.id.slice(0, 6)})`
  }
  return base
}
const runArchiveActionLabel = (run: FollowUpRunRecord, archive: boolean) => `${t(archive ? "superAgent.followUp.archiveRun" : "superAgent.followUp.restoreRun")} · ${runActionTitle(run)}`
const runLocateLabel = (run: FollowUpRunRecord, linked: boolean) => t("superAgent.followUp.locateRunMessage", { name: linked ? runBaseTitle(run) : runActionTitle(run) })
const canLocateRun = (run: FollowUpRunRecord) => !!(run.deliveredMessageId && byId.value.has(run.deliveredMessageId))
const canLocateTicket = (ticketId: string) => lastMessageByTicket.value.has(ticketId)
const ticketSessionTo = (ticket: SuperTicket) => ticket.sessionId && ticket.workerContext ? sessionRoute(ticket.sessionId) : undefined
const referenceTitleFor = (ticket: SuperTicket) => ticket.referenceTicketId ? tickets.value.get(ticket.referenceTicketId)?.title : undefined

function matchFollowUpRun(message: SuperMessage): FollowUpRunRecord | undefined {
  const prov = message.provenance
  if (!prov || prov.origin !== "sa_follow_up") return undefined
  return followUpRuns.value.find(run => run.deliveredMessageId === message.id)
    ?? (prov.runId ? followUpRuns.value.find(run => run.runId === prov.runId && run.sourceId === prov.sourceId) : undefined)
    ?? (prov.runKey ? followUpRuns.value.find(run => run.runKey === prov.runKey && run.sourceId === prov.sourceId) : undefined)
    ?? (message.sessionId && message.turnId ? followUpRuns.value.find(run => run.sessionId === message.sessionId && run.turnId === message.turnId) : undefined)
}
const runInfoByMessageId = computed(() => {
  const map = new Map<string, FollowUpMessageRunInfo>()
  for (const message of messages.value) {
    const prov = message.provenance
    if (!prov || prov.origin !== "sa_follow_up" || message.role !== "assistant") continue
    const matched = matchFollowUpRun(message)
    const sourceTitle = prov.scheduleTitle ?? matched?.scheduleTitle
    map.set(message.id, {
      title: sourceTitle ?? prov.sourceId,
      sourceKind: prov.sourceKind,
      sourceTitle,
      scheduleId: prov.scheduleId ?? matched?.scheduleId,
      runId: prov.runId ?? matched?.runId,
      status: prov.runStatus ?? matched?.status,
      provider: prov.provider ?? matched?.provider,
      detail: prov.detail ?? matched?.detail,
      error: matched?.error,
      timestamp: prov.finishedAt ?? matched?.finishedAt ?? prov.startedAt ?? matched?.startedAt ?? message.createdAt,
      sessionId: message.sessionId ?? prov.sessionId ?? matched?.sessionId,
      evidenceAvailability: matched?.evidenceAvailability ?? prov.evidenceAvailability ?? "available",
    })
  }
  return map
})

const { scanViewportRead, resetReadTracking } = useWorkspaceReadTracking({
  api: () => props.api,
  workspaceId: () => props.workspaceId,
  snapshot,
  viewport,
  transcript,
  focusedTicket,
  stickToBottom,
  targetMachineId: () => fleet.targetId,
  accountMachineId: () => account?.machineId.value,
  saSummaryStore,
})

const activeEntry = ref<string>()
const locatedMessage = ref<string>()
let locateToken = 0
const { start: clearHighlightLater, stop: cancelHighlightClear } = useTimeoutFn(() => { locatedMessage.value = undefined }, 2000, { immediate: false })
const outline = computed(() => {
  const items = new Map<string, { id: string; label: string; reply?: string }>()
  for (const section of transcriptSections.value) {
    for (const entry of section.entries) {
      for (const group of entryGroups(entry)) {
        for (const { message } of group.rows) {
          if (message.role === "user") items.set(message.id, { id: message.id, label: quoteText(message) ?? "" })
          else if (message.sourceMessageId && message.text && message.workerEvent !== "permission") {
            const item = items.get(message.sourceMessageId)
            if (item) item.reply = message.text
          }
        }
      }
    }
  }
  return [...items.values()]
})
const sourceForOutline = (message?: SuperMessage) =>
  message?.role === "user" ? message.id : (message?.sourceMessageId && byId.value.get(message.sourceMessageId)?.role === "user" ? message.sourceMessageId : undefined)
const lastOutlineEntry = computed(() => {
  let latest: string | undefined
  for (const section of transcriptSections.value) {
    for (const entry of section.entries) for (const group of entryGroups(entry)) for (const { message } of group.rows) {
      const source = sourceForOutline(message)
      if (source) latest = source
    }
  }
  return latest
})
function updateWorkspaceOutline() {
  const el = viewport.value
  if (!el || !snapshot.value || restoringFocusScroll.value) return
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 100
  if (focusedTicket.value ? atBottom : stickToBottom.value) activeEntry.value = lastOutlineEntry.value
  else {
    const items = Array.from(transcript.value?.querySelectorAll<HTMLElement>("[data-outline-source]") ?? [])
    const top = el.getBoundingClientRect().top + 80
    activeEntry.value = (items.findLast(item => item.getBoundingClientRect().top <= top) ?? items[0])?.dataset.outlineSource
  }
}
function captureCurrentScrollPosition(): SavedFocusScroll {
  const el = viewport.value
  const top = el?.scrollTop ?? reading.value.scroll?.top ?? 0
  const bottom = stickToBottom.value
  let anchorId: string | undefined
  let anchorOffset: number | undefined
  if (el && !bottom) {
    const vpRect = el.getBoundingClientRect()
    if (vpRect.height > 0) {
      const firstVisible = Array.from(transcript.value?.querySelectorAll<HTMLElement>("[data-super-message]") ?? [])
        .find(node => { const rect = node.getBoundingClientRect(); return rect.height > 0 && rect.bottom > vpRect.top })
      if (firstVisible?.dataset.superMessage) {
        anchorId = firstVisible.dataset.superMessage
        anchorOffset = firstVisible.getBoundingClientRect().top - vpRect.top
      }
    }
  }
  return { top, bottom, activeEntry: activeEntry.value, anchorId, anchorOffset }
}
async function enterTicketFocus(ticketId: string) {
  if (!tickets.value.has(ticketId)) return
  if (!focusedTicketId.value) savedScrollBeforeFocus.value = captureCurrentScrollPosition()
  pane.value?.cancelSpring()
  focusedTicketId.value = ticketId
  ticketMenuOpen.value = false
  await nextTick()
  if (viewport.value) viewport.value.scrollTop = 0
}
async function exitTicketFocus(restoreScroll = true) {
  const saved = savedScrollBeforeFocus.value
  focusedTicketId.value = undefined
  savedScrollBeforeFocus.value = undefined
  if (!restoreScroll || !saved) return
  restoringFocusScroll.value = true
  try {
    pane.value?.cancelSpring()
    stickToBottom.value = saved.bottom
    activeEntry.value = saved.activeEntry
    reading.value.scroll = { top: saved.top, bottom: saved.bottom }
    await nextTick()
    const el = viewport.value
    if (!el) return
    if (saved.bottom) el.scrollTop = el.scrollHeight
    else {
      el.scrollTop = saved.top
      if (saved.anchorId && saved.anchorOffset !== undefined) {
        const vpRect = el.getBoundingClientRect()
        const anchorRect = transcript.value?.querySelector<HTMLElement>(`[data-super-message="${CSS.escape(saved.anchorId)}"]`)?.getBoundingClientRect()
        if (vpRect.height > 0 && anchorRect && anchorRect.height > 0) {
          const delta = (anchorRect.top - vpRect.top) - saved.anchorOffset
          if (Math.abs(delta) > 1) el.scrollTop = Math.max(0, el.scrollTop + delta)
        }
      }
    }
    reading.value.scroll = { top: el.scrollTop, bottom: saved.bottom }
  } finally {
    restoringFocusScroll.value = false
    scanViewportRead()
  }
}
const toggleTicketFocus = (ticketId: string) => { void (focusedTicketId.value === ticketId ? exitTicketFocus(true) : enterTicketFocus(ticketId)) }
function locateElement(entry: HTMLElement) {
  pane.value?.cancelSpring()
  stickToBottom.value = false
  entry.scrollIntoView({ block: "start", behavior: "instant" })
  activeEntry.value = entry.dataset.outlineSource ?? entry.closest<HTMLElement>("[data-outline-source]")?.dataset.outlineSource
}
function findLocatedElement(target: WorkspaceLocateTarget): HTMLElement | null {
  const root = transcript.value
  if (!root) return null
  const escaped = CSS.escape(target.id)
  if (target.kind === "message") return root.querySelector<HTMLElement>(`[data-super-message="${escaped}"]`)
  return root.querySelector<HTMLElement>(`[${target.feedbackKind === "ack" ? "data-feedback-ack" : "data-feedback-milestone"}="${escaped}"]`)
}
function locateEntry(id: string) {
  const entry = transcript.value?.querySelector<HTMLElement>(`[data-super-message="${CSS.escape(id)}"]`)
  if (entry) locateElement(entry)
  else void locateMessage(id)
}
async function locateMessage(id: string): Promise<boolean> {
  const target = locateTargets.value.get(id)
  if (!target) return false
  const token = ++locateToken
  if (target.archivedSegmentId) expandedArchivedSegments.value.add(target.archivedSegmentId)
  if (target.foldedTurnId) {
    if (target.foldedTurnReason === "manual") unfoldStoppedTurn(target.foldedTurnId)
    else expandedSupersededTurns.value.add(target.foldedTurnId)
  }
  if (target.kind === "message" && target.approvalGroupId) expandedApprovals.value.add(target.approvalGroupId)
  ticketMenuOpen.value = false
  locatedMessage.value = target.id
  await nextTick()
  if (token !== locateToken) return false
  const entry = findLocatedElement(target)
  if (!entry) { if (locatedMessage.value === target.id) locatedMessage.value = undefined; return false }
  locateElement(entry)
  clearHighlightLater()
  return true
}
async function locateTicket(ticketId: string) {
  const id = lastMessageByTicket.value.get(ticketId)
  if (!id) return
  if (focusedTicket.value && focusedTicket.value.id !== ticketId) { await exitTicketFocus(false); await nextTick() }
  await locateMessage(id)
}
async function locatePreviousUserMessage(messageId: string) {
  const id = previousUserMessageId(displayedRows.value, messageId)
  if (id) await locateMessage(id)
}

watch([() => !!snapshot.value, lastOutlineEntry], ([ready, last]) => {
  if (ready && !focusedTicket.value && !restoringFocusScroll.value && stickToBottom.value) activeEntry.value = last
}, { immediate: true, flush: "post" })

watch(attachmentScope, () => {
  expandedApprovals.value.clear()
  expandedSupersededTurns.value.clear()
  expandedArchivedSegments.value.clear()
  confirmingReEdit.value = undefined
  confirmingAbandonReEdit.value = false
  reEditPreviewToken++
  focusedTicketId.value = undefined
  savedScrollBeforeFocus.value = undefined
  details.value = undefined
  locateToken++
  cancelHighlightClear()
  locatedMessage.value = undefined
  resetReadTracking()
}, { flush: "sync" })

const transcriptRevision = computed(() => `${displayedRows.value.length}:${displayedRows.value.at(-1)?.message.id ?? ""}:${messages.value.length}`)
function handlePaneScroll() { updateWorkspaceOutline(); scanViewportRead() }
function quote(message: Pick<SuperMessage, "id">) { draft.replyTo = message.id; editor.value?.focus() }
async function submit() { if (!focusedTicket.value) stickToBottom.value = true; await send() }
function supportsFork(sessionId: string) {
  const session = agents.sessions[sessionId]
  return !session || session.archiveState === "active" && session.lifecycle === "ready" && !!session.capabilities?.fork
}
function openFork(sessionId: string, turnId: string) {
  const dest = sessionRoute(sessionId)
  void router.push({ ...dest, query: { ...dest.query, forkTurn: turnId } })
}
const visibleFeedbackFor = (feedback?: WorkspaceRow["feedback"]) => filterFeedbackForFocusedTicket(feedback, focusedTicket.value?.id)
const visibleProgressFor = (progress?: ReplyProgress) => filterProgressForFocusedTicket(progress, focusedTicket.value?.id)
function hasVisibleFeedbackGroup(row: WorkspaceRow): boolean {
  if (row.message.role !== "user") return false
  const scopedProgress = visibleProgressFor(row.progress)
  const scopedFeedback = visibleFeedbackFor(row.feedback)
  return Boolean(scopedProgress || scopedFeedback?.ack || scopedFeedback?.milestones.length || scopedFeedback?.finalPreviews.length || (scopedFeedback?.hasProcess && !activeProgressSources.value.has(row.message.id)))
}
</script>

<template>
  <SessionHeader :has-actions="hasHeaderActions">
    <span class="inline-flex min-w-0 max-w-full items-center gap-2"><Folder v-if="workspaceId" :size="15" class="shrink-0" aria-hidden="true" /><MessagesSquare v-else :size="15" class="shrink-0" aria-hidden="true" /><span class="truncate">{{ name }}</span></span>
    <ResourcePath v-if="location" :segments="[location.machine.name]" />
    <template #actions>
      <div class="app-no-drag flex items-center gap-1">
        <PopoverRoot v-if="tickets.size || followUpRuns.length" v-model:open="ticketMenuOpen">
        <PopoverTrigger type="button" data-tickets-menu :class="touchWorkspace && 'min-h-11'" class="app-no-drag ui-button-ghost min-h-7 py-0.5 px-2 data-[state=open]:bg-ui-hover">
          <ClipboardList :size="15" aria-hidden="true" />{{ t("superAgent.tickets", { count: ticketBadgeCount }) }}
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent :as="SpringSurface" align="end" :side-offset="6" :collision-padding="8" :aria-label="t('superAgent.ticketList')" class="ui-menu z-50 w-96 max-w-[calc(100vw-1rem)] max-h-[min(60dvh,var(--reka-popover-content-available-height))] overflow-y-auto overscroll-contain p-3">
            <WorkspaceTicketPanel
              :active-tickets="activeTickets"
              :archived-entries="archivedEntries"
              :active-standalone-runs="activeStandaloneFollowUpRuns"
              :runs-by-ticket-id="runsByTicketId"
              :focused-ticket-id="focusedTicketId"
              :busy="busy"
              :touch="touchWorkspace"
              :has-more-runs="!!followUpRunsCursor"
              :runs-loading="followUpRunsLoading"
              :error="followUpError"
              :can-archive-ticket="canChangeTicketArchive"
              :can-archive-run="canChangeRunArchive"
              :can-locate-ticket="canLocateTicket"
              :can-locate-run="canLocateRun"
              :ticket-session-to="ticketSessionTo"
              :reference-title-for="referenceTitleFor"
              :progress-text="progressText"
              :provider-name="providerName"
              :run-status-label="runStatusLabel"
              :format-run-time="formatRunTime"
              :evidence-label-for="evidenceLabelFor"
              :run-source-label="runSourceLabel"
              :run-locate-label="runLocateLabel"
              :run-archive-label="runArchiveActionLabel"
              :session-route="sessionRoute"
              :schedule-route="scheduleRoute"
              @focus-ticket="toggleTicketFocus"
              @locate-ticket="locateTicket"
              @archive-ticket="chooseArchive"
              @locate-run="locateMessage"
              @archive-run="chooseRunArchive"
              @load-more-runs="loadFollowUpRuns(true)"
            />
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
        <UiButton
          v-if="canOpenInNewWindow"
          variant="ghost"
          size="icon"
          :label="t('agent.openInNewWindow')"
          data-workspace-action="open-in-new-window"
          @click="openWorkspaceInNewWindow"
        ><ExternalLink :size="15" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      </div>
    </template>
  </SessionHeader>
  <ConfirmDialog v-if="confirmingArchive" :title="archiveTitle" :description="archiveDescription" :confirm-label="archiveConfirmLabel" :confirm-disabled="busy" :tone="archiveConfirmTone" :confirm="confirmArchive" @close="confirmingArchive = undefined" />
  <ConfirmDialog v-if="confirmingReEdit" :title="t('superAgent.reEdit.confirmStashTitle')" :description="t('superAgent.reEdit.confirmStashDescription')" :confirm-label="t('superAgent.reEdit.confirmStashAction')" :confirm-disabled="sending" tone="primary" :confirm="confirmStashAndReEdit" @close="onConfirmReEditClose" />
  <UiDialog v-if="confirmingAbandonReEdit" v-slot="{ close }" :title="t('superAgent.reEdit.confirmAbandonTitle')" class="w-[26rem] max-w-[90vw] p-4" @close="confirmingAbandonReEdit = false">
    <h2 class="ui-dialog-title">{{ t("superAgent.reEdit.confirmAbandonTitle") }}</h2>
    <p class="ui-dialog-description">{{ t("superAgent.reEdit.confirmAbandonDescription") }}</p>
    <div class="mt-4 flex flex-wrap justify-end gap-2">
      <UiButton type="button" variant="ghost" size="sm" data-reedit-continue @click="close()">{{ t("superAgent.reEdit.continueEditing") }}</UiButton>
      <UiButton type="button" size="sm" data-reedit-keep-current @click="resolveAbandonReEdit('keep-as-draft')">{{ t("superAgent.reEdit.keepCurrentAsDraft") }}</UiButton>
      <UiButton type="button" variant="primary" size="sm" data-reedit-restore-stashed @click="resolveAbandonReEdit('restore-stashed')">{{ t("superAgent.reEdit.restoreStashed") }}</UiButton>
    </div>
  </UiDialog>
  <div v-if="needsFollowUpConsent" data-follow-up-consent-banner role="region" class="mx-auto flex w-full max-w-3xl shrink-0 flex-wrap items-center justify-between gap-2 border-b border-ui-border px-6 py-2.5 text-xs">
    <span class="text-ui-text-muted">{{ pendingAuthScheduleCount > 0 ? t("superAgent.followUp.pendingAuthPrompt", { machine: machineName, count: pendingAuthScheduleCount }, pendingAuthScheduleCount) : t("superAgent.followUp.consentPrompt", { machine: machineName }) }}</span>
    <UiButton type="button" size="sm" variant="primary" data-follow-up-consent-enable :loading="followUpBusy" @click="consentBackgroundFollowUp">{{ t("superAgent.followUp.takeoverAllLabel") }}</UiButton>
  </div>
  <div v-if="focusedTicket" data-ticket-focus-banner :data-focused-ticket-id="focusedTicket.id" role="region" :aria-label="t('superAgent.focusing', { name: focusedTicket.title })" class="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-3 border-b border-ui-border bg-ui-canvas/95 px-6 py-2 text-xs">
    <span class="min-w-0 truncate font-medium text-ui-text">{{ t('superAgent.focusing', { name: focusedTicket.title }) }}</span>
    <div class="flex shrink-0 items-center gap-2">
      <span aria-hidden="true" class="text-ui-border">｜</span>
      <button type="button" data-ticket-focus-exit :class="touchWorkspace && 'min-h-11 px-2'" class="cursor-pointer font-medium text-ui-accent hover:underline" @click="exitTicketFocus(true)">{{ t('superAgent.showAll') }}</button>
    </div>
  </div>
  <SessionConversationPane
    ref="pane"
    :reading-id="readingId"
    :loading="!snapshot && !error && !offlineMachine"
    :ready="!!snapshot"
    :revision="transcriptRevision"
    :show-composer="true"
    :composer-active="true"
    :pause-follow="!!focusedTicket || restoringFocusScroll || suppressAutoFollow"
    @scroll="handlePaneScroll"
  >
    <template #default>
      <p v-if="!snapshot && !error && !offlineMachine" role="status" class="m-auto text-sm text-ui-text-muted">{{ t('agent.loading') }}</p>
      <h1 v-else-if="snapshot && !messages.length" class="m-auto text-center text-2xl font-medium tracking-tight">{{ t('superAgent.empty', { name }) }}</h1>
      <div v-else-if="focusedTicket && !displayedRows.length" data-ticket-focus-empty role="status" class="m-auto flex flex-col items-center gap-2 text-center text-sm text-ui-text-muted">
        <p class="m-0">{{ t('superAgent.focusEmpty', { name: focusedTicket.title }) }}</p>
        <UiButton type="button" size="sm" variant="ghost" @click="exitTicketFocus(true)">{{ t('superAgent.showAll') }}</UiButton>
      </div>
      <ol v-else class="flex flex-col gap-6 text-[15px] leading-[1.65]" :aria-label="t('agent.conversation')">
        <template v-for="section in transcriptSections" :key="section.key">
          <component
            :is="section.archived ? WorkspaceArchivedSegment : TranscriptPassthrough"
            v-bind="section.archived ? { segmentId: section.archived.id, tickets: section.archived.tickets, messageCount: section.archived.rows.length, expanded: expandedArchivedSegments.has(section.archived.id), touch: touchWorkspace, onToggle: toggleArchivedSegment } : {}"
          >
            <template v-for="entry in section.entries" :key="entry.kind === 'foldedStoppedTurn' ? `folded:${entry.id}` : entry.id">
              <li v-if="entry.kind === 'foldedStoppedTurn'" :data-folded-stopped-turn="entry.id" :data-folded-stopped-reason="entry.reason" :data-outline-source="entry.id" class="min-w-0">
                <button type="button" data-folded-stopped-toggle :aria-expanded="entry.reason === 'superseded' && expandedSupersededTurns.has(entry.id)" :class="touchWorkspace && 'min-h-11'" class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md py-1 text-left text-sm text-ui-text-muted hover:text-ui-text" @click="toggleFoldedStoppedTurn(entry)">
                  <ChevronRight :size="14" class="shrink-0 ui-motion" :class="entry.reason === 'superseded' && expandedSupersededTurns.has(entry.id) && 'rotate-90'" aria-hidden="true" />
                  <span>{{ t(entry.reason === 'superseded' ? 'superAgent.reEdit.supersededSummary' : 'superAgent.reEdit.manualFoldedSummary') }}</span>
                </button>
              </li>
              <template v-for="group in entryGroups(entry)" :key="group.id">
                <li v-if="group.approvals" :data-approval-history="group.id" :data-folded-history-member="entry.kind === 'foldedStoppedTurn' ? entry.id : undefined" :data-outline-source="sourceForOutline(group.rows[0]?.message)" class="min-w-0" :class="entry.kind === 'foldedStoppedTurn' && 'border-l-2 border-ui-border/70 pl-3 opacity-90'">
                  <button type="button" :aria-expanded="expandedApprovals.has(group.id)" :title="group.rows[0]?.ticket?.title" :class="touchWorkspace && 'min-h-11'" class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md py-1 text-left text-sm text-ui-text-muted hover:text-ui-text" @click="toggleApprovals(group.id)">
                    <ChevronRight :size="14" class="shrink-0 ui-motion" :class="expandedApprovals.has(group.id) && 'rotate-90'" aria-hidden="true" />
                    {{ t(group.approvals === 'handled' ? 'superAgent.approvalsHandled' : 'superAgent.approvalsRecorded', { count: group.rows.length }, group.rows.length) }}
                  </button>
                </li>
                <template v-for="row in (!group.approvals || expandedApprovals.has(group.id) ? group.rows : [])" :key="row.message.id">
                  <li :data-super-message="row.message.id" :data-folded-history-member="entry.kind === 'foldedStoppedTurn' ? entry.id : undefined" :data-conversation-located="locatedMessage === row.message.id || undefined" :data-outline-source="sourceForOutline(row.message)" :data-conversation-entry="row.message.id" class="min-w-0 scroll-mt-6"
                    :class="[{ 'workspace-touch-actions': touchWorkspace, 'ui-conversation-history': !row.progress && row.message.id !== displayedRows.at(-1)?.message.id && details !== row.message.id && activeEntry !== row.message.id && locatedMessage !== row.message.id, 'ui-conversation-input': row.message.role === 'user' }, entry.kind === 'foldedStoppedTurn' && 'border-l-2 border-ui-border/70 pl-3 opacity-90']">
                    <WorkspaceMessage :assistant-name="assistantDisplayName" :accent-tickets="row.linkedTickets" :resource-target="row.message.role === 'worker' ? resourceTarget : undefined" :read-attachment="readAttachment" :message="row.message" :touch="touchWorkspace" :animate-send="row.message.id === lastUserMessage" :can-fork="!!row.fork && supportsFork(row.fork.sessionId)" :fork-disabled="!!offlineMachine" :can-locate-previous="touchWorkspace && row.message.role === 'user' && !!previousUserMessageId(displayedRows, row.message.id)"
                      @quote="quote(row.message)" @fork="row.fork && openFork(row.fork.sessionId, row.fork.turnId)" @avatar-dblclick="locatePreviousUserMessage(row.message.id)" @locate-previous="locatePreviousUserMessage(row.message.id)">
                      <template #heading>
                        <WorkspaceTicketToggle
                          v-if="row.linkedTickets.length || runInfoByMessageId.get(row.message.id) || row.jobs.length || visibleSessionsFor(row.sessions, runInfoByMessageId.get(row.message.id)).length || canAttributeMessage(row.message)"
                          :tickets="row.linkedTickets"
                          :expanded="details === row.message.id"
                          :controls-id="detailsPanelId(row.message.id)"
                          :fallback-label="runInfoByMessageId.get(row.message.id)?.title ?? (visibleSessionsFor(row.sessions, undefined).length ? t('superAgent.ticketDetails') : t('superAgent.linkToTicket'))"
                          :touch="touchWorkspace"
                          @toggle="toggleDetails(row.message.id)"
                        />
                      </template>
                      <template #before>
                        <WorkspaceExecutionDetails
                          v-if="details === row.message.id"
                          :panel-id="detailsPanelId(row.message.id)"
                          :row="row"
                          :run-info="runInfoByMessageId.get(row.message.id)"
                          :active-tickets="activeTickets"
                          :archived-tickets="archivedTickets"
                          :by-id="byId"
                          :touch="touchWorkspace"
                          :busy="busy"
                          :supports-link-mutation="supportsLinkMutation"
                          :supports-create-ticket="supportsCreateTicket"
                          :provider-name="providerName"
                          :progress-text="progressText"
                          :session-route="sessionRoute"
                          :schedule-route="scheduleRoute"
                          :link-message="handleLinkMessage"
                          :correct="correct"
                          :create-ticket="handleCreateTicket"
                        />
                        <WorkspaceMessageQuote
                          v-if="row.message.replyTo && replyQuote(row.message.replyTo)"
                          :reply-to="row.message.replyTo"
                          :text="replyQuote(row.message.replyTo)!.text"
                          :locatable="replyQuote(row.message.replyTo)!.locatable"
                          :accent-slot="replyQuote(row.message.replyTo)!.accentSlot"
                          :touch="touchWorkspace"
                          @locate="locateMessage"
                        />
                      </template>
                      <template v-if="entry.kind !== 'foldedStoppedTurn' && stoppedActionSourceForWorkerResult(row.message)" #stopped-actions>
                        <WorkspaceStoppedActions :source-message-id="stoppedActionSourceForWorkerResult(row.message)!" :touch="touchWorkspace" :re-edit-disabled="sending" @re-edit="requestReEdit(stoppedActionSourceForWorkerResult(row.message)!)" @fold="foldStoppedTurn(stoppedActionSourceForWorkerResult(row.message)!)" />
                      </template>
                      <div v-if="visibleProgressFor(row.progress) && row.message.role !== 'user'" class="flex flex-wrap items-start gap-x-3 gap-y-1">
                        <WorkspaceReplyProgress :progress="visibleProgressFor(row.progress)!" :disabled="stopDisabled" :unreachable="stopUnreachable" :feedback="row.message.sourceMessageId ? visibleFeedbackFor(feedbackMap.get(row.message.sourceMessageId)) : undefined" :tickets="tickets" :fallback-tickets="row.linkedTickets" :touch="touchWorkspace" :on-load-process="loadProcess" @stop="stop" />
                        <WorkspaceStoppedActions v-if="entry.kind !== 'foldedStoppedTurn' && stoppedActionSourceForProgress(row.message.id)" :source-message-id="stoppedActionSourceForProgress(row.message.id)!" :touch="touchWorkspace" :re-edit-disabled="sending" @re-edit="requestReEdit(stoppedActionSourceForProgress(row.message.id)!)" @fold="foldStoppedTurn(stoppedActionSourceForProgress(row.message.id)!)" />
                      </div>
                      <div v-if="row.message.workerEvent === 'result' && (row.message.truncated || row.message.unboundedOutcome) && row.message.sessionId" class="mt-1 text-xs">
                        <RouterLink :to="sessionRoute(row.message.sessionId)" data-open-full-worker class="inline-flex items-center text-ui-accent no-underline hover:underline">{{ t('superAgent.openSession') }}</RouterLink>
                      </div>
                      <details v-if="row.message.context" class="mt-1 break-words text-xs text-ui-text-muted">
                        <summary class="cursor-pointer">{{ row.message.sourceWorkspaceId === undefined ? t('superAgent.context') : t('superAgent.fromWorkspace', { name: conversationName(row.message.sourceWorkspaceId) }) }}</summary>
                        <p class="my-1 select-text whitespace-pre-wrap">{{ row.message.context }}</p>
                      </details>
                      <ul v-if="row.jobs.length > 1" class="m-0 mt-2 flex list-none flex-col gap-1.5 p-0 text-xs text-ui-text-muted">
                        <li v-for="job in row.jobs" :key="job.ticket.id" class="flex flex-wrap items-center gap-x-2">
                          <span :data-sa-ticket-id="job.ticket.id" :data-sa-accent-slot="accentSlotOfTicket(job.ticket)" :title="job.ticket.title" class="max-w-[14rem] truncate" :class="accentSlotOfTicket(job.ticket) !== undefined ? 'sa-ticket-accent sa-ticket-label' : 'font-medium text-ui-text'">{{ job.ticket.title }}</span>
                          <span v-if="job.delivery && (row.workerFailure || row.message.state === 'uncertain')">{{ missingWorker(job.delivery) ? t('superAgent.actions.workerNotStarted') : job.delivery.text }}</span>
                          <UiButton size="icon" variant="ghost" :label="t('superAgent.actions.quoteTicket', { name: job.ticket.title })" @click="quote(job.marker)"><CornerUpLeft :size="13" aria-hidden="true" /></UiButton>
                        </li>
                      </ul>
                      <div v-if="row.workerFailure && !row.perTicketFailures" class="mt-1 text-xs text-ui-text-muted" role="status">
                        {{ row.workerMissing ? t('superAgent.actions.workerNotStarted') : t('superAgent.actions.workerFailed') }}<template v-if="!row.workerMissing && row.message.reason"> {{ row.message.reason }}</template>
                      </div>
                      <div v-else-if="row.message.failureCode === 'coordinator_unconfigured'" class="mt-1 text-xs text-ui-text-muted" role="status">{{ t('superAgent.coordinatorUnavailable') }}</div>
                      <div v-else-if="!row.workerFailure && (row.message.state === 'uncertain' || row.message.state === 'failed')" class="mt-1 text-xs text-ui-text-muted" role="status">{{ t(`superAgent.state.${row.message.state}`) }}<template v-if="row.message.reason && !(row.message.state === 'uncertain' && row.perTicketFailures)"> {{ row.message.reason }}</template></div>
                      <div v-if="row.workerMissing || row.message.retryable || row.message.targetWorkspaceId" :class="touchWorkspace && 'workspace-touch-actions'" class="mt-1 flex flex-wrap items-center gap-3 text-xs text-ui-text-muted">
                        <button v-if="row.workerMissing && workers.length" type="button" class="text-ui-accent" @click="showSettings = true">{{ t('superAgent.actions.chooseWorker') }}</button>
                        <RouterLink v-else-if="row.workerMissing" :to="{ name: 'settings-agents' }" class="text-ui-accent">{{ t('superAgent.actions.configureWorker') }}</RouterLink>
                        <button v-else-if="row.message.role === 'user' && row.message.retryable && !row.workerFailure" type="button" class="hover:text-ui-accent" @click="showSettings = true">{{ t('superAgent.switchHint') }}</button>
                        <button v-if="row.message.role === 'user' && row.message.retryable" type="button" :disabled="busy || (row.workerMissing && !workers.length)" class="text-ui-accent disabled:text-ui-text-muted" @click="retry(row.message)">{{ t(row.workerFailure ? 'superAgent.actions.retryWorker' : 'errors.retry') }}</button>
                        <button v-if="row.message.targetWorkspaceId" type="button" class="inline-flex items-center gap-1 text-ui-accent" @click="goToProject(row.message.targetWorkspaceId)">{{ t('superAgent.openWorkspace', { name: workspaceName(row.message.targetWorkspaceId) }) }}<ArrowRight :size="12" aria-hidden="true" /></button>
                        <RouterLink v-if="!runInfoByMessageId.get(row.message.id) && row.message.provenance?.scheduleId" :to="scheduleRoute(row.message.provenance.scheduleId)" data-message-open-schedule class="inline-flex items-center text-ui-accent no-underline hover:underline">{{ t('superAgent.followUp.openSchedule') }}</RouterLink>
                        <RouterLink v-if="!runInfoByMessageId.get(row.message.id) && row.message.provenance?.sessionId && row.message.provenance.evidenceAvailability !== 'deleted'" :to="sessionRoute(row.message.provenance.sessionId)" data-message-open-session class="inline-flex items-center text-ui-accent no-underline hover:underline">{{ t('superAgent.openSession') }}</RouterLink>
                      </div>
                      <div v-else-if="!runInfoByMessageId.get(row.message.id) && (row.message.provenance?.scheduleId || row.message.provenance?.sessionId)" :class="touchWorkspace && 'workspace-touch-actions'" class="mt-1 flex flex-wrap items-center gap-3 text-xs text-ui-text-muted">
                        <span v-if="row.message.provenance.scheduleTitle">{{ t(row.message.provenance.sourceKind === 'schedule' ? 'superAgent.followUp.fromSchedule' : 'superAgent.followUp.fromSession', { title: row.message.provenance.scheduleTitle }) }}</span>
                        <RouterLink v-if="row.message.provenance.scheduleId" :to="scheduleRoute(row.message.provenance.scheduleId)" data-message-open-schedule class="inline-flex items-center text-ui-accent no-underline hover:underline">{{ t('superAgent.followUp.openSchedule') }}</RouterLink>
                        <RouterLink v-if="row.message.provenance.sessionId && row.message.provenance.evidenceAvailability !== 'deleted'" :to="sessionRoute(row.message.provenance.sessionId)" data-message-open-session class="inline-flex items-center text-ui-accent no-underline hover:underline">{{ t('superAgent.openSession') }}</RouterLink>
                        <span v-if="row.message.provenance.evidenceAvailability && row.message.provenance.evidenceAvailability !== 'available'">{{ evidenceAvailabilityLabel(row.message.provenance.evidenceAvailability) }}</span>
                      </div>
                    </WorkspaceMessage>
                  </li>
                  <WorkspaceFeedbackGroup
                    v-if="hasVisibleFeedbackGroup(row)"
                    :row="row"
                    :folded-turn-id="entry.kind === 'foldedStoppedTurn' ? entry.id : undefined"
                    :assistant-display-name="assistantDisplayName"
                    :feedback="visibleFeedbackFor(row.feedback)"
                    :progress="visibleProgressFor(row.progress)"
                    :tickets="tickets"
                    :active-progress-sources="activeProgressSources"
                    :located-message="locatedMessage"
                    :details="details"
                    :details-panel-id="detailsPanelId"
                    :provider-name="providerName"
                    :progress-text="progressText"
                    :touch="touchWorkspace"
                    :stop-disabled="stopDisabled"
                    :stop-unreachable="stopUnreachable"
                    :sending="sending"
                    :stopped-action-source-id="stoppedActionSourceForProgress(row.message.id)"
                    :on-load-process="loadProcess"
                    :session-route="sessionRoute"
                    @quote="quote"
                    @stop="stop"
                    @re-edit="requestReEdit"
                    @fold="foldStoppedTurn"
                    @toggle-details="toggleDetails"
                  />
                </template>
              </template>
            </template>
          </component>
        </template>
      </ol>
    </template>
    <template #outline>
      <AgentOutline v-if="outline.length" :entries="outline" :active="activeEntry" class="absolute left-1 top-1/2 z-20 max-h-[calc(100%-2rem)] -translate-y-1/2" :class="layout.compact && 'left-2'" @select="locateEntry" />
    </template>
    <template #notices>
      <div v-if="snapshot?.pendingRequests?.length" class="flex max-h-[36dvh] w-full flex-col gap-2 overflow-y-auto overscroll-contain" :aria-label="t('agent.permissions')" role="region">
        <WorkspaceWorkerRequest v-for="request in snapshot.pendingRequests" :key="requestKey(request)" :request="request" :title="tickets.get(request.ticketId)?.title ?? request.sourceTitle" :disabled="!!offlineMachine || machinePresence?.online === false || canRefresh" @refresh="refresh" />
      </div>
      <p v-if="unsupportedAttachments" role="alert" class="m-0 text-sm text-ui-danger">{{ t('superAgent.attachmentsUnsupported') }}</p>
      <div v-if="missingAttachments.length" role="alert" class="text-sm text-ui-text-muted">
        <p class="m-0 mb-1">{{ t('superAgent.reselectAttachments') }}</p>
        <button v-for="file in missingAttachments" :key="file.id" type="button" class="mr-2 inline-flex items-center gap-1" :aria-label="t('composer.removeAttachment', { name: file.name ?? t('composer.pastedText') })" @click="discardMissing(file.id)">{{ file.name ?? t('composer.pastedText') }}<X :size="14" aria-hidden="true" /></button>
      </div>
      <p v-if="offlineMachine" role="status" class="m-0 break-words text-sm text-ui-text-muted">{{ t('desktop.offline', { machine: offlineMachine.name }) }}</p>
      <p v-else-if="error" role="alert" class="m-0 break-words text-sm text-ui-danger">{{ error }} <button v-if="canRefresh" type="button" class="text-ui-accent" @click="refresh">{{ t('errors.retry') }}</button><button v-if="canSendPlain" type="button" class="text-ui-accent" @click="send(true)">{{ t('superAgent.commands.sendText') }}</button></p>
    </template>
    <template #composer>
      <SessionComposer ref="editor" v-model="draft.text" v-model:attachments="attachments" v-model:mentions="mentions" :workspace-agent="commandMenu" :location="location" :connection-status="offlineMachine ? 'offline' : 'connected'" :coordinator-usage="snapshot?.coordinatorUsage" :disabled="!snapshot || saving" :submitting="sending" :submit-blocked="!!offlineMachine || draft.text.trim() === '/' || unsupportedAttachments || !!missingAttachments.length" :can-cancel="!!stopChoices.length && !stopDisabled" :cancel-label="cancelLabel" @cancel="composerStop" @submit="submit">
        <template #before-input>
          <WorkspaceReEditBanner v-if="reEdit" :source-message-id="reEdit.sourceMessageId" :has-stashed-draft="hasStashedDraft" :disabled="sending" :touch="touchWorkspace" @cancel="handleCancelReEdit" />
          <div v-if="quoted" data-composer-quote :data-sa-quote-rail="quotedAccentSlot !== undefined ? 'true' : undefined" :data-sa-accent-slot="quotedAccentSlot" class="mx-3 mt-3 flex items-center gap-2 border-l-2 pl-2 text-xs text-ui-text-muted" :class="quotedAccentSlot !== undefined ? 'sa-ticket-accent sa-ticket-rail' : 'border-ui-accent'">
            <span class="min-w-0 flex-1 truncate">{{ quoteText(quoted) }}</span>
            <button type="button" :aria-label="t('superAgent.clearQuote')" :class="touchWorkspace && 'inline-flex min-h-11 min-w-11 items-center justify-center -my-2 -mr-2'" @click="delete draft.replyTo"><X :size="14" aria-hidden="true" /></button>
          </div>
        </template>
        <template #toolbar>
          <ProjectModelMenu v-if="snapshot" v-model:open="showSettings" :touch="touchWorkspace" :save-error="error" :snapshot="snapshot" :workers="workers" :disabled="busy" :save="saveSettings" @refresh="refresh" />
        </template>
      </SessionComposer>
    </template>
  </SessionConversationPane>
  <UiDialog v-if="choosingStop && stopChoices.length" v-slot="{ close }" :title="t('superAgent.stop.choose')" class="w-[26rem] max-w-[90vw] p-4" @close="choosingStop = false">
    <h2 class="mb-2 font-medium">{{ t('superAgent.stop.choose') }}</h2>
    <button v-for="choice in stopChoices" :key="choice.sourceId" type="button" :disabled="stopDisabled" class="ui-menu-item min-h-11 w-full justify-start" @click="close(); stop(choice)">
      <span class="min-w-0 truncate">{{ quoteText(byId.get(choice.sourceId)!) }}</span>
      <span v-if="stoppableSteps(choice).length > 1 || stoppableSteps(choice)[0]?.sharedTurn" class="shrink-0 text-xs">{{ stopLabel(choice) }}</span>
    </button>
    <UiButton variant="ghost" size="sm" @click="close">{{ t('catalog.cancel') }}</UiButton>
  </UiDialog>
</template>
