<script setup lang="ts">
import { X } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import type { PanHoldRing } from "../../composables/usePanZoom.ts"
import { hoveredCommentId, isCommentActive, locateComposerComment, type RegionCommentItem } from "../../composables/useInlineComments.ts"

withDefaults(defineProps<{
  holdRing?: PanHoldRing | null
  regions?: readonly RegionCommentItem[]
  mediaBox?: { left: number; top: number; width: number; height: number } | null
  scale?: number
  part: "ring" | "regions"
}>(), {
  holdRing: null,
  regions: () => [],
  mediaBox: null,
  scale: 1,
})

const emit = defineEmits<{ remove: [id: string] }>()
const { t } = useI18n()
const C = 2 * Math.PI * 14
</script>

<template>
  <div v-if="part === 'ring' && holdRing" data-pan-hold-ring aria-hidden="true" class="pointer-events-none absolute z-30 h-9 w-9 -translate-x-1/2 -translate-y-1/2" :style="{ left: `${holdRing.x}px`, top: `${holdRing.y}px` }">
    <svg viewBox="0 0 36 36" class="h-9 w-9 -rotate-90 drop-shadow-xs">
      <circle cx="18" cy="18" r="14" fill="color-mix(in srgb, var(--ui-color-canvas) 55%, transparent)" stroke="var(--ui-color-border-strong)" stroke-width="2.5" />
      <circle cx="18" cy="18" r="14" fill="none" stroke="var(--ui-color-accent)" stroke-width="2.5" stroke-linecap="round" :stroke-dasharray="C" :stroke-dashoffset="C * (1 - holdRing.progress)" />
    </svg>
  </div>
  <div v-else-if="part === 'regions' && regions.length && mediaBox" data-comment-regions class="pointer-events-none absolute z-10" :style="{ left: `${mediaBox.left}px`, top: `${mediaBox.top}px`, width: `${mediaBox.width}px`, height: `${mediaBox.height}px` }">
    <div v-for="(item, index) in regions" :key="item.id" data-comment-region :data-comment-active="isCommentActive(item.id) ? 'true' : undefined" class="squircle-md absolute border-solid ui-motion" :class="isCommentActive(item.id) ? 'border-ui-accent bg-ui-accent/18' : 'border-ui-accent/80 bg-ui-accent/10'" :style="{ left: `${item.region.x * 100}%`, top: `${item.region.y * 100}%`, width: `${item.region.width * 100}%`, height: `${item.region.height * 100}%`, borderWidth: `${(isCommentActive(item.id) ? 2 : 1.5) / (scale || 1)}px`, borderRadius: `${7.5 / (scale || 1)}px` }" @pointerenter="hoveredCommentId = item.id" @pointerleave="hoveredCommentId === item.id && (hoveredCommentId = null)">
      <div class="pointer-events-auto absolute -top-2.5 -right-2.5 inline-flex min-h-5.5 items-center rounded-full bg-ui-action font-mono text-[10px] font-semibold text-ui-action-text shadow-ui-raised" :style="{ transform: `scale(${1 / (scale || 1)})`, transformOrigin: 'center' }">
        <button type="button" data-region-locate :aria-label="t('mermaid.locateRegionComment', { index: index + 1 })" :title="t('mermaid.locateRegionComment', { index: index + 1 })" class="cursor-pointer rounded-l-full border-0 bg-transparent py-0.5 pr-1 pl-1.5 font-inherit text-inherit outline-none ui-motion hover:bg-white/14 focus-visible:bg-white/20" @pointerdown.stop @mousedown.stop @touchstart.stop @click.stop="locateComposerComment(item.id)">#{{ index + 1 }}</button>
        <button type="button" data-region-remove :aria-label="t('mermaid.removeRegionComment', { index: index + 1 })" :title="item.label || t('mermaid.removeRegionComment', { index: index + 1 })" class="inline-flex cursor-pointer items-center rounded-r-full border-0 bg-transparent py-0.5 pr-1.5 pl-0.5 text-inherit outline-none ui-motion hover:bg-white/14 focus-visible:bg-white/20" @pointerdown.stop @mousedown.stop @touchstart.stop @click.stop="emit('remove', item.id)"><X :size="11" :stroke-width="2.5" aria-hidden="true" /></button>
      </div>
    </div>
  </div>
</template>
