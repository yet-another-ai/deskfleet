<script setup lang="ts">
import { LoaderCircle } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { DiffModeEnum, DiffView, SplitSide, type DiffFile } from "@git-diff-view/vue"
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage } from "../../services/code-highlight.ts"
import type { CommentThread } from "../../services/inline-comments.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import InlineCommentThread from "../common/InlineCommentThread.vue"
import { gitDiffLineElement, gitDiffLineHighlightStyle, gitDiffLineIndexAt } from "./git-diff-line-view.ts"
import { buildDiffThreadInput, diffCommentTargetKey, diffLineWidgetAnchor, indexDiffLines, isCommentableDiffLine, normalizeDiffSelection, parseGitDiffLines, prepareGitDiff, selectedDiffThreadIndices } from "./git-diff-lines.ts"
import { gitDiffHighlighter } from "./git-diff-highlighter.ts"

const props = withDefaults(defineProps<{
  diff: GitFileDiff | null
  /** A prebuilt review, or null for a plain diff if the worker failed. */
  diffFile?: DiffFile | null
  loading: boolean
  error: string | null
  connected: boolean
  viewMode?: "unified" | "split"
  wrap?: boolean
}>(), { viewMode: "unified", wrap: false })
const { t } = useI18n()
const activePinia = getActivePinia()
const inlineComments = activePinia ? useInlineCommentsStore(activePinia) : undefined
const appearance = activePinia ? useAppearanceStore(activePinia) : undefined
const lines = computed(() => parseGitDiffLines(props.diff?.patch))
const lineIndexes = computed(() => indexDiffLines(lines.value))
const prepared = computed(() => prepareGitDiff(props.diff?.patch))
const root = useTemplateRef<HTMLElement>("root")
const scope = useId()
const diffView = useTemplateRef<{ getDiffFileInstance: () => DiffFile | null }>("diffView")
const lineViewVersion = ref(0)

const diffTheme = computed<"light" | "dark">(() => appearance
  ? (appearance.isDark ? "dark" : "light")
  : (document.documentElement.dataset.theme === "dark" ? "dark" : "light"))

const diffData = computed(() => {
  const diff = props.diff
  if (!diff || !prepared.value.patch) return null
  const fileLang = fileCodeLanguage(diff.path)
  return {
    oldFile: { fileName: diff.path, fileLang, content: diff.oldContent ?? "" },
    newFile: { fileName: diff.path, fileLang, content: diff.newContent ?? "" },
    hunks: [prepared.value.patch],
  }
})
const diffMode = computed(() => props.viewMode === "split" ? DiffModeEnum.Split : DiffModeEnum.Unified)
watch(diffData, () => {
  void nextTick().then(() => { lineViewVersion.value++ })
}, { flush: "post" })

function lineViewOptions() {
  return { file: diffView.value?.getDiffFileInstance(), mode: props.viewMode, lines: lines.value, indexes: lineIndexes.value }
}

const canComment = computed(() => Boolean(props.diff && !props.diff.binary && props.connected && inlineComments))
const threads = computed<CommentThread[]>(() => {
  if (!props.diff || !inlineComments) return []
  return inlineComments.threadsForTarget(props.diff.sessionId, diffCommentTargetKey(props.diff))
})
const activeThread = computed<CommentThread | undefined>(() => {
  const id = inlineComments?.activeThreadId
  const diff = props.diff
  if (!inlineComments || !id || !diff) return undefined
  const thread = inlineComments.findThread(diff.sessionId, id)
  if (!thread || thread.anchor.kind !== "lines" || thread.anchor.targetKey !== diffCommentTargetKey(diff)) return undefined
  return thread
})
const committedIndices = computed(() => (props.diff ? selectedDiffThreadIndices(threads.value, props.diff, lines.value.length) : new Set<number>()))

const drag = ref<{ anchor: number; focus: number } | null>(null)
const lastAnchor = ref<number | null>(null)
const dragSelection = computed(() => (drag.value ? normalizeDiffSelection(lines.value, drag.value.anchor, drag.value.focus) : null))

function isSelectedLine(index: number): boolean {
  if (!isCommentableDiffLine(lines.value[index])) return false
  return committedIndices.value.has(index) || Boolean(dragSelection.value && index >= dragSelection.value.startIndex && index <= dragSelection.value.endIndex)
}
function isActiveLine(index: number): boolean {
  if (!inlineComments) return false
  return threads.value.some(thread => (
    thread.anchor.kind === "lines"
    && inlineComments.isThreadActive(thread.id)
    && index >= thread.anchor.startIndex
    && index <= thread.anchor.endIndex
  ))
}

function openThreadForSelection(anchorIndex: number, focusIndex: number): void {
  const diff = props.diff
  if (!diff || !inlineComments || !canComment.value) return
  const selection = normalizeDiffSelection(lines.value, anchorIndex, focusIndex)
  if (!selection) return
  const existing = threads.value.find(thread => (
    !thread.messages.length
    && thread.anchor.kind === "lines"
    && thread.anchor.startIndex === selection.startIndex
    && thread.anchor.endIndex === selection.endIndex
  ))
  if (existing) {
    inlineComments.activeThreadId = existing.id
    return
  }
  for (const thread of threads.value) inlineComments.discardIfEmpty(diff.sessionId, thread.id)
  inlineComments.createThread(buildDiffThreadInput(diff, lines.value, selection))
}

function lineIndexAt(target: EventTarget | null): number | undefined {
  return gitDiffLineIndexAt(target, lineViewOptions())
}

function onDiffClick(event: MouseEvent): void {
  const index = lineIndexAt(event.target)
  if (index === undefined || !canComment.value || !isCommentableDiffLine(lines.value[index])) return
  if (event.shiftKey && lastAnchor.value !== null) {
    const anchor = lastAnchor.value
    lastAnchor.value = index
    openThreadForSelection(anchor, index)
    return
  }
  lastAnchor.value = index
  openThreadForSelection(index, index)
}
function onDiffPointerDown(event: PointerEvent): void {
  const index = lineIndexAt(event.target)
  if (index === undefined || event.button !== 0 || event.shiftKey || !canComment.value || !isCommentableDiffLine(lines.value[index])) return
  event.preventDefault()
  drag.value = { anchor: index, focus: index }
}
function onDiffPointerOver(event: PointerEvent): void {
  const index = lineIndexAt(event.target)
  if (index === undefined) return
  if (drag.value && isCommentableDiffLine(lines.value[index])) drag.value.focus = index
}
useEventListener("pointerup", () => {
  const current = drag.value
  drag.value = null
  if (!current || current.anchor === current.focus) return
  lastAnchor.value = current.focus
  openThreadForSelection(current.anchor, current.focus)
})
useEventListener("pointercancel", () => { drag.value = null })
watch(() => [props.diff?.repositoryId, props.diff?.path, props.diff?.kind] as const, () => {
  drag.value = null
  lastAnchor.value = null
})

function saveThread(thread: CommentThread, body: string): void {
  if (props.diff && inlineComments) inlineComments.saveDraftBody(props.diff.sessionId, thread.id, body)
}
function replyToThread(thread: CommentThread, body: string): void {
  if (props.diff && inlineComments) inlineComments.addReply(props.diff.sessionId, thread.id, body)
}
function editThreadMessage(thread: CommentThread | undefined, messageId: string, body: string): void {
  if (props.diff && inlineComments && thread) inlineComments.updateMessage(props.diff.sessionId, thread.id, messageId, body)
}
function deleteThreadMessage(thread: CommentThread, messageId: string): void {
  if (props.diff && inlineComments) inlineComments.deleteMessage(props.diff.sessionId, thread.id, messageId)
}
function deleteThread(thread: CommentThread): void {
  if (props.diff && inlineComments) inlineComments.removeThread(props.diff.sessionId, thread.id)
}
function resolveThread(thread: CommentThread): void {
  if (props.diff && inlineComments) inlineComments.resolveThread(props.diff.sessionId, thread.id)
}
function reopenThread(thread: CommentThread): void {
  if (props.diff && inlineComments) inlineComments.reopenThread(props.diff.sessionId, thread.id)
}
function cancelThread(thread: CommentThread): void {
  if (props.diff && inlineComments) inlineComments.discardIfEmpty(props.diff.sessionId, thread.id)
}
function focusThread(thread: CommentThread): void {
  if (inlineComments) inlineComments.activeThreadId = thread.id
}
function hoverThread(threadId: string | null): void {
  if (inlineComments) inlineComments.hoveredThreadId = threadId
}

const inlineWidgetState = ref<{ side: SplitSide; lineNumber: number }>({ side: SplitSide.new, lineNumber: 0 })
const widgetAnchor = computed(() => {
  const thread = activeThread.value
  if (!thread || thread.anchor.kind !== "lines") return null
  return diffLineWidgetAnchor(lines.value, thread.anchor.endIndex)
})
watch(widgetAnchor, (anchor) => {
  inlineWidgetState.value = anchor
    ? { side: anchor.side === "old" ? SplitSide.old : SplitSide.new, lineNumber: anchor.lineNumber }
    : { side: SplitSide.new, lineNumber: 0 }
}, { immediate: true })
watch(prepared, () => { inlineWidgetState.value = { ...inlineWidgetState.value } })

watch([pendingCommentLocate, root, diffView, () => lineViewVersion.value, () => lines.value.length], ([request]) => {
  if (!request || !props.diff || !inlineComments) return
  if (request.sessionId !== props.diff.sessionId || request.comment.kind !== "lines" || request.comment.targetKey !== diffCommentTargetKey(props.diff)) return
  const thread = inlineComments.findThread(props.diff.sessionId, request.id)
  if (!thread) return
  inlineComments.activeThreadId = thread.id
  inlineComments.pulseThread(thread.id)
  const element = root.value ? gitDiffLineElement(root.value, request.comment.startIndex, lineViewOptions()) : null
  if (element) {
    element.scrollIntoView?.({ block: "center", behavior: "smooth" })
    inlineComments.clearLocate(request.seq)
  } else if (root.value && lines.value.length && lineViewVersion.value > 0) {
    inlineComments.clearLocate(request.seq)
  }
}, { immediate: true, flush: "post" })

const selectedLineIndexes = computed(() => {
  const selected = new Set<number>()
  for (let index = 0; index < lines.value.length; index++) if (isSelectedLine(index)) selected.add(index)
  return selected
})
const activeLineIndexes = computed(() => {
  const active = new Set<number>()
  for (let index = 0; index < lines.value.length; index++) if (isActiveLine(index)) active.add(index)
  return active
})
const highlightStyle = computed(() => {
  void lineViewVersion.value
  return gitDiffLineHighlightStyle({
    ...lineViewOptions(),
    scope,
    selected: selectedLineIndexes.value,
    active: activeLineIndexes.value,
  })
})
</script>

<template>
  <div ref="root" :data-git-diff-scope="scope" @click="onDiffClick" @pointerdown="onDiffPointerDown" @pointerover="onDiffPointerOver" @pointerenter.capture="onDiffPointerOver">
    <component :is="'style'" data-git-diff-highlight v-text="highlightStyle" />
    <div v-if="error || !connected" class="border-b border-ui-border px-3 py-2 text-[13px]">
      <p v-if="error" class="m-0 break-words text-ui-danger" role="alert">{{ error }}</p>
      <p v-if="!connected" class="m-0 text-ui-warning" role="status">{{ t('panel.gitPaused') }}</p>
      <p v-if="diff" class="m-0 mt-1 text-ui-text-muted">{{ t('panel.gitStale') }}</p>
    </div>
    <p v-if="loading && !diff" class="m-0 flex items-center gap-2 px-3 py-4 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="16" class="animate-spin" aria-hidden="true" />{{ t('panel.diffLoading') }}</p>
    <p v-else-if="diff?.binary" class="m-0 px-3 py-4 text-sm text-ui-text-muted" role="status">{{ t('panel.binaryDiff') }}</p>
    <p v-else-if="diff && !diff.patch" class="m-0 px-3 py-4 text-sm text-ui-text-muted" role="status">{{ t('panel.emptyDiff') }}</p>
    <div v-else-if="diff" class="git-diff-content">
      <ul v-if="prepared.metadata.length" class="m-0 flex flex-wrap gap-x-3 gap-y-0.5 border-b border-ui-border bg-ui-hover/40 px-3 py-1.5 font-mono text-[11px] text-ui-text-muted" data-git-diff-metadata>
        <li v-for="(line, index) in prepared.metadata" :key="index">{{ line }}</li>
      </ul>
      <DiffView
        v-if="diffData"
        ref="diffView"
        :data="diffFile ? undefined : diffData"
        :diff-file="diffFile ?? undefined"
        :diff-view-mode="diffMode"
        :diff-view-wrap="wrap"
        :diff-view-theme="diffTheme"
        :diff-view-font-size="12"
        :diff-view-highlight="diffFile === undefined || !!diffFile?._getHighlighterName()"
        :register-highlighter="diffFile ? undefined : gitDiffHighlighter"
        :initial-widget-state="inlineWidgetState"
        class="git-diff-view"
      >
        <template #widget>
          <div
            v-if="activeThread"
            class="m-2"
            data-git-inline-comment
            @pointerdown.stop
            @pointerover.stop
            @pointerenter.stop
          >
            <InlineCommentThread
              :thread="activeThread"
              :active="Boolean(inlineComments?.isThreadActive(activeThread.id))"
              :focused="inlineComments?.activeThreadId === activeThread.id"
              @save="saveThread(activeThread, $event)"
              @reply="replyToThread(activeThread, $event)"
              @edit="(messageId, body) => editThreadMessage(activeThread, messageId, body)"
              @delete-message="deleteThreadMessage(activeThread, $event)"
              @delete="deleteThread(activeThread)"
              @resolve="resolveThread(activeThread)"
              @reopen="reopenThread(activeThread)"
              @cancel="cancelThread(activeThread)"
              @focus="focusThread(activeThread)"
              @pointerenter="hoverThread(activeThread.id)"
              @pointerleave="inlineComments?.hoveredThreadId === activeThread.id && hoverThread(null)"
            />
          </div>
        </template>
      </DiffView>
    </div>
    <p v-if="diff?.truncated" class="m-0 border-t border-ui-border px-3 py-2 text-[13px] text-ui-warning" role="status">{{ t('panel.truncatedDiff') }}</p>
    <p v-if="diff?.contextTruncated" class="m-0 border-t border-ui-border px-3 py-2 text-[13px] text-ui-text-muted" role="status" data-git-context-truncated>{{ t('panel.contextTruncated') }}</p>
  </div>
</template>
