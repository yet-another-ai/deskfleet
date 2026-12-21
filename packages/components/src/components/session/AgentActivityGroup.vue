<script setup lang="ts">
import SpringCollapse from "../common/SpringCollapse.vue"
import WorkingSpinner from "../common/WorkingSpinner.vue"
import { ChevronRight, Layers } from "@lucide/vue"
import { computed } from "vue"
import { CollapsibleRoot, CollapsibleTrigger } from "reka-ui"
import { useI18n } from "vue-i18n"
import type { ConversationActivityStep } from "../../services/agent-conversation.ts"
import AgentContent from "./AgentContent.vue"
import AgentToolCall from "./AgentToolCall.vue"
import ConversationEntry from "./ConversationEntry.vue"
import SessionStickyHeader from "./SessionStickyHeader.vue"

const props = defineProps<{ steps: ConversationActivityStep[]; live: boolean; lastStepId?: string; expandedToolId?: string }>()
const open = defineModel<boolean>("open", { default: false })
const { t } = useI18n()
const tools = computed(() => props.steps.filter(step => step.kind === "tool"))
const summary = computed(() => {
  const toolCount = tools.value.length
  const thoughtCount = props.steps.length - toolCount
  return [
    toolCount ? t("agent.activity.tools", { n: toolCount }, toolCount) : undefined,
    thoughtCount ? t("agent.activity.thoughts", { n: thoughtCount }, thoughtCount) : undefined,
  ].filter(Boolean).join(" · ")
})
const running = computed(() => props.live && tools.value.some(step => step.tool.status === "pending" || step.tool.status === "in_progress"))
const awaitingApproval = computed(() => tools.value.some(step => step.permission?.state === "pending"))
</script>

<template>
  <CollapsibleRoot v-model:open="open" :data-activity-group="steps[0]?.id" class="text-sm text-ui-text-muted [overflow-anchor:none]">
    <SessionStickyHeader class="z-10">
      <CollapsibleTrigger type="button" data-activity-trigger class="-mx-2 flex min-h-8 w-[calc(100%+1rem)] cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left ui-motion hover:bg-ui-hover hover:text-ui-text">
        <Layers :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
        <span class="min-w-0 truncate">{{ summary }}</span>
        <WorkingSpinner v-if="running" :size="14" :stroke-width="2" :aria-label="t('agent.toolStatus.in_progress')" />
        <span v-if="awaitingApproval" class="ui-badge shrink-0 text-ui-warning">{{ t('agent.awaitingApproval') }}</span>
        <ChevronRight :size="14" :stroke-width="2" class="shrink-0 ui-motion" :class="open && 'rotate-90'" aria-hidden="true" />
      </CollapsibleTrigger>
    </SessionStickyHeader>
    <SpringCollapse class="[--session-tool-top:calc(var(--session-sticky-top,0px)+var(--session-row-h,2rem))]">
      <div class="mt-2 ml-1.5 flex flex-col gap-2 border-l border-ui-border pl-4">
        <ConversationEntry v-for="step in steps" :key="step.id" :id="step.id">
          <AgentToolCall v-if="step.kind === 'tool'" :tool="step.tool" :disclosure-id="step.id" :permission="step.permission" :live="live" :default-open="step.id === expandedToolId" />
          <template v-else>
            <div class="text-xs">{{ t('agent.thinking') }}</div>
            <AgentContent :content="step.content" :disclosure-id="step.id" markdown :final="!live || step.id !== lastStepId" class="mt-1" />
          </template>
        </ConversationEntry>
      </div>
    </SpringCollapse>
  </CollapsibleRoot>
</template>
