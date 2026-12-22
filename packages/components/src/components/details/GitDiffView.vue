<script setup lang="ts">
import { LoaderCircle } from "@lucide/vue"
import { useMutationObserver } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { DiffModeEnum, DiffView, type DiffFile } from "@git-diff-view/vue"
import { computed, nextTick, onMounted, ref, useTemplateRef, watchPostEffect } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { focusComposerInput, useLineCommentSelection } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage } from "../../services/code-highlight.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { createGitDiffLineDom } from "./git-diff-line-dom.ts"
import { diffCommentTargetKey, indexDiffLines, isCommentableDiffLine, parseGitDiffLines, prepareGitDiff, selectedDiffLineIndices, syncDiffAttachments } from "./git-diff-lines.ts"
import { gitDiffHighlighter } from "./git-diff-highlighter.ts"

const props = withDefaults(defineProps<{
  diff: GitFileDiff | null
  loading: boolean
  error: string | null
  connected: boolean
  viewMode?: "unified" | "split"
  wrap?: boolean
}>(), { viewMode: "unified", wrap: false })
const { t } = useI18n()
const activePinia = getActivePinia()
const agents = activePinia ? useAgentSessionsStore(activePinia) : undefined
const lines = computed(() => parseGitDiffLines(props.diff?.patch))
const lineIndexes = computed(() => indexDiffLines(lines.value))
const prepared = computed(() => prepareGitDiff(props.diff?.patch))
const root = useTemplateRef<HTMLElement>("root")
const diffView = useTemplateRef<{ getDiffFileInstance: () => DiffFile | null }>("diffView")
const lineDom = createGitDiffLineDom({
  root: () => root.value,
  diffFile: () => diffView.value?.getDiffFileInstance(),
  lines: () => lines.value,
  lineIndexes: () => lineIndexes.value,
  commentLabel: lineNumber => t("panel.addLineComment", { line: lineNumber }),
})

const diffTheme = ref<"light" | "dark">("light")
function syncTheme(): void {
  diffTheme.value = document.documentElement.dataset.theme === "dark" ? "dark" : "light"
}
syncTheme()
useMutationObserver(document.documentElement, syncTheme, { attributes: true, attributeFilter: ["data-theme"] })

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

const canComment = computed(() => Boolean(props.diff && !props.diff.binary && props.connected && agents))
const committedIndices = computed(() => (props.diff && agents ? selectedDiffLineIndices(agents.draftAttachments[props.diff.sessionId] ?? [], props.diff, lines.value) : new Set<number>()))

function commitIndices(next: Set<number>): void {
  if (!props.diff || !agents) return
  agents.draftAttachments[props.diff.sessionId] = syncDiffAttachments(agents.draftAttachments[props.diff.sessionId] ?? [], props.diff, lines.value, next)
  if (next.size) focusComposerInput()
}

const { isLineSelected, isLineActive, onLinePointerDown, onLinePointerEnter, onLineClick } = useLineCommentSelection({
  enabled: canComment,
  lineCount: () => lines.value.length,
  committedIndices,
  isCommentable: index => isCommentableDiffLine(lines.value[index]),
  commitIndices,
  resetSource: () => [props.diff?.repositoryId, props.diff?.path, props.diff?.kind] as const,
  attachments: () => (props.diff && agents ? agents.draftAttachments[props.diff.sessionId] ?? [] : []),
  targetKey: () => (props.diff ? diffCommentTargetKey(props.diff) : undefined),
  root,
  findLine: (_el, index) => lineDom.lineElement(index),
})

function onDiffClick(event: MouseEvent): void {
  const index = lineDom.lineIndexAt(event.target)
  if (index !== undefined) onLineClick(index, event)
}
function onDiffPointerDown(event: PointerEvent): void {
  const index = lineDom.lineIndexAt(event.target)
  if (index !== undefined) onLinePointerDown(index, event)
}
function onDiffPointerOver(event: PointerEvent): void {
  const index = lineDom.lineIndexAt(event.target)
  if (index !== undefined) onLinePointerEnter(index)
}

function decorateRows(): void {
  const selected = new Set<number>()
  const active = new Set<number>()
  for (let index = 0; index < lines.value.length; index++) {
    if (isLineSelected(index)) selected.add(index)
    if (isLineActive(index)) active.add(index)
  }
  lineDom.decorate(selected, active)
}

watchPostEffect(decorateRows)
onMounted(() => { void nextTick().then(decorateRows) })
useMutationObserver(root, decorateRows, { childList: true, subtree: true })
</script>

<template>
  <div ref="root" @click="onDiffClick" @pointerdown="onDiffPointerDown" @pointerover="onDiffPointerOver" @pointerenter.capture="onDiffPointerOver">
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
        :data="diffData"
        :diff-view-mode="diffMode"
        :diff-view-wrap="wrap"
        :diff-view-theme="diffTheme"
        :diff-view-font-size="12"
        :diff-view-highlight="true"
        :register-highlighter="gitDiffHighlighter"
        class="git-diff-view"
      />
    </div>
    <p v-if="diff?.truncated" class="m-0 border-t border-ui-border px-3 py-2 text-[13px] text-ui-warning" role="status">{{ t('panel.truncatedDiff') }}</p>
  </div>
</template>
