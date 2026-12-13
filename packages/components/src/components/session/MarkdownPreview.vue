<script setup lang="ts">
import { useMutationObserver, useResizeObserver } from "@vueuse/core"
import type { FilesApi } from "@deskfleet/client/files"
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import { countLines } from "../../services/composer-attachments.ts"
import { focusComposerInput, hoveredCommentId, pendingCommentLocate, pulseComment, pulsedCommentId, selectedCommentBlockIndices, syncBlockCommentAttachments, useBlockCommentSelection, useCommentSessionStore } from "../../composables/useInlineComments.ts"
import { markdownBlockMatches, markdownBlockRanges, markdownSourceLines, MAX_MARKDOWN_COMMENT_BLOCKS } from "../../services/markdown-blocks.ts"
import type { PreviewCommentTarget } from "../../services/preview.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import MarkdownBlockCommentRail, { type MarkdownBlockCommentRow } from "./MarkdownBlockCommentRail.vue"

const AgentMarkdown = defineAsyncComponent(() => import("./AgentMarkdown.vue"))

const props = defineProps<{
  text: string
  api?: FilesApi
  basePath?: string
  compact?: boolean
  commentTarget?: PreviewCommentTarget
}>()

const emit = defineEmits<{
  scroll: [line: number]
  ranges: [ranges: { start: number; end: number }[]]
  ready: []
}>()

const scrollRef = useTemplateRef<InstanceType<typeof UiScrollArea>>("scroll")
const surface = useTemplateRef<HTMLElement>("surface")
const blocks = computed(() => markdownBlockRanges(props.text))
const rows = shallowRef<MarkdownBlockCommentRow[]>([])
const hoveredBlock = ref<number | null>(null)
let tagGeneration = 0

const agents = useCommentSessionStore()
const canComment = computed(() => Boolean(props.commentTarget && agents))
const selectedBlocks = computed(() => {
  const target = props.commentTarget
  return target && agents
    ? selectedCommentBlockIndices(agents.draftAttachments[target.sessionId] ?? [], target.targetKey, blocks.value.length)
    : new Set<number>()
})
const commentRanges = computed(() => {
  const target = props.commentTarget
  const current = target && agents ? agents.draftAttachments[target.sessionId] ?? [] : []
  return current.flatMap(item =>
    item.kind === "pasted_text" && item.comment?.kind === "blocks" && item.comment.targetKey === target?.targetKey
      ? [{ start: item.comment.startLine, end: item.comment.endLine }]
      : [])
})

function commitIndices(next: Set<number>): void {
  const target = props.commentTarget
  if (!target || !agents) return
  agents.draftAttachments[target.sessionId] = syncBlockCommentAttachments({
    current: agents.draftAttachments[target.sessionId] ?? [],
    targetKey: target.targetKey,
    blockCount: blocks.value.length,
    indices: next,
    buildAttachment: (selection, id = crypto.randomUUID()) => {
      const first = blocks.value[selection.startIndex]
      const last = blocks.value[selection.endIndex]
      const startLine = first?.startLine ?? 1
      const endLine = last?.endLine ?? startLine
      const range = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
      const label = `${target.displayTitle} · ${range}`
      const body = markdownSourceLines(props.text).slice(startLine - 1, endLine).join("\n")
      const text = [`@@ ${target.filePath ?? target.displayTitle} (${range}) @@`, body].join("\n")
      return {
        id,
        kind: "pasted_text" as const,
        label,
        uri: `deskfleet://comment/blocks/${encodeURIComponent(label)}`,
        text,
        lines: countLines(text),
        comment: {
          kind: "blocks" as const,
          targetKey: target.targetKey,
          startIndex: selection.startIndex,
          endIndex: selection.endIndex,
          startLine,
          endLine,
          ...(target.window ? { origin: { kind: "preview" as const, window: target.window } } : {}),
        },
      }
    },
  })
  if (next.size) focusComposerInput()
}

const { isBlockActive, onBlockPointerDown, onBlockPointerEnter, onBlockClick } = useBlockCommentSelection({
  enabled: canComment,
  blockCount: () => blocks.value.length,
  committedIndices: selectedBlocks,
  commitIndices,
  attachments: () => (props.commentTarget && agents ? agents.draftAttachments[props.commentTarget.sessionId] ?? [] : []),
  targetKey: () => props.commentTarget?.targetKey,
  resetSource: () => [props.commentTarget?.targetKey, props.text] as const,
})

const activeBlock = computed(() => {
  if (!hoveredCommentId.value && !pulsedCommentId.value) return null
  return rows.value.find(row => isBlockActive(row.index))?.index ?? null
})

function renderedSlots(): HTMLElement[] {
  const renderer = surface.value?.querySelector<HTMLElement>(".markdown-renderer")
  return [...(renderer?.children ?? [])].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("node-slot"))
}

function tagBlocks(): void {
  const generation = ++tagGeneration
  const slots = renderedSlots()
  const source = blocks.value
  if (!slots.length || !source.length) { rows.value = []; return }
  const aligned = slots.length === source.length && slots.every((slot, index) => markdownBlockMatches(source[index]!.type, slot.dataset.nodeType))
  const tagged: MarkdownBlockCommentRow[] = []
  if (aligned) {
    for (let index = 0; index < slots.length && index < MAX_MARKDOWN_COMMENT_BLOCKS; index++) {
      const slot = slots[index]!, block = source[index]!
      slot.dataset.mdBlock = String(block.index)
      tagged.push({ index: block.index, top: slot.offsetTop, height: slot.offsetHeight, startLine: block.startLine, endLine: block.endLine })
    }
  } else {
    // Front matter or an unknown extension can shift the rendered order. Keep
    // headings selectable, matched by text, instead of commenting the wrong block.
    const headings = source.filter(block => block.heading)
    const headingSlots = slots.filter(slot => slot.dataset.nodeType === "heading")
    if (headings.length === headingSlots.length) {
      for (let index = 0; index < headings.length && index < MAX_MARKDOWN_COMMENT_BLOCKS; index++) {
        const slot = headingSlots[index]!, block = headings[index]!
        slot.dataset.mdBlock = String(block.index)
        tagged.push({ index: block.index, top: slot.offsetTop, height: slot.offsetHeight, startLine: block.startLine, endLine: block.endLine })
      }
    }
  }
  if (generation === tagGeneration) {
    rows.value = tagged
    if (tagged.length) emit("ready")
  }
}

function measure(): void {
  if (!rows.value.length) return
  const slots = new Map<string, HTMLElement>()
  for (const slot of renderedSlots()) {
    const index = slot.dataset.mdBlock
    if (index !== undefined) slots.set(index, slot)
  }
  rows.value = rows.value.map(row => {
    const slot = slots.get(String(row.index))
    return slot ? { ...row, top: slot.offsetTop, height: slot.offsetHeight } : row
  })
}

async function retag(attempt = 0): Promise<void> {
  await nextTick()
  tagBlocks()
  if (!rows.value.length && blocks.value.length && attempt < 6) await retag(attempt + 1)
}

watch(() => [props.text, props.basePath, props.api, blocks.value.length] as const, () => { void retag() }, { immediate: true, flush: "post" })
useResizeObserver(surface, measure)
// The Markdown renderer loads asynchronously; tag again when it first paints.
let tagQueued = false
useMutationObserver(surface, () => {
  if (rows.value.length || tagQueued) return
  tagQueued = true
  void nextTick(() => { tagQueued = false; void retag() })
}, { childList: true, subtree: true })
watch(commentRanges, ranges => emit("ranges", ranges), { immediate: true })

const viewport = () => scrollRef.value?.viewportElement ?? null

function topLine(): number | undefined {
  const element = viewport()
  if (!element || !rows.value.length) return undefined
  const target = element.scrollTop + 8
  let low = 0, high = rows.value.length - 1
  let row = rows.value[0]!
  while (low <= high) {
    const mid = (low + high) >> 1
    const candidate = rows.value[mid]!
    if (candidate.top <= target) { row = candidate; low = mid + 1 } else high = mid - 1
  }
  const span = Math.max(1, row.endLine - row.startLine + 1)
  const fraction = row.height > 0 ? Math.min(1, Math.max(0, (target - row.top) / row.height)) : 0
  return Math.round(row.startLine + fraction * (span - 1))
}

function scrollToLine(line: number): void {
  const element = viewport()
  if (!element || !rows.value.length) return
  const row = rows.value.find(candidate => line <= candidate.endLine) ?? rows.value.at(-1)!
  const span = Math.max(1, row.endLine - row.startLine + 1)
  const fraction = Math.min(1, Math.max(0, (line - row.startLine) / span))
  element.scrollTop = Math.max(0, row.top + fraction * row.height)
}

function scrollToBlock(index: number): void {
  const element = viewport(), row = rows.value.find(candidate => candidate.index === index)
  if (element && row) element.scrollTop = Math.max(0, row.top - 8)
}

function onScroll(): void {
  const line = topLine()
  if (line !== undefined) emit("scroll", line)
}

// The comment may be located before the renderer has painted; retry when rows arrive.
watch([pendingCommentLocate, rows], ([request]) => {
  const target = props.commentTarget
  if (!request || !target || request.comment.kind !== "blocks" || request.comment.targetKey !== target.targetKey) return
  const comment = request.comment
  const row = rows.value.find(candidate => candidate.index === comment.startIndex)
  if (!row) return
  scrollToBlock(row.index)
  pulseComment(request.id)
  if (pendingCommentLocate.value?.seq === request.seq) pendingCommentLocate.value = null
}, { immediate: true, flush: "post" })

let detachScroll = (): void => {}
watch(viewport, element => {
  detachScroll()
  detachScroll = () => {}
  if (!element) return
  element.addEventListener("scroll", onScroll, { passive: true })
  detachScroll = () => element.removeEventListener("scroll", onScroll)
}, { immediate: true, flush: "post" })
onBeforeUnmount(() => detachScroll())

defineExpose({
  get viewportElement(): HTMLElement | null { return viewport() },
  topLine,
  scrollToLine,
  scrollToBlock,
})
</script>

<template>
  <UiScrollArea ref="scroll" :fade-size="compact ? 'sm' : undefined" :class="['min-h-0 min-w-0 flex-1', compact ? 'max-h-[60vh]' : '']">
    <div ref="surface" class="relative" :class="[compact ? 'px-3 py-2.5' : 'p-4', canComment ? 'pl-10' : '']">
      <AgentMarkdown :text="text" :api="api" :base-path="basePath" class="min-w-0 text-sm" />
      <MarkdownBlockCommentRail
        v-if="canComment && rows.length"
        :rows="rows"
        :selected="selectedBlocks"
        :active-index="activeBlock"
        :hovered="hoveredBlock"
        @hover="hoveredBlock = $event"
        @press="onBlockPointerDown"
        @enter="onBlockPointerEnter"
        @toggle="onBlockClick"
      />
    </div>
  </UiScrollArea>
</template>
