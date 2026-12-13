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
import { Plus } from "@lucide/vue"
import { useI18n } from "vue-i18n"

defineProps<{
  rows: readonly MarkdownBlockCommentRow[]
  selected: ReadonlySet<number>
  activeIndex?: number | null
  hovered?: number | null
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
  <div data-markdown-block-rail class="pointer-events-none absolute inset-y-0 left-0 z-10 w-9 select-none">
    <div
      v-for="row in rows"
      :key="row.index"
      data-markdown-block-row
      class="pointer-events-auto absolute left-0 w-9"
      :style="{ top: `${row.top}px`, height: `${Math.max(row.height, 1)}px` }"
      @pointerenter="emit('hover', row.index)"
      @pointerleave="emit('hover', null)"
    >
      <div
        class="pointer-events-none absolute inset-y-0 left-0 w-full"
        :class="selected.has(row.index) ? 'bg-ui-accent/12 shadow-[inset_2px_0_0_var(--ui-color-accent)]' : hovered === row.index ? 'bg-ui-hover/40' : ''"
      />
      <button
        type="button"
        data-markdown-block-comment
        class="ui-motion absolute left-1 top-0.5 inline-flex h-5 w-5 items-center justify-center rounded bg-ui-action text-ui-action-text opacity-0 focus-visible:opacity-100"
        :class="(hovered === row.index || selected.has(row.index) || activeIndex === row.index) && 'opacity-100'"
        :aria-label="t('files.addBlockComment', { block: row.startLine })"
        :aria-pressed="selected.has(row.index) ? 'true' : 'false'"
        @pointerdown.stop="emit('press', row.index, $event)"
        @pointerenter="emit('enter', row.index)"
        @click.stop="emit('toggle', row.index, $event)"
      ><Plus :size="11" :stroke-width="2.5" aria-hidden="true" /></button>
    </div>
  </div>
</template>
