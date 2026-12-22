<script setup lang="ts">
import { useEventListener, useMutationObserver, useResizeObserver } from "@vueuse/core"
import type { FilesApi } from "@deskfleet/client/files"
import { getActivePinia } from "pinia"
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import { buildMarkdownBlockThreadInput, type CommentThread } from "../../services/inline-comments.ts"
import { markdownBlockMatches, markdownBlockRanges, MAX_MARKDOWN_COMMENT_BLOCKS } from "../../services/markdown-blocks.ts"
import type { PreviewCommentTarget } from "../../services/preview.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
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

const emit = defineEmits<{ scroll: [line: number]; ranges: [ranges: { start: number; end: number }[]]; ready: [] }>()
const scrollRef = useTemplateRef<InstanceType<typeof UiScrollArea>>("scroll")
const surface = useTemplateRef<HTMLElement>("surface")
const blocks = computed(() => markdownBlockRanges(props.text))
const rows = shallowRef<MarkdownBlockCommentRow[]>([])
const hoveredBlock = ref<number | null>(null)
const drag = ref<{ anchor: number; focus: number } | null>(null)
const lastAnchor = ref<number | null>(null)
let tagGeneration = 0

const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
const canComment = computed(() => Boolean(props.commentTarget && inlineComments))
const threads = computed<CommentThread[]>(() => {
  const target = props.commentTarget
  if (!target || !inlineComments) return []
  return [...inlineComments.threadsForTarget(target.sessionId, target.targetKey)].sort((a, b) => {
    const aStart = a.anchor.kind === "blocks" ? a.anchor.startIndex : 0
    const bStart = b.anchor.kind === "blocks" ? b.anchor.startIndex : 0
    return aStart !== bStart ? aStart - bStart : a.createdAt.localeCompare(b.createdAt)
  })
})

const selectedBlocks = computed(() => {
  const indices = new Set<number>()
  for (const thread of threads.value) {
    if (thread.anchor.kind !== "blocks" || thread.status === "resolved") continue
    for (let i = Math.max(0, thread.anchor.startIndex); i <= Math.min(blocks.value.length - 1, thread.anchor.endIndex); i++) indices.add(i)
  }
  if (drag.value && blocks.value.length) {
    for (let i = Math.min(drag.value.anchor, drag.value.focus); i <= Math.max(drag.value.anchor, drag.value.focus); i++) indices.add(i)
  }
  return indices
})
const threadCounts = computed(() => {
  const counts = new Map<number, number>()
  for (const thread of threads.value) {
    if (thread.anchor.kind === "blocks" && thread.status !== "resolved") counts.set(thread.anchor.startIndex, (counts.get(thread.anchor.startIndex) ?? 0) + 1)
  }
  return counts
})
const commentRanges = computed(() =>
  threads.value.flatMap(thread => thread.anchor.kind === "blocks" && thread.status !== "resolved" ? [{ start: thread.anchor.startLine, end: thread.anchor.endLine }] : []),
)
const activeBlock = computed(() => {
  const active = inlineComments ? threads.value.find(thread => thread.anchor.kind === "blocks" && inlineComments.isThreadActive(thread.id)) : undefined
  return active?.anchor.kind === "blocks" ? active.anchor.startIndex : null
})

const clampBlock = (index: number) => Math.max(0, Math.min(blocks.value.length - 1, index))

function openThreadForSelection(startIndex: number, endIndex: number): void {
  const target = props.commentTarget
  if (!target || !inlineComments || !blocks.value.length) return
  const start = clampBlock(Math.min(startIndex, endIndex)), end = clampBlock(Math.max(startIndex, endIndex))
  const existing = threads.value.find(t => !t.messages.length && t.anchor.kind === "blocks" && t.anchor.startIndex === start && t.anchor.endIndex === end)
  if (existing) { inlineComments.activeThreadId = existing.id; return }
  for (const thread of threads.value) inlineComments.discardIfEmpty(target.sessionId, thread.id)
  inlineComments.createThread(buildMarkdownBlockThreadInput({ target, source: props.text, blocks: blocks.value, selection: { startIndex: start, endIndex: end } }))
}

function onBlockPointerDown(index: number, event: PointerEvent): void {
  if (event.button !== 0 || event.shiftKey || !canComment.value) return
  event.preventDefault()
  drag.value = { anchor: clampBlock(index), focus: clampBlock(index) }
}
function onBlockPointerEnter(index: number): void {
  if (drag.value) drag.value.focus = clampBlock(index)
}
useEventListener("pointerup", () => {
  const current = drag.value
  drag.value = null
  if (current && current.anchor !== current.focus) { lastAnchor.value = current.focus; openThreadForSelection(current.anchor, current.focus) }
})
useEventListener("pointercancel", () => { drag.value = null })
function onBlockClick(index: number, event: MouseEvent): void {
  if (!canComment.value) return
  const target = clampBlock(index)
  openThreadForSelection(event.shiftKey && lastAnchor.value !== null ? lastAnchor.value : target, target)
  lastAnchor.value = target
}
watch(() => [props.commentTarget?.targetKey, props.text] as const, () => { drag.value = null; lastAnchor.value = null })

function renderedSlots(): HTMLElement[] {
  const renderer = surface.value?.querySelector<HTMLElement>(".markdown-renderer")
  return [...(renderer?.children ?? [])].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("node-slot"))
}

function slotBox(slot: HTMLElement): { top: number; height: number } {
  const host = surface.value
  const target = slot.querySelector<HTMLElement>(".node-content > *") ?? slot
  if (host) {
    const hostRect = host.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    if (rect.height > 0 || hostRect.height > 0) {
      return { top: rect.top - hostRect.top, height: rect.height }
    }
  }
  return { top: slot.offsetTop, height: slot.offsetHeight }
}

function tagBlocks(): void {
  const generation = ++tagGeneration
  const slots = renderedSlots(), source = blocks.value
  if (!slots.length || !source.length) { rows.value = []; return }
  const aligned = slots.length === source.length && slots.every((slot, index) => markdownBlockMatches(source[index]!.type, slot.dataset.nodeType))
  const tagged: MarkdownBlockCommentRow[] = []
  if (aligned) {
    for (let index = 0; index < slots.length && index < MAX_MARKDOWN_COMMENT_BLOCKS; index++) {
      const slot = slots[index]!, block = source[index]!
      slot.dataset.mdBlock = String(block.index)
      const box = slotBox(slot)
      tagged.push({ index: block.index, top: box.top, height: box.height, startLine: block.startLine, endLine: block.endLine })
    }
  } else {
    const headings = source.filter(block => block.heading)
    const headingSlots = slots.filter(slot => slot.dataset.nodeType === "heading")
    if (headings.length === headingSlots.length) {
      for (let index = 0; index < headings.length && index < MAX_MARKDOWN_COMMENT_BLOCKS; index++) {
        const slot = headingSlots[index]!, block = headings[index]!
        slot.dataset.mdBlock = String(block.index)
        const box = slotBox(slot)
        tagged.push({ index: block.index, top: box.top, height: box.height, startLine: block.startLine, endLine: block.endLine })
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
  for (const slot of renderedSlots()) { if (slot.dataset.mdBlock !== undefined) slots.set(slot.dataset.mdBlock, slot) }
  rows.value = rows.value.map(row => {
    const slot = slots.get(String(row.index))
    if (!slot) return row
    const box = slotBox(slot)
    return { ...row, top: box.top, height: box.height }
  })
}

function onSurfacePointerMove(event: PointerEvent): void {
  if (!canComment.value || !rows.value.length || !surface.value) return
  const y = event.clientY - surface.value.getBoundingClientRect().top
  const hit = rows.value.find(row => y >= row.top - 4 && y <= row.top + row.height + 4)
  hoveredBlock.value = hit ? hit.index : null
}

async function retag(attempt = 0): Promise<void> {
  await nextTick()
  tagBlocks()
  if (!rows.value.length && blocks.value.length && attempt < 6) await retag(attempt + 1)
}

watch(() => [props.text, props.basePath, props.api, blocks.value.length] as const, () => { void retag() }, { immediate: true, flush: "post" })
useResizeObserver(surface, measure)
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
  let low = 0, high = rows.value.length - 1, row = rows.value[0]!
  while (low <= high) {
    const mid = (low + high) >> 1
    if (rows.value[mid]!.top <= target) { row = rows.value[mid]!; low = mid + 1 } else high = mid - 1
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
  element.scrollTop = Math.max(0, row.top + Math.min(1, Math.max(0, (line - row.startLine) / span)) * row.height)
}

function scrollToBlock(index: number): void {
  const element = viewport(), row = rows.value.find(candidate => candidate.index === index)
  if (element && row) element.scrollTop = Math.max(0, row.top - 8)
}

function onScroll(): void {
  const line = topLine()
  if (line !== undefined) emit("scroll", line)
}

watch([() => inlineComments?.pendingLocate ?? null, rows], ([request]) => {
  const target = props.commentTarget
  if (!request || !target || !inlineComments || request.comment.kind !== "blocks" || request.comment.targetKey !== target.targetKey) return
  const startIndex = request.comment.startIndex
  const row = rows.value.find(candidate => candidate.index === startIndex)
  if (!row) return
  scrollToBlock(row.index)
  inlineComments.pulseThread(request.id)
  inlineComments.clearLocate(request.seq)
}, { immediate: true, flush: "post" })

let detachScroll = (): void => {}
watch(viewport, element => {
  detachScroll()
  detachScroll = element ? (element.addEventListener("scroll", onScroll, { passive: true }), () => element.removeEventListener("scroll", onScroll)) : () => {}
}, { immediate: true, flush: "post" })
onBeforeUnmount(() => detachScroll())

defineExpose({ get viewportElement(): HTMLElement | null { return viewport() }, topLine, scrollToLine, scrollToBlock })
</script>

<template>
  <UiScrollArea ref="scroll" :fade-size="compact ? 'sm' : undefined" :class="['min-h-0 min-w-0 flex-1', compact ? 'max-h-[60vh]' : '']">
    <div
      ref="surface"
      class="relative"
      :class="[compact ? 'px-3 py-2.5' : 'p-4', canComment ? (compact ? 'pr-12' : 'pr-13') : '']"
      @pointermove="onSurfacePointerMove"
      @pointerleave="hoveredBlock = null"
    >
      <AgentMarkdown :text="text" :api="api" :base-path="basePath" class="relative z-[1] min-w-0 text-sm" />
      <MarkdownBlockCommentRail
        v-if="canComment && rows.length"
        :rows="rows"
        :selected="selectedBlocks"
        :active-index="activeBlock"
        :hovered="hoveredBlock"
        :thread-counts="threadCounts"
        :compact="compact"
        @hover="hoveredBlock = $event"
        @press="onBlockPointerDown"
        @enter="onBlockPointerEnter"
        @toggle="onBlockClick"
      />
    </div>
  </UiScrollArea>
</template>
