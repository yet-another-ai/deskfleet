<script setup lang="ts">
import { ChevronRight, CircleAlert, CircleX } from "@lucide/vue"
import { useIntervalFn, useNow, watchImmediate } from "@vueuse/core"
import { computed, onMounted, ref, useId, useTemplateRef, watch } from "vue"
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from "reka-ui"
import { useI18n } from "vue-i18n"
import type { ConversationActivity, ConversationResponse, ConversationStep } from "../../services/agent-conversation.ts"
import { containsConversationEntry, groupResponseActivity, summarizeTools } from "../../services/agent-conversation.ts"
import { isRemoteMcpTool } from "../../services/remote-mcp-tool.ts"
import { isSessionMcpTool } from "../../services/session-mcp-tool.ts"
import { elapsed, formatDuration } from "../../services/agent-format.ts"
import WorkingSpinner from "../common/WorkingSpinner.vue"
import AgentContent from "./AgentContent.vue"
import AgentPlan from "./AgentPlan.vue"
import AgentToolCall from "./AgentToolCall.vue"
import AgentElicitation from "./AgentElicitation.vue"
import AgentActivityGroup from "./AgentActivityGroup.vue"
import AgentMessageActions from "./AgentMessageActions.vue"
import AgentProtocolActivity from "./AgentProtocolActivity.vue"
import ConversationEntry from "./ConversationEntry.vue"
import { registerMessageCopyText } from "./SessionPaneContextMenu.vue"
import SessionStickyHeader from "./SessionStickyHeader.vue"
import { useConversationDisclosure, useConversationDisclosures } from "../../stores/conversation-reading.ts"
const disclosures = useConversationDisclosures()
const props = defineProps<{ response: ConversationResponse; disabled?: boolean; canFork?: boolean; forkDisabled?: boolean; locateEntry?: string }>()
const emit = defineEmits<{ fork: [] }>()
const { t } = useI18n()
const { now, pause, resume } = useNow({ controls: true, scheduler: callback => useIntervalFn(callback, 1000) })
watchImmediate(() => props.response.live, live => live ? resume() : pause())
const duration = computed(() => {
  const value = elapsed(props.response.startedAt, props.response.live ? now.value.getTime() : props.response.endedAt)
  return value === undefined ? undefined : formatDuration(value)
})
// An assistant message at a page boundary can still be a progress update.
const answer = computed(() => {
  const last = props.response.steps.at(-1)
  return !props.response.live && props.response.turn && !props.response.truncatedEnd && last?.kind === "message" && last.role === "assistant" ? last : undefined
})
const text = computed(() => {
  const content = answer.value?.content ?? props.response.steps.flatMap(step => step.kind === "message" && step.role === "assistant" ? step.content : [])
  return content.flatMap(block => block.type === "text" ? [block.text] : block.type === "resource" && "text" in block.resource ? [block.resource.text] : []).join("\n\n")
})
const root = useTemplateRef<HTMLElement>("root")
onMounted(() => registerMessageCopyText(root.value, () => text.value))
const steps = computed(() => answer.value ? props.response.steps.slice(0, -1) : props.response.steps)
const groupedSteps = computed(() => groupResponseActivity(steps.value))
const lastStepId = computed(() => props.response.steps.at(-1)?.id)
const hasWorkHeader = computed(() => Boolean(props.response.turn && (props.response.live || steps.value.length || duration.value)))
const sessionLabels = computed(() => {
  const labels: Record<string, string> = {}
  function visit(steps: ConversationStep[]): void {
    for (const step of steps) if (step.kind === "subagent") {
      labels[step.session.sessionId] = step.session.title || t("agent.protocol.subagent")
      visit(step.steps)
    }
  }
  visit(props.response.steps)
  return labels
})
const endingToolId = computed(() => {
  const last = props.response.steps.at(-1)
  return !props.response.live && props.response.turn && !props.response.truncatedEnd && last?.kind === "tool" ? last.id : undefined
})
const activities = { get: (id: string) => disclosures()[`activity:${id}`] ?? undefined, set: (id: string, value: boolean) => { disclosures()[`activity:${id}`] = value } }
const toggled = useConversationDisclosure(() => `response:${props.response.id}`)
const workId = useId()
// Keep visible history mounted when the next page supplies the answer.
// This default is local to the mounted row, separate from the reader's choice.
const keepPagedWorkOpen = ref(false)
watch([() => props.response.live, () => props.response.truncatedEnd], ([live, truncated], [wasLive, wasTruncated]) => {
  if (live !== wasLive) toggled.value = null
  keepPagedWorkOpen.value = !live && !wasLive && !!wasTruncated && !truncated
})
const hasPromotedToolCall = computed(() => props.response.steps.some(step => step.kind === "tool" && (isRemoteMcpTool(step.tool) || isSessionMcpTool(step.tool))))
function needsAttention(step: ConversationStep): boolean {
  return step.kind === "elicitation" && step.elicitation.state === "pending"
    || step.kind === "subagent" && (step.session.state?.state === "running" || step.session.state?.state === "requires_action" || step.steps.some(needsAttention))
}
const open = computed(() => props.response.steps.some(needsAttention) || !props.response.turn || (toggled.value ?? (!answer.value || keepPagedWorkOpen.value || hasPromotedToolCall.value)))
// Keep all steps in one keyed list so neither progress messages nor the final answer remount across streaming updates or completion.
const renderedSteps = computed(() => {
  if (open.value) return answer.value ? [...groupedSteps.value, answer.value] : groupedSteps.value
  return answer.value ? [answer.value] : []
})
function stepClass(step: ConversationStep | ConversationActivity, index: number): string[] {
  // Changing an ancestor's margin suppresses scroll anchoring on the answer.
  if (step.id === answer.value?.id) return []
  const classes: string[] = []
  if (index < groupedSteps.value.length - 1) classes.push("pb-2")
  else if (answer.value) classes.push("mb-3")
  if (props.response.turn && !props.response.live) {
    classes.push("border-l border-ui-border pl-4 [--session-sticky-top:calc(var(--session-top-pad,0px)+var(--session-turn-h,2.375rem))]")
  }
  return classes
}
const summary = computed(() => props.response.live ? [] : summarizeTools(props.response.steps).map(({ kind, count }) => t(`agent.summary.${kind}`, { n: count }, count)))
const outcome = computed(() => props.response.last && props.response.turn && ["cancelled", "interrupted", "failed"].includes(props.response.turn.state) ? props.response.turn : undefined)
const thoughts = { has: (id: string) => !!disclosures()[`thought:${id}`], add: (id: string) => { disclosures()[`thought:${id}`] = true }, delete: (id: string) => { disclosures()[`thought:${id}`] = false } }
const toggleThought = (id: string) => thoughts.has(id) ? thoughts.delete(id) : thoughts.add(id)

watchImmediate([() => props.locateEntry, steps], ([id, currentSteps]) => {
  if (!id) return
  for (const step of currentSteps) {
    if (!containsConversationEntry(step, id)) continue
    toggled.value = true
    if (step.kind === "tool") disclosures()[`tool:${step.id}`] = true
    if (step.kind === "message" && step.role === "thought") thoughts.add(step.id)
    const activity = groupedSteps.value.find(group => group.kind === "activity" && group.steps.some(item => item.id === step.id))
    if (activity) activities.set(activity.id, true)
  }
})
</script>

<template>
  <div ref="root" class="group flex flex-col gap-3">
    <!-- Keep surviving answer paragraphs eligible for native scroll anchoring
         when a subagent or tool above them collapses. -->
    <div v-if="hasWorkHeader || renderedSteps.length">
      <template v-if="response.turn">
        <div v-if="response.live" class="flex items-center gap-2 text-ui-text-muted" role="status">
          <WorkingSpinner :size="16" :stroke-width="2" />
          <span class="ui-shimmer-text">{{ duration ? t('agent.workingFor', { duration }) : t('agent.working') }}</span>
        </div>
        <SessionStickyHeader v-else-if="steps.length" :open="open" top="var(--session-top-pad, 0px)" height="var(--session-turn-h, 2.375rem)" class="z-15">
          <button type="button" data-turn-work :aria-expanded="open" :aria-controls="open ? workId : undefined" @click="toggled = !open" class="group/worked -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text">
            <span class="min-w-0 truncate">{{ duration ? t('agent.workedFor', { duration }) : t('agent.worked') }}</span>
            <ChevronRight :size="15" :stroke-width="2" class="shrink-0 opacity-0 ui-motion group-hover/worked:opacity-100 group-focus-visible/worked:opacity-100" :class="open && 'rotate-90 opacity-100'" aria-hidden="true" />
          </button>
        </SessionStickyHeader>
        <p v-else-if="duration" class="m-0 text-ui-text-muted">{{ t('agent.workedFor', { duration }) }}</p>
      </template>
      <div v-if="renderedSteps.length" :id="workId" class="flex flex-col" :class="hasWorkHeader && 'mt-3'">
        <div v-for="(step, index) in renderedSteps" :key="step.id" :class="stepClass(step, index)">
          <ConversationEntry :id="step.kind === 'activity' ? undefined : step.id">
            <AgentActivityGroup v-if="step.kind === 'activity'" :steps="step.steps" :live="response.live" :last-step-id="lastStepId" :expanded-tool-id="endingToolId" :open="activities.get(step.id) ?? step.steps.some(item => item.id === endingToolId)" @update:open="activities.set(step.id, $event)" />
            <AgentToolCall v-else-if="step.kind === 'tool'" :tool="step.tool" :disclosure-id="step.id" :permission="step.permission" :live="response.live" :default-open="step.id === endingToolId" />
            <AgentPlan v-else-if="step.kind === 'plan'" :entries="step.entries" />
            <AgentElicitation v-else-if="step.kind === 'elicitation'" :elicitation="step.elicitation" :disabled="disabled" />
            <AgentProtocolActivity v-else-if="step.kind !== 'message'" :step="step" :live="response.live" :disabled="disabled" :session-labels="sessionLabels" :locate-entry="locateEntry" />
            <CollapsibleRoot v-else-if="step.role === 'thought'" :open="thoughts.has(step.id)" class="text-sm text-ui-text-muted [overflow-anchor:none]" @update:open="toggleThought(step.id)">
              <SessionStickyHeader class="z-10">
                <CollapsibleTrigger type="button" class="group/thought -mx-2 flex min-h-8 w-[calc(100%+1rem)] cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-left ui-motion hover:bg-ui-hover hover:text-ui-text">
                  <span class="min-w-0 truncate">{{ t('agent.thinking') }}</span><ChevronRight :size="14" :stroke-width="2" class="shrink-0 opacity-0 ui-motion group-hover/thought:opacity-100 group-focus-visible/thought:opacity-100" :class="thoughts.has(step.id) && 'rotate-90 opacity-100'" aria-hidden="true" />
                </CollapsibleTrigger>
              </SessionStickyHeader>
              <CollapsibleContent><AgentContent :content="step.content" :disclosure-id="step.id" markdown :final="!response.live || step.id !== lastStepId" class="mt-1.5" /></CollapsibleContent>
            </CollapsibleRoot>
            <AgentContent v-else :content="step.content" :disclosure-id="step.id" markdown :final="!response.live || step.id !== lastStepId" :class="step.id !== answer?.id && 'py-1'" />
          </ConversationEntry>
        </div>
      </div>
    </div>
    <p v-if="summary.length" class="m-0 text-ui-text-muted">{{ summary.join(' \u00b7 ') }}</p>
    <div v-if="outcome" class="flex items-start gap-1.5 text-sm" :class="outcome.state === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted'">
      <CircleX v-if="outcome.state === 'failed'" :size="15" :stroke-width="2" class="mt-0.5 shrink-0" aria-hidden="true" />
      <CircleAlert v-else :size="15" :stroke-width="2" class="mt-0.5 shrink-0" aria-hidden="true" />
      <span class="min-w-0 break-words">{{ t(`agent.turnState.${outcome.state}`) }}<template v-if="outcome.error">: {{ outcome.error }}</template></span>
    </div>
    <AgentMessageActions v-if="!response.live" :text="text" :can-fork="canFork" :fork-disabled="forkDisabled || disabled" @fork="emit('fork')" />
  </div>
</template>
