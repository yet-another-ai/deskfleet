<script lang="ts">
import { defineComponent, type PropType } from "vue"
import type { TranscriptEntry } from "../../services/agent-conversation.ts"
import AgentUserMessage from "./AgentUserMessage.vue"
import AgentResponse from "./AgentResponse.vue"

// Keep the recycling loop in Vue's VDOM renderer. With Vue 3.6 RC the
// equivalent Vapor loop retains subscriptions to detached Markdown trees.
export default defineComponent({
  components: { AgentUserMessage, AgentResponse },
  props: {
    rows: { type: Array as PropType<{ entry: TranscriptEntry; index: number; top?: string }[]>, required: true },
    entryKey: { type: Function as PropType<(entry: TranscriptEntry) => string>, required: true },
    measure: { type: Function as PropType<(element: unknown) => void> },
    count: { type: Number, required: true },
    lastInputId: String,
    unattributedUserLabel: String,
    disabled: Boolean,
    canFork: Boolean,
    forkDisabled: Boolean,
    locate: Object as PropType<{ rowId: string; entryId: string }>,
  },
  emits: ["fork", "focusRow"],
})
</script>

<template>
  <li v-for="{ entry, index, top } in rows" :key="entryKey(entry)" :ref="measure" :data-index="index"
    class="scroll-mt-6 print:!static print:!top-auto" :style="top == null ? undefined : { position: 'absolute', top, width: '100%' }"
    :aria-posinset="index + 1" :aria-setsize="count"
    @focusin="$emit('focusRow', entry.id)" @focusout="$emit('focusRow', undefined)"
    :class="{
      'ui-conversation-input': entry.kind === 'input',
      'ui-conversation-pinned': index === count - 1 || (entry.kind === 'response' && entry.live) || locate?.rowId === entry.id,
    }"
    :data-conversation-row="entry.id"
    :data-conversation-entry="entry.kind === 'input' ? entry.id : undefined">
    <div>
      <AgentUserMessage v-if="entry.kind === 'input'" :input="entry.input" :entry-id="entry.id" :disclosure-id="entryKey(entry)" :animate-send="entry.id === lastInputId" :unattributed-label="unattributedUserLabel" />
      <AgentResponse v-else :response="entry" :disabled="disabled" :can-fork="canFork && index === count - 1" :fork-disabled="forkDisabled"
        :locate-entry="locate?.rowId === entry.id ? locate.entryId : undefined" @fork="$emit('fork')" />
    </div>
  </li>
</template>
