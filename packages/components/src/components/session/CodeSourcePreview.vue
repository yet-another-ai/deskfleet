<script setup lang="ts">
import { Plus } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { splitLines } from "shiki/core"
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { normalizeLineSelection, pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { fileCodeLanguage, highlighter } from "../../services/code-highlight.ts"
import {
  buildMarkdownBlockThreadInput,
  buildSourceLineThreadInput,
  findIndexedThreadForSelection,
  type CommentThread,
} from "../../services/inline-comments.ts"
import type { PreviewCommentTarget } from "../../services/preview.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import UiScrollArea from "../common/UiScrollArea.vue"

const props = defineProps<{
  content: string
  filename?: string
  requestedLines?: { start: number; end: number }
  compact?: boolean
  commentTarget?: PreviewCommentTarget
  /** Source lines covered by block comments in the sibling Markdown preview. Display only. */
  commentRanges?: readonly { start: number; end: number }[]
  /** Markdown block ranges; when present the gutter selects blocks instead of lines. */
  blockRanges?: readonly { startLine: number; endLine: number }[]
}>()

const { t } = useI18n()
const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
const lineElement = ref<HTMLElement>()
const hoveredLine = ref<number | null>(null)
const root = useTemplateRef<HTMLElement>("root")
const scrollRef = useTemplateRef<InstanceType<typeof UiScrollArea>>("scroll")
const drag = ref<{ anchor: number; focus: number } | null>(null)
const lastAnchor = ref<number | null>(null)
const fileLanguage = computed(() => props.filename ? fileCodeLanguage(props.filename) : undefined)
const lines = computed(() => splitLines(props.content, true).filter(([text]) => text).map(([text]) => ({
  text,
  ending: text.match(/\r?\n$/u)?.[0] ?? "",
})))
const highlightedLines = computed(() => {
  // Local previews may be large; keep them out of synchronous tokenization.
  if (!fileLanguage.value || props.content.length > 200_000) return undefined
  try {
    return highlighter.codeToTokens(props.content, {
      lang: fileLanguage.value,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    }).tokens
  } catch {
    return undefined
  }
})

const canComment = computed(() => Boolean(props.commentTarget && inlineComments))
const blockMode = computed(() => Boolean(props.blockRanges?.length))
const lineBlocks = computed(() => {
  const ranges = props.blockRanges
  if (!ranges?.length) return undefined
  const map = new Array<number>(lines.value.length).fill(-1)
  for (let block = 0; block < ranges.length; block++) {
    const range = ranges[block]!
    for (let line = Math.max(1, range.startLine); line <= Math.min(range.endLine, map.length); line++) map[line - 1] = block
  }
  return map
})
const threads = computed<CommentThread[]>(() => {
  const target = props.commentTarget
  if (!target || !inlineComments) return []
  return inlineComments.threadsForTarget(target.sessionId, target.targetKey)
})
const committedIndices = computed(() => {
  const indices = new Set<number>()
  if (blockMode.value) {
    for (const thread of threads.value) {
      if (thread.anchor.kind !== "blocks" || thread.status === "resolved") continue
      for (let i = Math.max(0, thread.anchor.startIndex); i <= Math.min((props.blockRanges?.length ?? 1) - 1, thread.anchor.endIndex); i++) indices.add(i)
    }
  } else {
    for (const thread of threads.value) {
      if (thread.anchor.kind !== "lines" || thread.status === "resolved") continue
      for (let i = Math.max(0, thread.anchor.startIndex); i <= Math.min(lines.value.length - 1, thread.anchor.endIndex); i++) indices.add(i)
    }
  }
  if (drag.value) {
    const start = Math.min(drag.value.anchor, drag.value.focus)
    const end = Math.max(drag.value.anchor, drag.value.focus)
    for (let i = start; i <= end; i++) indices.add(i)
  }
  return indices
})

const blockAt = (index: number) => lineBlocks.value?.[index] ?? -1
const clampBlock = (index: number) => Math.max(0, Math.min((props.blockRanges?.length ?? 1) - 1, index))
const hoveredBlock = computed(() => blockMode.value && hoveredLine.value !== null ? blockAt(hoveredLine.value) : -1)

function isUnitSelected(unit: number): boolean {
  return committedIndices.value.has(unit)
}
function isUnitActive(unit: number): boolean {
  if (!inlineComments) return false
  return threads.value.some(thread => {
    if (!inlineComments.isThreadActive(thread.id)) return false
    if (blockMode.value) {
      return thread.anchor.kind === "blocks" && unit >= thread.anchor.startIndex && unit <= thread.anchor.endIndex
    }
    return thread.anchor.kind === "lines" && unit >= thread.anchor.startIndex && unit <= thread.anchor.endIndex
  })
}

const rowSelected = (index: number) => blockMode.value ? blockAt(index) >= 0 && isUnitSelected(blockAt(index)) : isUnitSelected(index)
const rowActive = (index: number) => blockMode.value ? blockAt(index) >= 0 && isUnitActive(blockAt(index)) : isUnitActive(index)
const rowHover = (index: number) => blockMode.value ? blockAt(index) === hoveredBlock.value : hoveredLine.value === index
const rowLabel = (index: number) => blockMode.value
  ? t("files.addBlockComment", { block: props.blockRanges?.[blockAt(index)]?.startLine ?? index + 1 })
  : t("panel.addLineComment", { line: index + 1 })

function openThreadForSelection(startIndex: number, endIndex: number): void {
  const target = props.commentTarget
  if (!target || !inlineComments) return
  if (blockMode.value) {
    if (!props.blockRanges?.length) return
    const start = clampBlock(Math.min(startIndex, endIndex)), end = clampBlock(Math.max(startIndex, endIndex))
    const existing = findIndexedThreadForSelection(threads.value, "blocks", { startIndex: start, endIndex: end })
    if (existing) { inlineComments.activeThreadId = existing.id; return }
    for (const thread of threads.value) inlineComments.discardIfEmpty(target.sessionId, thread.id)
    inlineComments.createThread(buildMarkdownBlockThreadInput({
      target,
      source: props.content,
      blocks: props.blockRanges,
      selection: { startIndex: start, endIndex: end },
    }))
    return
  }
  const selection = normalizeLineSelection(lines.value.length, startIndex, endIndex)
  if (!selection) return
  const existing = findIndexedThreadForSelection(threads.value, "lines", selection)
  if (existing) { inlineComments.activeThreadId = existing.id; return }
  for (const thread of threads.value) inlineComments.discardIfEmpty(target.sessionId, thread.id)
  inlineComments.createThread(buildSourceLineThreadInput({ target, lines: lines.value, selection }))
}

function gutterDown(index: number, event: PointerEvent): void {
  if (event.button !== 0 || event.shiftKey || !canComment.value) return
  event.preventDefault()
  if (blockMode.value) {
    const block = blockAt(index)
    if (block < 0) return
    drag.value = { anchor: block, focus: block }
    return
  }
  drag.value = { anchor: index, focus: index }
}
function gutterEnter(index: number): void {
  hoveredLine.value = index
  if (!drag.value) return
  if (blockMode.value) {
    const block = blockAt(index)
    if (block >= 0) drag.value.focus = block
    return
  }
  drag.value.focus = index
}
function gutterClick(index: number, event: MouseEvent): void {
  if (!canComment.value) return
  if (blockMode.value) {
    const block = blockAt(index)
    if (block < 0) return
    openThreadForSelection(event.shiftKey && lastAnchor.value !== null ? lastAnchor.value : block, block)
    lastAnchor.value = block
    return
  }
  openThreadForSelection(event.shiftKey && lastAnchor.value !== null ? lastAnchor.value : index, index)
  lastAnchor.value = index
}
useEventListener("pointerup", () => {
  const current = drag.value
  drag.value = null
  if (current && current.anchor !== current.focus) {
    lastAnchor.value = current.focus
    openThreadForSelection(current.anchor, current.focus)
  }
})
useEventListener("pointercancel", () => { drag.value = null })
watch(() => [props.commentTarget?.targetKey, props.content, props.blockRanges] as const, () => {
  drag.value = null
  lastAnchor.value = null
})

const rowBg = (index: number) =>
  rowActive(index)
    ? "bg-ui-accent/28"
    : rowSelected(index)
      ? (rowHover(index) ? "bg-ui-accent/22" : "bg-ui-accent/15")
      : rowHover(index)
        ? "bg-ui-hover/50"
        : blockCommentLine(index)
          ? "bg-ui-accent/10"
          : props.requestedLines && index + 1 >= props.requestedLines.start && index + 1 <= props.requestedLines.end && "bg-ui-hover"

function blockCommentLine(index: number): boolean {
  const line = index + 1
  return Boolean(props.commentRanges?.some(range => line >= range.start && line <= range.end))
}

async function scrollToRequestedLine(): Promise<void> {
  if (!props.requestedLines) return
  await nextTick()
  lineElement.value?.scrollIntoView({ block: "center" })
}

onMounted(() => { void scrollToRequestedLine() })
watch(() => [props.requestedLines?.start, props.requestedLines?.end, props.content] as const, () => {
  void scrollToRequestedLine()
})

function viewport(): HTMLElement | null {
  return scrollRef.value?.viewportElement ?? null
}

function topLine(): number | undefined {
  const element = viewport()
  const lineNodes = root.value?.querySelectorAll<HTMLElement>("[data-line]")
  if (!element || !lineNodes?.length) return undefined
  const target = element.scrollTop + 8
  let low = 0, high = lineNodes.length - 1, found = 0
  while (low <= high) {
    const mid = (low + high) >> 1
    if (lineNodes[mid]!.offsetTop <= target) { found = mid; low = mid + 1 } else high = mid - 1
  }
  return found + 1
}

function scrollToLine(line: number): void {
  const element = viewport()
  const target = root.value?.querySelector<HTMLElement>(`[data-line="${line}"]`)
  if (!element || !target) return
  element.scrollTop = Math.max(0, target.offsetTop - Math.floor(element.clientHeight / 3))
}

watch([pendingCommentLocate, () => props.blockRanges, () => props.commentTarget?.targetKey], ([request]) => {
  const target = props.commentTarget
  if (!request || !target || !inlineComments || request.comment.targetKey !== target.targetKey) return
  if (request.comment.kind === "blocks") {
    const block = props.blockRanges?.[request.comment.startIndex]
    if (!block) return
    scrollToLine(block.startLine)
  } else if (request.comment.kind === "lines") {
    scrollToLine(request.comment.startIndex + 1)
  } else return
  inlineComments.activeThreadId = request.id
  inlineComments.pulseThread(request.id)
  inlineComments.clearLocate(request.seq)
}, { immediate: true, flush: "post" })

defineExpose({
  get viewportElement(): HTMLElement | null { return viewport() },
  topLine,
  scrollToLine,
})
</script>

<template>
  <UiScrollArea
    ref="scroll"
    orientation="both"
    :fade-size="compact ? 'sm' : undefined"
    :class="compact ? 'max-h-[60vh]' : 'min-h-0 flex-1'"
  >
    <div ref="root" class="relative flex w-max min-w-full font-mono text-xs leading-5 tab-4" :class="compact ? 'py-2.5' : 'py-3'" @pointerleave="hoveredLine = null">
      <div v-if="canComment" class="flex shrink-0 flex-col select-none">
        <button v-for="(_, index) in lines" :key="index" type="button" data-source-line-select :data-line-selected="rowSelected(index) ? 'true' : undefined" :data-comment-active="rowActive(index) ? 'true' : undefined" :aria-label="rowLabel(index)" :aria-pressed="rowSelected(index)" class="group/line relative flex h-5 min-w-14 cursor-pointer items-center justify-end border-0 bg-transparent pr-3 pl-7 font-inherit text-inherit leading-5 ui-motion focus-visible:bg-ui-hover focus-visible:outline-none" :class="[rowBg(index), rowActive(index) ? 'shadow-[inset_3px_0_0_var(--ui-color-accent)]' : rowSelected(index) && 'shadow-[inset_2px_0_0_var(--ui-color-accent)]']" @pointerdown="gutterDown(index, $event)" @pointerenter="gutterEnter(index)" @click="gutterClick(index, $event)">
          <span class="pointer-events-none absolute left-1.5 top-1/2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded bg-ui-action text-ui-action-text opacity-0 ui-motion group-hover/line:opacity-100 group-focus-visible/line:opacity-100" :class="(rowSelected(index) || rowHover(index)) && 'opacity-100'" aria-hidden="true"><Plus :size="11" :stroke-width="2.5" /></span>
          <span class="text-right text-ui-text-faint tabular-nums select-none" aria-hidden="true">{{ index + 1 }}</span>
        </button>
      </div>
      <pre class="m-0 min-w-0 flex-1 whitespace-pre select-text"><code class="block"><span
        v-for="(line, index) in lines"
        :key="index"
        :ref="index + 1 === requestedLines?.start ? (element: any) => { lineElement = element } : undefined"
        :data-line="index + 1"
        :data-line-selected="rowSelected(index) ? 'true' : undefined"
        :data-comment-active="rowActive(index) ? 'true' : undefined"
        class="block h-5 leading-5"
        :class="[canComment ? 'pr-4 pl-3' : [compact ? 'px-3' : 'px-4', 'before:mr-3 before:inline-block before:min-w-8 before:text-right before:text-ui-text-faint before:tabular-nums before:content-[attr(data-line)] before:select-none'], rowBg(index)]"
        @pointerenter="canComment && gutterEnter(index)"
      ><template v-if="highlightedLines"><span v-for="(token, tokenIndex) in highlightedLines[index]" :key="tokenIndex" :style="token.htmlStyle">{{ token.content }}</span>{{ line.ending }}</template><template v-else>{{ line.text }}</template></span></code></pre>
    </div>
  </UiScrollArea>
</template>
