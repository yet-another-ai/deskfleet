<script setup lang="ts">
import type { AgentPermission } from "@deskfleet/protocol/agent"
import { Check, ChevronRight, CircleX, ExternalLink, MessageSquarePlus, Send } from "@lucide/vue"
import { CollapsibleRoot, CollapsibleTrigger } from "reka-ui"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useSessionReference } from "../../composables/useSessionReference.ts"
import type { ConversationTool } from "../../services/agent-conversation.ts"
import type { SessionMcpToolCall } from "../../services/session-mcp-tool.ts"
import { useConversationDisclosure } from "../../stores/conversation-reading.ts"
import ProviderIcon from "../common/ProviderIcon.vue"
import SpringCollapse from "../common/SpringCollapse.vue"
import WorkingSpinner from "../common/WorkingSpinner.vue"
import SessionWorkingIndicator from "../sidebar/SessionWorkingIndicator.vue"
import AgentActor from "./AgentActor.vue"
import AgentToolDetails from "./AgentToolDetails.vue"

const props = defineProps<{ tool: ConversationTool; call: SessionMcpToolCall; permission?: AgentPermission; live?: boolean; disclosureId?: string }>()
const { t } = useI18n()
const { state, open } = useSessionReference(() => props.call.target, () => props.call.title)

const actionLabel = computed(() => {
  if (props.call.action === "send") return t(props.call.delivery === "steer" ? "agent.sessionMcp.steered" : "agent.sessionMcp.sent")
  return props.call.provider ? t("agent.sessionMcp.createdWithProvider", { provider: props.call.provider }) : t("agent.sessionMcp.created")
})
const heading = computed(() => props.call.target ? state.value.title : (props.call.title || actionLabel.value))
const subtitle = computed(() => [[state.value.machineName || props.call.machineId, state.value.workspaceName].filter(Boolean).join(" / "), actionLabel.value].filter(Boolean).join(" · "))
const running = computed(() => props.live && (props.tool.status === "pending" || props.tool.status === "in_progress"))
const failed = computed(() => props.tool.status === "failed" || props.call.isError)
const decision = computed(() => props.permission?.state === "resolved" ? props.permission.request.options.find(o => o.optionId === props.permission!.optionId)?.name ?? props.permission.optionId : undefined)
const detailsOpen = useConversationDisclosure(() => `session-mcp:${props.disclosureId ?? props.tool.toolCallId}`)
</script>

<template>
  <article data-session-mcp-card :data-session-mcp-target="call.target?.sessionId" :data-permission-id="permission?.id" class="my-1 min-w-0 overflow-hidden rounded-xl border border-ui-border bg-ui-surface text-sm">
    <header class="flex min-w-0 items-start gap-3 px-4 py-3">
      <div class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-ui-accent/10 text-ui-accent">
        <ProviderIcon v-if="state.providerIcon || state.providerTemplate" :icon="state.providerIcon" :template="state.providerTemplate" :size="18" />
        <MessageSquarePlus v-else-if="call.action === 'create'" :size="18" :stroke-width="1.75" aria-hidden="true" />
        <Send v-else :size="17" :stroke-width="1.75" aria-hidden="true" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <button v-if="call.target && state.canOpen" type="button" data-session-mcp-open class="min-w-0 truncate bg-transparent p-0 text-left font-medium text-ui-text ui-motion cursor-pointer hover:text-ui-accent hover:underline" :title="heading" @click="open" @auxclick="e => e.button === 1 && open(e)">{{ heading }}</button>
          <span v-else class="min-w-0 truncate font-medium text-ui-text" :title="heading">{{ heading }}</span>
          <SessionWorkingIndicator v-if="state.working" :state="state.working" />
        </div>
        <div v-if="subtitle" class="mt-0.5 truncate text-xs text-ui-text-muted" :title="subtitle">{{ subtitle }}</div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <div class="flex flex-col items-end gap-1 text-xs">
          <span v-if="permission?.state === 'pending'" class="ui-badge text-ui-warning">{{ t('agent.awaitingApproval') }}</span>
          <span v-else-if="decision" class="text-ui-text-muted">{{ decision }}<template v-if="permission?.actor?.userId"> · <AgentActor :actor="permission.actor" /></template></span>
          <span v-if="failed" class="inline-flex items-center gap-1 text-ui-danger"><CircleX :size="14" aria-hidden="true" />{{ t('agent.toolStatus.failed') }}</span>
          <span v-else-if="running" class="inline-flex items-center gap-1 text-ui-text-muted" role="status"><WorkingSpinner :size="14" />{{ t(`agent.toolStatus.${tool.status}`) }}</span>
          <span v-else-if="tool.status === 'completed'" class="inline-flex items-center gap-1 text-ui-success"><Check :size="14" aria-hidden="true" />{{ t('agent.toolStatus.completed') }}</span>
        </div>
        <button v-if="call.target && state.canOpenInNewWindow" type="button" data-session-mcp-new-window class="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-accent" :aria-label="t('agent.openInNewWindow')" :title="t('agent.openInNewWindow')" @click="open(undefined, true)"><ExternalLink :size="14" :stroke-width="1.9" aria-hidden="true" /></button>
      </div>
    </header>
    <p v-if="call.prompt" data-session-mcp-prompt class="m-0 line-clamp-3 border-t border-ui-border px-4 py-2 text-xs leading-relaxed text-ui-text-muted whitespace-pre-wrap">{{ call.prompt }}</p>
    <CollapsibleRoot :open="detailsOpen ?? false" @update:open="detailsOpen = $event" class="border-t border-ui-border">
      <CollapsibleTrigger type="button" data-session-mcp-details class="flex w-full cursor-pointer items-center gap-1.5 px-4 py-2 text-left text-xs text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text">
        <ChevronRight :size="13" class="shrink-0 ui-motion" :class="detailsOpen && 'rotate-90'" aria-hidden="true" />{{ t('agent.remoteMcp.details') }}
      </CollapsibleTrigger>
      <SpringCollapse class="ui-collapsible"><AgentToolDetails :tool="tool" :live="live" :raw-content="call.remote" class="border-t border-ui-border p-3" /></SpringCollapse>
    </CollapsibleRoot>
  </article>
</template>
