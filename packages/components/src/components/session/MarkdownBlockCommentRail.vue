<script lang="ts">
export interface MarkdownBlockCommentRow {
  /** Source block index shared with `markdownBlockRanges`. */
  index: number
  /** Content-relative vertical offset and height in pixels. */
  top: number
  height: number
  startLine: number
  endLine: number
}
</script>

<script setup lang="ts">
import { MessageSquare, Plus } from "@lucide/vue"
import { useI18n } from "vue-i18n"

defineProps<{
  rows: readonly MarkdownBlockCommentRow[]
  selected: ReadonlySet<number>
  activeIndex?: number | null
  hovered?: number | null
  threadCounts?: ReadonlyMap<number, number>
  compact?: boolean
}>()

const emit = defineEmits<{
  hover: [index: number | null]
  press: [index: number, event: PointerEvent]
  enter: [index: number]
  toggle: [index: number, event: MouseEvent]
}>()

const { t } = useI18n()
</script>

<template>
  <div data-markdown-block-rail class="pointer-events-none absolute inset-0 select-none">
    <div
      v-for="row in rows"
      :key="`bg-${row.index}`"
      data-markdown-block-backdrop
      :data-block-highlighted="activeIndex === row.index ? 'active' : selected.has(row.index) ? 'selected' : undefined"
      class="pointer-events-none absolute z-0 squircle-md ui-motion"
      :style="{ top: `${Math.max(0, row.top - 4)}px`, height: `${Math.max(row.height + 8, 12)}px` }"
      :class="[
        compact ? 'left-1.5 right-1.5' : 'left-2 right-2',
        activeIndex === row.index
          ? 'bg-ui-accent/14'
          : selected.has(row.index)
            ? 'bg-ui-accent/8'
            : hovered === row.index
              ? 'bg-ui-hover/60'
              : '',
      ]"
    />
    <div
      v-for="row in rows"
      :key="row.index"
      data-markdown-block-row
      class="pointer-events-auto absolute z-[2] flex justify-end"
      :class="compact ? 'right-2.5 w-9' : 'right-3 w-9'"
      :style="{ top: `${row.top}px`, height: `${Math.max(row.height, 1)}px` }"
      @pointerenter="emit('hover', row.index)"
      @pointerleave="emit('hover', null)"
    >
      <button
        type="button"
        data-markdown-block-comment
        class="ui-motion mt-0.5 inline-flex h-[18px] cursor-pointer items-center justify-center gap-1 rounded-full bg-ui-action text-ui-action-text opacity-0 focus-visible:opacity-100"
        :class="[
          threadCounts?.get(row.index) ? 'px-1.5' : 'w-[18px] px-0',
          (hovered === row.index || selected.has(row.index) || activeIndex === row.index) && 'opacity-100',
        ]"
        :aria-label="t('files.addBlockComment', { block: row.startLine })"
        :aria-pressed="selected.has(row.index) ? 'true' : 'false'"
        @pointerdown.stop="emit('press', row.index, $event)"
        @pointerenter="emit('enter', row.index)"
        @click.stop="emit('toggle', row.index, $event)"
      >
        <template v-if="threadCounts?.get(row.index)">
          <MessageSquare :size="9" :stroke-width="2.25" class="shrink-0" aria-hidden="true" />
          <span class="font-mono text-[10px] font-semibold leading-none" data-markdown-block-count>{{ threadCounts.get(row.index) }}</span>
        </template>
        <Plus v-else :size="10" :stroke-width="2.5" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
