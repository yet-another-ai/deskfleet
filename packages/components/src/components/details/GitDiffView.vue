<script setup lang="ts">
import { LoaderCircle } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { DiffModeEnum, DiffView, type DiffFile } from "@git-diff-view/vue"
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage } from "../../services/code-highlight.ts"
import type { CommentThread } from "../../services/inline-comments.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import InlineCommentThread from "../common/InlineCommentThread.vue"
import UiButton from "../common/UiButton.vue"
import { gitDiffLineElement, gitDiffLineHighlightStyle, gitDiffLineIndexAt } from "./git-diff-line-view.ts"
import { buildDiffThreadExtendData, buildDiffThreadInput, diffCommentTargetKey, findDiffThreadForSelection, indexDiffLines, isCommentableDiffLine, normalizeDiffSelection, parseGitDiffLines, prepareGitDiff, selectedDiffThreadIndices } from "./git-diff-lines.ts"
import { gitDiffHighlighter } from "./git-diff-highlighter.ts"
import type { DiffCollapseCandidate } from "./git-diff-review.ts"
import { useGitDiffWorker } from "./useGitDiffWorker.ts"
import { usePreparedGitDiff } from "./usePreparedGitDiff.ts"

const props = withDefaults(defineProps<{
  diff: GitFileDiff | null
  /** A prebuilt review, or null for a plain diff if the worker failed. */
  diffFile?: DiffFile | null
  /** Shared background diff worker; defaults to a lazy per-view worker when `diffFile` is omitted. */
  prepare?: ReturnType<typeof useGitDiffWorker>
  /** Optional file metadata so deleted/large files fold immediately before inspecting patch lines. */
  change?: DiffCollapseCandidate | null
  /** Key identifying the logical target so user-expanded large diffs fold again on file/commit switch. */
  resetKey?: string | null
  /** Fold large, generated/lockfile, and deleted text diffs behind Load diff by default. */
  collapsible?: boolean
  loading: boolean
  error: string | null
  connected: boolean
  viewMode?: "unified" | "split"
  wrap?: boolean
  /** When false, the diff is read-only (e.g. historical Commit Graph patches). */
  commentable?: boolean
}>(), { viewMode: "unified", wrap: false, commentable: true, collapsible: true })
const emit = defineEmits<{ ready: [] }>()
const { t } = useI18n()
const activePinia = getActivePinia()
const inlineComments = activePinia ? useInlineCommentsStore(activePinia) : undefined
const appearance = activePinia ? useAppearanceStore(activePinia) : undefined
const workerPrepare = props.diffFile !== undefined ? undefined : (props.prepare ?? useGitDiffWorker())
const { rendered, preparing, collapseReason, forceLoad } = usePreparedGitDiff(
  () => props.diffFile !== undefined ? null : props.diff,
  {
    prepare: workerPrepare,
    collapsible: () => props.collapsible && props.diffFile === undefined,
    change: () => props.change,
    resetKey: () => props.resetKey,
  },
)
const displayedDiff = computed<GitFileDiff | null>(() =>
  props.diffFile !== undefined ? props.diff : (rendered.value?.diff ?? null),
)
const displayedDiffFile = computed<DiffFile | null | undefined>(() =>
  props.diffFile !== undefined ? props.diffFile : rendered.value?.file,
)
const busy = computed(() => props.loading || (props.diffFile === undefined && preparing.value))
const lines = computed(() => parseGitDiffLines(displayedDiff.value?.patch))
const lineIndexes = computed(() => indexDiffLines(lines.value))
const prepared = computed(() => prepareGitDiff(displayedDiff.value?.patch))
const root = useTemplateRef<HTMLElement>("root")
watch(() => Boolean(root.value && !busy.value), ready => {
  if (ready) emit("ready")
}, { flush: "post" })
const scope = useId()
const diffView = useTemplateRef<{ getDiffFileInstance: () => DiffFile | null }>("diffView")
const lineViewVersion = ref(0)

const diffTheme = computed<"light" | "dark">(() => appearance
  ? (appearance.isDark ? "dark" : "light")
  : (document.documentElement.dataset.theme === "dark" ? "dark" : "light"))

const diffData = computed(() => {
  const diff = displayedDiff.value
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

// Existing threads stay editable on a stale/disconnected diff; only new selections
// require a live connection so comments stay anchored to current line numbers.
const canMutateThreads = computed(() => Boolean(props.commentable && displayedDiff.value && !displayedDiff.value.binary && inlineComments))
const canComment = computed(() => Boolean(canMutateThreads.value && props.connected))
const threads = computed<CommentThread[]>(() => {
  // Read-only surfaces (Commit Graph) must not bind shared session threads whose
  // patch indices belong to a different diff with the same path/kind key.
  if (!props.commentable || !displayedDiff.value || !inlineComments) return []
  return inlineComments.threadsForTarget(displayedDiff.value.sessionId, diffCommentTargetKey(displayedDiff.value))
})
const visibleThreads = computed(() => threads.value.filter(thread => thread.status !== "resolved" || inlineComments?.activeThreadId === thread.id))
const threadExtendData = computed(() => buildDiffThreadExtendData(visibleThreads.value, lines.value))
const committedIndices = computed(() => (displayedDiff.value ? selectedDiffThreadIndices(threads.value, displayedDiff.value, lines.value.length) : new Set<number>()))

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
  const diff = displayedDiff.value
  if (!diff || !inlineComments || !canMutateThreads.value) return
  const selection = normalizeDiffSelection(lines.value, anchorIndex, focusIndex)
  if (!selection) return
  const existing = findDiffThreadForSelection(threads.value, selection)
  if (existing) {
    inlineComments.activeThreadId = existing.id
    return
  }
  if (!canComment.value) return
  for (const thread of threads.value) inlineComments.discardIfEmpty(diff.sessionId, thread.id)
  inlineComments.createThread(buildDiffThreadInput(diff, lines.value, selection))
}

function lineIndexAt(target: EventTarget | null): number | undefined {
  return gitDiffLineIndexAt(target, lineViewOptions())
}

function onDiffClick(event: MouseEvent): void {
  const index = lineIndexAt(event.target)
  if (index === undefined || !canMutateThreads.value || !isCommentableDiffLine(lines.value[index])) return
  if (event.shiftKey && lastAnchor.value !== null) {
    if (!canComment.value) return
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
watch(() => [displayedDiff.value?.repositoryId, displayedDiff.value?.path, displayedDiff.value?.kind] as const, () => {
  drag.value = null
  lastAnchor.value = null
})

function saveThread(thread: CommentThread, body: string): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.saveDraftBody(displayedDiff.value.sessionId, thread.id, body)
}
function replyToThread(thread: CommentThread, body: string): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.addReply(displayedDiff.value.sessionId, thread.id, body)
}
function editThreadMessage(thread: CommentThread | undefined, messageId: string, body: string): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments && thread) inlineComments.updateMessage(displayedDiff.value.sessionId, thread.id, messageId, body)
}
function deleteThreadMessage(thread: CommentThread, messageId: string): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.deleteMessage(displayedDiff.value.sessionId, thread.id, messageId)
}
function deleteThread(thread: CommentThread): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.removeThread(displayedDiff.value.sessionId, thread.id)
}
function resolveThread(thread: CommentThread): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.resolveThread(displayedDiff.value.sessionId, thread.id)
}
function reopenThread(thread: CommentThread): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.reopenThread(displayedDiff.value.sessionId, thread.id)
}
function cancelThread(thread: CommentThread): void {
  if (canMutateThreads.value && displayedDiff.value && inlineComments) inlineComments.discardIfEmpty(displayedDiff.value.sessionId, thread.id)
}
function focusThread(thread: CommentThread): void {
  if (inlineComments) inlineComments.activeThreadId = thread.id
}
function hoverThread(threadId: string | null): void {
  if (inlineComments) inlineComments.hoveredThreadId = threadId
}

watch([pendingCommentLocate, root, diffView, () => lineViewVersion.value, () => lines.value.length], ([request]) => {
  if (!request || !props.commentable || !displayedDiff.value || !inlineComments) return
  if (request.sessionId !== displayedDiff.value.sessionId || request.comment.kind !== "lines" || request.comment.targetKey !== diffCommentTargetKey(displayedDiff.value)) return
  const thread = inlineComments.findThread(displayedDiff.value.sessionId, request.id)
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
      <p v-if="displayedDiff" class="m-0 mt-1 text-ui-text-muted">{{ t('panel.gitStale') }}</p>
    </div>
    <div
      v-if="collapseReason && !loading && !error"
      class="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-ui-text-muted"
      data-git-diff-prompt
    >
      <span class="min-w-0 break-words">{{ t(`panel.collapseReason.${collapseReason}`) }}</span>
      <UiButton variant="default" size="sm" :label="t('panel.loadDiff')" data-git-load-diff @click="forceLoad = true">{{ t("panel.loadDiff") }}</UiButton>
    </div>
    <p v-else-if="busy && !displayedDiff" class="m-0 flex items-center gap-2 px-3 py-4 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="16" class="animate-spin" aria-hidden="true" />{{ t('panel.diffLoading') }}</p>
    <p v-else-if="displayedDiff?.binary" class="m-0 px-3 py-4 text-sm text-ui-text-muted" role="status">{{ t('panel.binaryDiff') }}</p>
    <p v-else-if="displayedDiff && !displayedDiff.patch" class="m-0 px-3 py-4 text-sm text-ui-text-muted" role="status">{{ t('panel.emptyDiff') }}</p>
    <div v-else-if="displayedDiff" class="git-diff-content">
      <ul v-if="prepared.metadata.length" class="m-0 flex flex-wrap gap-x-3 gap-y-0.5 border-b border-ui-border bg-ui-hover/40 px-3 py-1.5 font-mono text-[11px] text-ui-text-muted" data-git-diff-metadata>
        <li v-for="(line, index) in prepared.metadata" :key="index">{{ line }}</li>
      </ul>
      <DiffView
        v-if="diffData"
        ref="diffView"
        :data="displayedDiffFile ? undefined : diffData"
        :diff-file="displayedDiffFile ?? undefined"
        :diff-view-mode="diffMode"
        :diff-view-wrap="wrap"
        :diff-view-theme="diffTheme"
        :diff-view-font-size="12"
        :diff-view-highlight="displayedDiffFile === undefined || !!displayedDiffFile?._getHighlighterName()"
        :register-highlighter="displayedDiffFile ? undefined : gitDiffHighlighter"
        :extend-data="threadExtendData"
        class="git-diff-view"
      >
        <template #extend="{ data }">
          <div
            v-for="thread in (data as { threads: CommentThread[] }).threads"
            :key="thread.id"
            class="m-2"
            data-git-inline-comment
            @pointerdown.stop
            @pointerover.stop
            @pointerenter.stop
          >
            <InlineCommentThread
              :thread="thread"
              :active="Boolean(inlineComments?.isThreadActive(thread.id))"
              :focused="inlineComments?.activeThreadId === thread.id"
              @save="saveThread(thread, $event)"
              @reply="replyToThread(thread, $event)"
              @edit="(messageId, body) => editThreadMessage(thread, messageId, body)"
              @delete-message="deleteThreadMessage(thread, $event)"
              @delete="deleteThread(thread)"
              @resolve="resolveThread(thread)"
              @reopen="reopenThread(thread)"
              @cancel="cancelThread(thread)"
              @focus="focusThread(thread)"
              @pointerenter="hoverThread(thread.id)"
              @pointerleave="inlineComments?.hoveredThreadId === thread.id && hoverThread(null)"
            />
          </div>
        </template>
      </DiffView>
    </div>
    <p v-if="displayedDiff?.truncated" class="m-0 border-t border-ui-border px-3 py-2 text-[13px] text-ui-warning" role="status">{{ t('panel.truncatedDiff') }}</p>
    <p v-if="displayedDiff?.contextTruncated" class="m-0 border-t border-ui-border px-3 py-2 text-[13px] text-ui-text-muted" role="status" data-git-context-truncated>{{ t('panel.contextTruncated') }}</p>
  </div>
</template>
