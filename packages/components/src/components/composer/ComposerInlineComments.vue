<script setup lang="ts">
import { ChevronDown, ChevronUp, MessageSquare, X } from "@lucide/vue"
import { reactive } from "vue"
import { useI18n } from "vue-i18n"
import { formatCommentThreadText, threadSummaryBody, type CommentThread } from "../../services/inline-comments.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { useLayoutStore } from "../../stores/layout.ts"

const props = defineProps<{ sessionId: string; threads: readonly CommentThread[]; disabled?: boolean }>()
const { t } = useI18n()
const inlineComments = useInlineCommentsStore()
const layout = useLayoutStore()
const expandedIds = reactive(new Set<string>())
const toggleExpanded = (id: string) => { if (expandedIds.has(id)) expandedIds.delete(id); else expandedIds.add(id) }
</script>

<template>
  <ul v-if="threads.length" class="m-0 flex list-none flex-wrap gap-2 px-3 pt-3 pb-0" :aria-label="t('inlineComments.pendingList')" data-composer-inline-comments>
    <li
      v-for="thread in threads"
      :key="thread.id"
      :data-inline-comment-chip="thread.id"
      :data-comment-active="inlineComments.isThreadActive(thread.id) ? 'true' : undefined"
      class="ui-pop-in squircle-md inline-flex flex-wrap items-center gap-2 overflow-hidden border bg-ui-canvas px-2.5 py-1.5 text-xs ui-motion has-[button:focus-visible]:border-ui-focus"
      :class="[expandedIds.has(thread.id) ? 'w-full' : 'max-w-full', inlineComments.isThreadActive(thread.id) ? 'border-ui-accent bg-ui-accent/10' : 'border-ui-border']"
      @pointerenter="inlineComments.hoveredThreadId = thread.id"
      @pointerleave="inlineComments.hoveredThreadId === thread.id && (inlineComments.hoveredThreadId = null)"
    >
      <MessageSquare :size="14" class="shrink-0 text-ui-accent" aria-hidden="true" />
      <button
        type="button"
        data-inline-comment-locate
        class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left outline-none hover:underline"
        :title="threadSummaryBody(thread) || thread.label"
        @click="inlineComments.locateThread(props.sessionId, thread.id, layout)"
      >
        <span class="font-medium text-ui-text">{{ thread.label }}</span>
        <span v-if="threadSummaryBody(thread)" class="ml-1.5 text-ui-text-muted">{{ threadSummaryBody(thread) }}</span>
      </button>
      <button type="button" data-inline-comment-chip-expand class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted outline-none ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-expanded="expandedIds.has(thread.id)" :aria-label="t(expandedIds.has(thread.id) ? 'agent.collapseText' : 'agent.expandText')" @click="toggleExpanded(thread.id)">
        <component :is="expandedIds.has(thread.id) ? ChevronUp : ChevronDown" :size="12" aria-hidden="true" />
      </button>
      <button type="button" data-inline-comment-chip-remove class="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-ui-text-muted outline-none ui-motion hover:bg-ui-hover hover:text-ui-text" :aria-label="t('composer.removeAttachment', { name: thread.label })" :disabled="disabled" @click="expandedIds.delete(thread.id); inlineComments.removeThread(props.sessionId, thread.id)">
        <X :size="12" aria-hidden="true" />
      </button>
      <pre v-if="expandedIds.has(thread.id)" data-inline-comment-chip-payload class="-mx-2.5 -mb-1.5 mt-0.5 max-h-40 w-[calc(100%+1.25rem)] overflow-auto border-t border-ui-border bg-ui-surface/70 p-2.5 font-mono text-xs leading-5 text-ui-text-muted select-text whitespace-pre-wrap">{{ formatCommentThreadText(thread) }}</pre>
    </li>
  </ul>
</template>
