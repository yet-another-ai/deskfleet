<script setup lang="ts">
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { computed, inject, onBeforeUnmount, provide, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentEvent, AgentInput, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentLiveNotice } from "@deskfleet/protocol/agent-live"
import { groupTranscript, liveTurnStates, type ConversationEntry, type ConversationTurn, type TranscriptEntry } from "../../services/agent-conversation.ts"
import { useConversationProjection } from "../../composables/useConversationProjection.ts"
import { hasLaterHistoryKey, printingConversationKey, useConversationViewport } from "../../composables/useConversationViewport.ts"
import { useTranscriptLocate } from "../../composables/useTranscriptLocate.ts"
import { sessionSearchKey } from "../../composables/useSessionSearch.ts"
import { conversationReadingKey, createConversationReading } from "../../stores/conversation-reading.ts"
import ConversationRowContent from "./ConversationRowContent.vue"
import AgentLiveNotices from "./AgentLiveNotices.vue"
import type { FileTarget } from "@deskfleet/client/files"
import { agentResourceContextKey } from "../../services/agent-resources.ts"
import WorkingSpinner from "../common/WorkingSpinner.vue"

const client = usePlatformClient()
const props = defineProps<{
  events?: AgentEvent[]
  snapshot?: AgentSnapshot
  sessionId?: string
  projection?: ConversationEntry[]
  turns?: readonly ConversationTurn[]
  startupStatus?: string
  unattributedUserLabel?: string
  optimisticInput?: AgentInput
  notices?: AgentLiveNotice[]
  disabled?: boolean
  resourceTarget?: FileTarget
  canFork?: boolean
  forkDisabled?: boolean
  locateEntry?: string
}>()
const emit = defineEmits<{ fork: []; dismissNotice: [id: string] }>()
const sessionId = computed(() => props.sessionId ?? props.snapshot?.session.id)
const resourceActive = ref(true)
watch([sessionId, () => JSON.stringify(props.resourceTarget)], () => { resourceActive.value = true })
const unsubscribe = client.central?.onEvent(event => { if (event.type === "accountChanged") resourceActive.value = false })
onBeforeUnmount(() => unsubscribe?.())
provide(agentResourceContextKey, computed(() => {
  const target = resourceActive.value ? props.resourceTarget : undefined
  return target && sessionId.value ? { target, sessionId: sessionId.value } : undefined
}))
const { t } = useI18n()
const projection = useConversationProjection(() => props.events ?? [], () => props.snapshot)
const previewing = computed(() => {
  const lastSeq = props.events?.at(-1)?.seq
  return !!lastSeq && BigInt(lastSeq) > BigInt(props.snapshot?.session.lastEventSeq || "0")
})
const hasLater = inject(hasLaterHistoryKey, undefined)
const transcript = computed<TranscriptEntry[]>(previous =>
  groupTranscript(props.projection ?? projection.value, props.snapshot, previous, {
    previewing: previewing.value, turns: props.turns, hasLater: hasLater?.value,
  }),
)
const optimisticKey = "initial-session-input"
const optimisticSessions = new Set<string>()
const displayedTranscript = computed<TranscriptEntry[]>(() => {
  const base = transcript.value
  if (props.snapshot && !props.snapshot.inputs.length && props.optimisticInput && !base.some(entry => entry.kind === "input")) {
    optimisticSessions.add(props.snapshot.session.id)
    return [...base, { id: "input-optimistic", kind: "input", input: props.optimisticInput }]
  }
  return base
})
function entryKey(entry: TranscriptEntry): string {
  if (entry.kind === "input" && props.snapshot && optimisticSessions.has(props.snapshot.session.id)) {
    if (entry.id === "input-optimistic" || entry.input.id === props.snapshot.inputs[0]?.id) return optimisticKey
  }
  return entry.id
}
const lastInputId = computed(() => displayedTranscript.value.findLast(entry => entry.kind === "input")?.id)
const liveResponseExists = computed(() => displayedTranscript.value.some(entry => entry.kind === "response" && entry.live))
const startupStatus = computed(() => {
  if (liveResponseExists.value) return undefined
  const snapshot = props.snapshot
  if (!snapshot) return props.startupStatus
  if (snapshot.session.archiveState !== "active") return undefined
  if (snapshot.turns.some(turn => liveTurnStates.includes(turn.state))) return t("agent.working")
  if (snapshot.session.lifecycle === "provisioning") return t("agent.lifecycle.provisioning")
  if (snapshot.runs.at(-1)?.state === "starting") return t("agent.runState.starting")
  return undefined
})
const located = useTranscriptLocate(displayedTranscript, sessionId, () => props.locateEntry)
const sessionSearch = inject(sessionSearchKey, undefined)
const activeSearchMatch = computed(() => sessionSearch?.activeMatch.value)
if (sessionSearch) onBeforeUnmount(sessionSearch.registerTranscript(displayedTranscript))
const reading = inject(conversationReadingKey, undefined)
const fallbackReading = ref(createConversationReading())
watch(sessionId, () => { fallbackReading.value = createConversationReading() })
const readingState = computed(() => reading?.() ?? fallbackReading.value)
provide(conversationReadingKey, () => readingState.value)
const { visible, height, measure, focus, printing, revealIndex } = useConversationViewport(
  displayedTranscript, readingState, entryKey, () => activeSearchMatch.value?.rowId ?? located.value?.rowId,
)
provide(printingConversationKey, printing)
defineExpose({ revealIndex })
</script>

<template>
  <div class="flex flex-col gap-4">
  <slot name="live" />
  <AgentLiveNotices :notices="notices ?? []" @dismiss="emit('dismissNotice', $event)" />
  <ol ref="transcript" :key="sessionId" :style="{ paddingTop: height, overflowAnchor: height ? 'none' : undefined }" class="relative flex flex-col gap-6 text-[15px] leading-[1.65]" :aria-label="t('agent.conversation')">
    <ConversationRowContent :rows="visible" :entry-key="entryKey" :measure="measure" :count="displayedTranscript.length"
      :last-input-id="lastInputId" :unattributed-user-label="unattributedUserLabel" :disabled="disabled" :can-fork="canFork"
      :fork-disabled="forkDisabled" :locate="activeSearchMatch ?? located" @fork="emit('fork')" @focus-row="focus = $event" />
    <li v-if="startupStatus" data-agent-startup-status class="scroll-mt-6">
      <div class="flex items-center gap-2 text-ui-text-muted" role="status">
        <WorkingSpinner :size="16" :stroke-width="2" />
        <span class="ui-shimmer-text">{{ startupStatus }}</span>
      </div>
    </li>
  </ol>
  </div>
</template>
