<script setup lang="ts">
import type { ConversationTool } from "../../services/agent-conversation.ts"
import { computed } from "vue"
import { historyBody } from "../../services/history-content.ts"
import { readableValue } from "../../services/agent-conversation.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import AgentContent from "./AgentContent.vue"
import AgentTerminal from "./AgentTerminal.vue"
import AgentTextWindow from "./AgentTextWindow.vue"

const props = defineProps<{ tool: ConversationTool; disclosureId?: string; live?: boolean; rawContent?: boolean }>()
// Remote tools still use plain text. A projected body is already a single
// inert text block, and needs its pager instead of another JSON wrapper.
const showRaw = computed(() => {
  const blocks = props.tool.content
  const first = blocks?.[0]
  return props.rawContent && !(blocks?.length === 1 && first?.type === "content" && first.content.type === "text" && historyBody(first.content))
})
</script>

<template>
  <div class="flex min-w-0 flex-col gap-2 text-xs">
    <div v-if="tool.locations?.length" class="font-mono text-ui-text-muted select-text"><div v-for="location in tool.locations" :key="`${location.path}:${location.line}`" class="truncate">{{ location.path }}{{ location.line ? `:${location.line}` : '' }}</div></div>
    <UiScrollArea v-if="tool.rawInput != null" orientation="both" fade-size="sm" class="max-h-64 print:max-h-none">
      <AgentTextWindow section="raw-input" :text="readableValue(tool.rawInput)" class="m-0 whitespace-pre-wrap break-words font-mono select-text" />
    </UiScrollArea>
    <UiScrollArea v-if="showRaw && tool.content?.length" orientation="both" fade-size="sm" class="max-h-64 print:max-h-none">
      <AgentTextWindow section="raw-content" :text="readableValue(tool.content)" class="m-0 whitespace-pre-wrap break-words font-mono select-text" />
    </UiScrollArea>
    <template v-for="(block, index) in showRaw ? [] : tool.content" :key="index">
      <AgentContent v-if="block.type === 'content'" :content="[block.content]" :disclosure-id="`${disclosureId ?? tool.toolCallId}:${index}`" class="text-xs" />
      <AgentTerminal v-else-if="block.type === 'terminal'" :key="block.terminalId" :terminal-id="block.terminalId" :output="tool.terminals?.[block.terminalId]" :live="live" />
      <div v-else-if="block.type === 'diff'" class="overflow-hidden rounded-md border border-ui-border font-mono select-text">
        <div class="truncate border-b border-ui-border px-2 py-1 text-ui-text-muted">{{ block.path }}</div>
        <UiScrollArea orientation="both" fade-size="sm" class="max-h-80 print:max-h-none">
          <AgentTextWindow v-if="block.oldText" :section="`old-${index}`" :text="block.oldText" class="m-0 whitespace-pre-wrap bg-ui-danger/8 px-2 py-1" />
          <AgentTextWindow :section="`new-${index}`" :text="block.newText" class="m-0 whitespace-pre-wrap bg-ui-success/8 px-2 py-1" />
        </UiScrollArea>
      </div>
      <UiScrollArea v-else orientation="both" fade-size="sm" class="max-h-64 print:max-h-none">
        <AgentTextWindow :section="`block-${index}`" :text="readableValue(block)" class="m-0 whitespace-pre-wrap break-words font-mono select-text" />
      </UiScrollArea>
    </template>
    <UiScrollArea v-if="tool.rawOutput != null && !tool.content?.length" orientation="both" fade-size="sm" class="max-h-64 print:max-h-none border-t border-ui-border pt-2">
      <AgentTextWindow section="raw-output" :text="readableValue(tool.rawOutput)" class="m-0 whitespace-pre-wrap break-words font-mono text-ui-text-muted select-text" />
    </UiScrollArea>
  </div>
</template>
