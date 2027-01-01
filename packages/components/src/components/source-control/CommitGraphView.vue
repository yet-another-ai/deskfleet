<script setup lang="ts">
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/vue-virtual"
import { ChevronRight, GitCommitHorizontal, LoaderCircle, RefreshCw, Tag } from "@lucide/vue"
import { computed, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type {
  GitCommitDetail,
  GitCommitFileDiff,
  GitCommitNode,
  GitCommitRef,
  GitFileDiff,
  GitFileStatus,
  GitLogScope,
} from "@deskfleet/protocol/git"
import { panelMeasurements } from "../../composables/panel-viewport.ts"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import GitDiffView from "../details/GitDiffView.vue"
import { useGitDiffWorker } from "../details/useGitDiffWorker.ts"
import { layoutCommitGraph, type CommitGraphSegment } from "./commit-graph-layout.ts"

const props = withDefaults(defineProps<{
  sessionId: string
  repositoryId: string
  commits: readonly GitCommitNode[]
  scope: GitLogScope
  prepare?: ReturnType<typeof useGitDiffWorker>
  loading?: boolean
  loadingMore?: boolean
  hasMore?: boolean
  error?: string | null
  selectedOid?: string | null
  detail?: GitCommitDetail | null
  detailLoading?: boolean
  detailError?: string | null
  selectedFilePath?: string | null
  fileDiff?: GitCommitFileDiff | null
  fileDiffLoading?: boolean
  fileDiffError?: string | null
  connected?: boolean
}>(), {
  loading: false,
  loadingMore: false,
  hasMore: false,
  error: null,
  selectedOid: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  selectedFilePath: null,
  fileDiff: null,
  fileDiffLoading: false,
  fileDiffError: null,
  connected: true,
})

const emit = defineEmits<{
  "update:scope": [scope: GitLogScope]
  refresh: []
  loadMore: []
  selectCommit: [oid: string]
  selectFile: [oid: string, path: string, previousPath?: string]
}>()

const { t, locale } = useI18n()

const ROW_HEIGHT = 28
const MAX_LANE_WIDTH = 14
const GRAPH_PADDING = 9
const MAX_GRAPH_WIDTH = 112
const VIRTUALIZE_THRESHOLD = 64
const LANE_COLORS = [
  "var(--ui-accent)",
  "#10b981",
  "#f59e0b",
  "#a855f7",
  "#ec4899",
  "#06b6d4",
] as const

const scrollArea = useTemplateRef<InstanceType<typeof UiScrollArea>>("scrollArea")
const rows = computed(() => layoutCommitGraph(props.commits))
const windowed = computed(() => rows.value.length > VIRTUALIZE_THRESHOLD)
const selectedIndex = computed(() => props.selectedOid ? rows.value.findIndex(row => row.commit.oid === props.selectedOid) : -1)

const virtualOptions = computed(() => {
  const pinned = selectedIndex.value
  return {
    enabled: windowed.value,
    count: rows.value.length,
    getItemKey: (index: number) => rows.value[index]!.commit.oid,
    getScrollElement: () => scrollArea.value?.viewportElement ?? null,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
    useAnimationFrameWithResizeObserver: true,
    ...panelMeasurements("[data-index]"),
    rangeExtractor(range: Range) {
      const indices = defaultRangeExtractor(range)
      if (pinned < 0 || indices.includes(pinned)) return indices
      return [...indices, pinned].sort((a, b) => a - b)
    },
  }
})
const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(virtualOptions)
virtualizer.value.shouldAdjustScrollPositionOnItemSizeChange = (item, _, instance) =>
  item.end <= (instance.scrollOffset ?? 0)

const visibleRows = computed(() => {
  const all = rows.value
  const items = windowed.value ? virtualizer.value.getVirtualItems() : []
  const indices = items.length
    ? items.map(item => item.index)
    : windowed.value
      ? virtualOptions.value.rangeExtractor({ startIndex: 0, endIndex: 23, count: all.length, overscan: 0 })
      : all.map((_, index) => index)
  const positions = new Map(items.map(item => [item.index, { position: "absolute" as const, insetInline: "0", top: `${item.start}px` }]))
  return {
    height: items.length ? `${virtualizer.value.getTotalSize()}px` : undefined,
    entries: indices.map(index => ({
      index,
      row: all[index]!,
      attrs: { "data-index": index, style: positions.get(index) },
    })),
  }
})

function measure(element: unknown): void {
  if (windowed.value) virtualizer.value.measureElement(element instanceof HTMLElement ? element : null)
}
const graphMaxLanes = computed(() => rows.value.reduce((max, row) => Math.max(max, row.maxLanes), 1))
const laneSpacing = computed(() => graphMaxLanes.value <= 1
  ? MAX_LANE_WIDTH
  : Math.min(MAX_LANE_WIDTH, (MAX_GRAPH_WIDTH - GRAPH_PADDING * 2) / (graphMaxLanes.value - 1)))
const graphWidth = computed(() => Math.min(
  MAX_GRAPH_WIDTH,
  Math.max(20, Math.ceil(GRAPH_PADDING * 2 + Math.max(0, graphMaxLanes.value - 1) * laneSpacing.value)),
))

function laneX(lane: number): number {
  return GRAPH_PADDING + lane * laneSpacing.value
}
function laneColor(colorIndex: number): string {
  return LANE_COLORS[colorIndex % LANE_COLORS.length]!
}
function segmentPath(segment: CommitGraphSegment): string {
  const midY = ROW_HEIGHT / 2
  if (segment.kind === "through") {
    const x = laneX(segment.lane)
    return `M ${x} 0 L ${x} ${ROW_HEIGHT}`
  }
  if (segment.kind === "in") {
    const x1 = laneX(segment.fromLane)
    const x2 = laneX(segment.toLane)
    if (x1 === x2) return `M ${x1} 0 L ${x2} ${midY}`
    return `M ${x1} 0 C ${x1} ${midY * 0.7}, ${x2} ${midY * 0.3}, ${x2} ${midY}`
  }
  const x1 = laneX(segment.fromLane)
  const x2 = laneX(segment.toLane)
  if (x1 === x2) return `M ${x1} ${midY} L ${x2} ${ROW_HEIGHT}`
  return `M ${x1} ${midY} C ${x1} ${midY + midY * 0.7}, ${x2} ${midY + midY * 0.3}, ${x2} ${ROW_HEIGHT}`
}

function visibleRefs(refs: readonly GitCommitRef[]): GitCommitRef[] {
  const hasLocal = refs.some(item => item.kind === "local")
  return refs.filter(item => !(item.kind === "head" && hasLocal))
}

function refBadgeClass(refItem: GitCommitRef, allRefs: readonly GitCommitRef[]): string {
  if (refItem.kind === "head") return "border-ui-accent/40 bg-ui-accent/15 text-ui-accent"
  if (refItem.kind === "local") {
    const isHead = allRefs.some(item => item.kind === "head")
    return isHead ? "border-ui-accent/50 bg-ui-accent/15 text-ui-accent font-semibold" : "border-ui-border bg-ui-surface text-ui-text"
  }
  if (refItem.kind === "remote") return "border-ui-border bg-ui-hover/70 text-ui-text-muted"
  return "border-ui-warning/40 bg-ui-warning/10 text-ui-warning"
}

function formatRelativeTime(unixSeconds: number): string {
  if (!unixSeconds) return ""
  const diffSeconds = Math.round(unixSeconds - Date.now() / 1000)
  const abs = Math.abs(diffSeconds)
  try {
    const rtf = new Intl.RelativeTimeFormat(locale.value, { numeric: "auto", style: "narrow" })
    if (abs < 60) return rtf.format(diffSeconds, "second")
    if (abs < 3600) return rtf.format(Math.round(diffSeconds / 60), "minute")
    if (abs < 86400) return rtf.format(Math.round(diffSeconds / 3600), "hour")
    if (abs < 86400 * 30) return rtf.format(Math.round(diffSeconds / 86400), "day")
    if (abs < 86400 * 365) return rtf.format(Math.round(diffSeconds / (86400 * 30)), "month")
    return rtf.format(Math.round(diffSeconds / (86400 * 365)), "year")
  } catch {
    return new Date(unixSeconds * 1000).toLocaleDateString()
  }
}

const statusLetter: Record<GitFileStatus, string> = {
  modified: "M", added: "A", deleted: "D", renamed: "R", copied: "C", untracked: "?", conflicted: "!", typeChanged: "T",
}

const adaptedFileDiff = computed<GitFileDiff | null>(() => {
  const diff = props.fileDiff
  if (!diff) return null
  return {
    sessionId: props.sessionId,
    repositoryId: props.repositoryId,
    path: diff.path,
    kind: "branch",
    patch: diff.patch,
    binary: diff.binary,
    truncated: diff.truncated,
  }
})

const prepareDiff = props.prepare ?? useGitDiffWorker()
</script>

<template>
  <div class="flex h-full min-h-0 min-w-0 flex-col bg-ui-canvas" data-sc-commit-graph>
    <div class="flex shrink-0 items-center justify-between gap-2 border-b border-ui-border px-3 py-1.5">
      <div class="flex min-w-0 items-center gap-1.5">
        <GitCommitHorizontal :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
        <h3 class="m-0 truncate text-xs font-medium text-ui-text">{{ t("sourceControl.commitTree") }}</h3>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <div role="group" :aria-label="t('sourceControl.commitScope')" class="inline-flex items-center gap-0.5 rounded bg-ui-hover/60 p-0.5">
          <button
            v-for="option in (['head', 'all'] as const)"
            :key="option"
            type="button"
            :aria-pressed="scope === option"
            :data-sc-log-scope="option"
            :class="scope === option ? 'bg-ui-surface text-ui-text shadow-xs' : 'text-ui-text-muted hover:text-ui-text'"
            class="min-h-5 cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium ui-motion"
            @click="emit('update:scope', option)"
          >
            {{ t(`sourceControl.logScope.${option}`) }}
          </button>
        </div>
        <UiButton variant="ghost" size="icon" class="!h-6 !w-6" :label="t('sourceControl.refreshCommits')" :disabled="loading" @click="emit('refresh')">
          <RefreshCw :size="13" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
      </div>
    </div>

    <p v-if="error" class="m-0 px-3 py-2 text-xs text-ui-danger" role="alert">{{ error }}</p>
    <p v-else-if="loading && !rows.length" class="m-0 flex items-center gap-1.5 px-3 py-3 text-xs text-ui-text-muted" role="status">
      <LoaderCircle :size="13" class="animate-spin" aria-hidden="true" />
      {{ t("sourceControl.loadingCommits") }}
    </p>
    <p v-else-if="!rows.length" class="m-0 px-3 py-3 text-xs text-ui-text-faint" data-sc-no-commits>{{ t("panel.noCommits") }}</p>

    <UiScrollArea v-else ref="scrollArea" fade-size="sm" class="min-h-0 min-w-0 flex-1" viewport-class="px-2 pb-3 pt-1">
      <ul role="list" class="relative m-0 list-none p-0" :style="{ height: visibleRows.height }">
        <li
          v-for="{ row, attrs } in visibleRows.entries"
          :key="row.commit.oid"
          :ref="measure"
          v-bind="attrs"
          class="min-w-0"
          :data-sc-commit="row.commit.oid"
        >
          <button
            type="button"
            class="flex w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left ui-motion"
            :class="selectedOid === row.commit.oid ? 'ui-nav-active' : 'hover:bg-ui-hover'"
            :style="{ minHeight: `${ROW_HEIGHT}px` }"
            :aria-expanded="selectedOid === row.commit.oid"
            @click="emit('selectCommit', row.commit.oid)"
          >
            <svg
              class="shrink-0 overflow-hidden"
              :width="graphWidth"
              :height="ROW_HEIGHT"
              :viewBox="`0 0 ${graphWidth} ${ROW_HEIGHT}`"
              aria-hidden="true"
            >
              <path
                v-for="(seg, idx) in row.segments"
                :key="idx"
                :d="segmentPath(seg)"
                fill="none"
                :stroke="laneColor(seg.colorIndex)"
                stroke-width="1.75"
                stroke-linecap="round"
              />
              <circle
                :cx="laneX(row.lane)"
                :cy="ROW_HEIGHT / 2"
                :r="row.commit.parents.length > 1 ? 4 : 3.25"
                :fill="row.commit.parents.length > 1 ? 'var(--ui-canvas)' : laneColor(row.colorIndex)"
                :stroke="laneColor(row.colorIndex)"
                stroke-width="1.75"
              />
            </svg>

            <div class="flex min-w-0 flex-1 items-center gap-1.5 py-0.5">
              <span
                v-for="refItem in visibleRefs(row.commit.refs)"
                :key="`${refItem.kind}:${refItem.name}`"
                class="inline-flex max-w-28 shrink-0 items-center gap-0.5 truncate rounded border px-1 py-px font-mono text-[10px] leading-tight"
                :class="refBadgeClass(refItem, row.commit.refs)"
                :title="refItem.name"
              >
                <Tag v-if="refItem.kind === 'tag'" :size="9" :stroke-width="2" class="shrink-0" aria-hidden="true" />
                <span class="truncate">{{ refItem.name }}</span>
              </span>
              <span class="min-w-0 flex-1 truncate text-xs text-ui-text" :title="row.commit.subject">{{ row.commit.subject }}</span>
              <span class="hidden shrink-0 font-mono text-[10.5px] text-ui-text-faint sm:inline">{{ row.commit.oid.slice(0, 7) }}</span>
              <span class="shrink-0 text-[10.5px] text-ui-text-faint" :title="row.commit.authorName">{{ formatRelativeTime(row.commit.authoredAt) }}</span>
            </div>
          </button>

          <div v-if="selectedOid === row.commit.oid" class="my-1 ml-3 rounded-md border border-ui-border bg-ui-surface p-2 text-xs" data-sc-commit-detail>
            <div class="flex flex-wrap items-center justify-between gap-1 text-[11px] text-ui-text-muted">
              <span class="font-medium text-ui-text">{{ row.commit.authorName }}</span>
              <span class="font-mono text-ui-text-faint">{{ row.commit.oid.slice(0, 10) }}</span>
            </div>
            <p v-if="detailLoading" class="m-0 mt-1.5 flex items-center gap-1.5 text-ui-text-muted" role="status">
              <LoaderCircle :size="12" class="animate-spin" aria-hidden="true" />{{ t("panel.diffLoading") }}
            </p>
            <p v-else-if="detailError" class="m-0 mt-1.5 text-ui-danger" role="alert">{{ detailError }}</p>
            <template v-else-if="detail && detail.oid === row.commit.oid">
              <pre v-if="detail.body" class="m-0 mt-1.5 whitespace-pre-wrap break-words font-sans text-[11.5px] leading-relaxed text-ui-text-muted">{{ detail.body }}</pre>
              <ul v-if="detail.files.length" role="list" class="m-0 mt-2 list-none divide-y divide-ui-border/60 rounded border border-ui-border p-0">
                <li v-for="file in detail.files" :key="file.path">
                  <button
                    type="button"
                    class="flex min-h-7 w-full cursor-pointer items-center gap-1.5 px-2 py-1 text-left font-mono text-[11px] ui-motion hover:bg-ui-hover"
                    :class="selectedFilePath === file.path && 'bg-ui-hover'"
                    :data-sc-commit-file="file.path"
                    @click="emit('selectFile', detail.oid, file.path, file.previousPath)"
                  >
                    <ChevronRight :size="12" class="shrink-0 text-ui-text-faint ui-motion" :class="selectedFilePath === file.path && 'rotate-90'" aria-hidden="true" />
                    <span class="min-w-0 flex-1 truncate">{{ file.path }}</span>
                    <span v-if="file.additions" class="text-ui-success">+{{ file.additions }}</span>
                    <span v-if="file.deletions" class="text-ui-danger">−{{ file.deletions }}</span>
                    <span class="w-3 text-center font-semibold text-ui-text-muted">{{ statusLetter[file.status] }}</span>
                  </button>
                  <div v-if="selectedFilePath === file.path" class="border-t border-ui-border bg-ui-canvas">
                    <GitDiffView
                      :diff="adaptedFileDiff"
                      :change="file"
                      :prepare="prepareDiff"
                      :reset-key="`${row.commit.oid}\0${file.path}`"
                      :loading="fileDiffLoading"
                      :error="fileDiffError"
                      :connected="connected"
                      :commentable="false"
                    />
                  </div>
                </li>
              </ul>
            </template>
          </div>
        </li>
      </ul>

      <div v-if="hasMore" class="mt-2 flex justify-center">
        <UiButton variant="ghost" size="sm" :loading="loadingMore" :disabled="loadingMore" data-sc-load-more @click="emit('loadMore')">
          {{ t("sourceControl.loadMoreCommits") }}
        </UiButton>
      </div>
    </UiScrollArea>
  </div>
</template>
