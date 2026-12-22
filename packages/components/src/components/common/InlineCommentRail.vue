<script setup lang="ts">
import { getActivePinia } from "pinia"
import { computed, nextTick, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { CommentThread } from "../../services/inline-comments.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import InlineCommentThread from "./InlineCommentThread.vue"
import UiScrollArea from "./UiScrollArea.vue"

const props = defineProps<{
  sessionId: string
  targetKeys: readonly string[]
}>()

const { t } = useI18n()
const rootRef = useTemplateRef<HTMLElement>("root")
const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined

function anchorSortKey(thread: CommentThread): number {
  const { anchor } = thread
  return anchor.kind === "region" ? anchor.y * 1000 + anchor.x : anchor.startIndex
}

const threads = computed<CommentThread[]>(() => {
  if (!inlineComments || !props.targetKeys.length) return []
  const keys = new Set(props.targetKeys)
  return inlineComments.threadsForSession(props.sessionId)
    .filter(thread => keys.has(thread.anchor.targetKey))
    .sort((a, b) => {
      const delta = anchorSortKey(a) - anchorSortKey(b)
      return delta !== 0 ? delta : a.createdAt.localeCompare(b.createdAt)
    })
})

function editThreadMessage(threadId: string, messageId: string, body: string): void {
  inlineComments?.updateMessage(props.sessionId, threadId, messageId, body)
}

watch(() => inlineComments?.activeThreadId ?? null, id => {
  if (!id || !threads.value.some(thread => thread.id === id)) return
  void nextTick(() => {
    rootRef.value?.querySelector<HTMLElement>(`[data-thread-id=${JSON.stringify(id)}]`)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
  })
}, { flush: "post" })
</script>

<template>
  <UiScrollArea
    v-if="inlineComments"
    fade-size="sm"
    class="min-h-0 w-72 shrink-0 border-l border-ui-border bg-ui-canvas/40"
    viewport-class="p-3"
    :aria-label="t('inlineComments.sectionTitle')"
    data-inline-comment-rail
  >
    <div v-if="threads.length" ref="root" class="flex flex-col gap-2">
      <InlineCommentThread
        v-for="thread in threads"
        :key="thread.id"
        :thread="thread"
        :active="inlineComments.isThreadActive(thread.id)"
        :focused="inlineComments.activeThreadId === thread.id"
        @save="inlineComments.saveDraftBody(sessionId, thread.id, $event)"
        @reply="inlineComments.addReply(sessionId, thread.id, $event)"
        @edit="(messageId, body) => editThreadMessage(thread.id, messageId, body)"
        @delete-message="inlineComments.deleteMessage(sessionId, thread.id, $event)"
        @delete="inlineComments.removeThread(sessionId, thread.id)"
        @resolve="inlineComments.resolveThread(sessionId, thread.id)"
        @reopen="inlineComments.reopenThread(sessionId, thread.id)"
        @cancel="inlineComments.discardIfEmpty(sessionId, thread.id)"
        @focus="inlineComments.activeThreadId = thread.id"
        @pointerenter="inlineComments.hoveredThreadId = thread.id"
        @pointerleave="inlineComments.hoveredThreadId === thread.id && (inlineComments.hoveredThreadId = null)"
      />
    </div>
    <p v-else class="m-0 py-6 text-center text-xs text-ui-text-faint" data-inline-comment-rail-empty>{{ t("inlineComments.empty") }}</p>
  </UiScrollArea>
</template>
