<script setup lang="ts">
import { LoaderCircle } from "@lucide/vue"
import { useMutationObserver } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { DiffModeEnum, DiffView } from "@git-diff-view/vue"
import { computed, nextTick, onMounted, ref, useTemplateRef, watchPostEffect } from "vue"
import { useI18n } from "vue-i18n"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { focusComposerInput, useLineCommentSelection } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage } from "../../services/code-highlight.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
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
  findLine: (el, i) => el.querySelector<HTMLElement>(`[data-line-index="${i}"]`),
})

function lineIndexAt(target: EventTarget | null): number | undefined {
  if (!(target instanceof Element)) return undefined
  const control = target.closest<HTMLElement>("[data-diff-line-select]")
  const raw = control?.getAttribute("data-line-index")
  return raw === null || raw === undefined ? undefined : Number(raw)
}
function onDiffClick(event: MouseEvent): void {
  if (event.target instanceof Element && event.target.closest("button, a, input, textarea")) return
  const index = lineIndexAt(event.target)
  if (index !== undefined) onLineClick(index, event)
}
function onDiffPointerDown(event: PointerEvent): void {
  if (event.target instanceof Element && event.target.closest("button, a, input, textarea")) return
  const index = lineIndexAt(event.target)
  if (index !== undefined) onLinePointerDown(index, event)
}
function onDiffPointerOver(event: PointerEvent): void {
  const index = lineIndexAt(event.target)
  if (index !== undefined) onLinePointerEnter(index)
}

function decorateRows(): void {
  const oldMap = lineIndexes.value.old
  const newMap = lineIndexes.value.new
  const selected = lines.value.map((_, index) => isLineSelected(index))
  const active = lines.value.map((_, index) => isLineActive(index))
  const el = root.value
  if (!el) return
  const seenCells = new Set<HTMLElement>()
  const seenRows = new Set<HTMLElement>()
  for (const cell of el.querySelectorAll<HTMLElement>("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")) {
    const row = cell.closest<HTMLElement>("tr[data-line]")
    if (!row) continue
    const side = cell.dataset.side ?? row.dataset.side
    let index: number | undefined
    if (side === "old" || side === "new") {
      const raw = cell.querySelector<HTMLElement>("[data-line-num]")?.dataset.lineNum
      const lineNumber = raw === undefined ? undefined : Number(raw)
      if (lineNumber !== undefined && Number.isFinite(lineNumber)) index = side === "old" ? oldMap.get(lineNumber) : newMap.get(lineNumber)
    } else if (cell.matches("td.diff-line-old-num")) {
      const raw = cell.querySelector<HTMLElement>("[data-line-num]")?.dataset.lineNum
      const lineNumber = raw === undefined ? undefined : Number(raw)
      if (lineNumber !== undefined && Number.isFinite(lineNumber)) index = oldMap.get(lineNumber)
    } else if (cell.matches("td.diff-line-new-num")) {
      const raw = cell.querySelector<HTMLElement>("[data-line-num]")?.dataset.lineNum
      const lineNumber = raw === undefined ? undefined : Number(raw)
      if (lineNumber !== undefined && Number.isFinite(lineNumber)) index = newMap.get(lineNumber)
    } else {
      const oldRaw = cell.querySelector<HTMLElement>("[data-line-old-num]")?.dataset.lineOldNum
      const newRaw = cell.querySelector<HTMLElement>("[data-line-new-num]")?.dataset.lineNewNum
      const oldNumber = oldRaw === undefined ? undefined : Number(oldRaw)
      const newNumber = newRaw === undefined ? undefined : Number(newRaw)
      if (newNumber !== undefined && Number.isFinite(newNumber)) index = newMap.get(newNumber)
      if (index === undefined && oldNumber !== undefined && Number.isFinite(oldNumber)) index = oldMap.get(oldNumber)
    }
    if (index === undefined) continue
    const line = lines.value[index]!
    const lineNumber = line.after ?? line.before ?? ""
    cell.dataset.diffLineSelect = ""
    cell.dataset.lineIndex = String(index)
    if (selected[index]) cell.dataset.lineSelected = "true"
    else delete cell.dataset.lineSelected
    if (active[index]) cell.dataset.commentActive = "true"
    else delete cell.dataset.commentActive
    cell.setAttribute("aria-label", t("panel.addLineComment", { line: lineNumber }))
    cell.setAttribute("aria-pressed", selected[index] ? "true" : "false")
    cell.setAttribute("role", "button")
    row.dataset.lineIndex = String(index)
    row.dataset.lineKind = line.kind
    seenCells.add(cell)
    seenRows.add(row)
  }
  for (const cell of el.querySelectorAll<HTMLElement>("[data-diff-line-select]")) {
    if (seenCells.has(cell)) continue
    delete cell.dataset.diffLineSelect
    delete cell.dataset.lineIndex
    delete cell.dataset.lineSelected
    delete cell.dataset.commentActive
    cell.removeAttribute("aria-label")
    cell.removeAttribute("aria-pressed")
    cell.removeAttribute("role")
  }
  for (const row of el.querySelectorAll<HTMLElement>("tr[data-line-index]")) {
    if (seenRows.has(row)) continue
    delete row.dataset.lineIndex
    delete row.dataset.lineKind
  }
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
