<script setup lang="ts">
import { ChevronsDownUp, ChevronsUpDown, Columns2, FileDiff, Send, SlidersHorizontal } from "@lucide/vue"
import { ProgressIndicator, ProgressRoot } from "reka-ui"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import UiButton from "../common/UiButton.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuCheckboxItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator } from "../common/ui-menu.ts"
import type { GitChangesSummary } from "./git-diff-review.ts"

const props = withDefaults(defineProps<{
  summary: GitChangesSummary
  viewedCount: number
  expandedCount: number
  allExpanded: boolean
  viewMode: "unified" | "split"
  wrap: boolean
  hideViewed: boolean
  ignoreWhitespace?: boolean
  pendingReviewCount?: number
  reviewSubmitting?: boolean
  disabled?: boolean
}>(), { ignoreWhitespace: false, pendingReviewCount: 0, reviewSubmitting: false, disabled: false })
const emit = defineEmits<{
  expandAll: []
  collapseAll: []
  submitReview: []
  "update:viewMode": [value: "unified" | "split"]
  "update:wrap": [value: boolean]
  "update:hideViewed": [value: boolean]
  "update:ignoreWhitespace": [value: boolean]
}>()
const { t } = useI18n()

const progress = computed(() => props.summary.files > 0
  ? Math.min(100, Math.round((props.viewedCount / props.summary.files) * 100))
  : 0)
</script>

<template>
  <div class="flex min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-ui-border bg-ui-canvas px-3 py-1.5 text-xs text-ui-text-muted" data-git-review-toolbar>
    <span class="font-medium text-ui-text" data-git-files-count>{{ t("panel.filesChanged", { count: summary.files }) }}</span>
    <span class="whitespace-nowrap font-mono" data-git-total-stats>
      <span v-if="summary.additions" class="text-ui-success">+{{ summary.additions }}</span>
      <span v-if="summary.deletions" class="ml-1 text-ui-danger">−{{ summary.deletions }}</span>
    </span>
    <div class="flex min-w-0 items-center gap-2" data-git-viewed-progress>
      <ProgressRoot
        :model-value="progress"
        :max="100"
        class="relative h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-ui-hover"
        :aria-label="t('panel.viewedProgress')"
      >
        <ProgressIndicator class="h-full w-full bg-ui-success ui-motion" :style="{ transform: `translateX(-${100 - progress}%)` }" />
      </ProgressRoot>
      <span class="whitespace-nowrap tabular-nums">{{ t("panel.viewedCount", { viewed: viewedCount, total: summary.files }) }}</span>
    </div>
    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      <UiButton
        variant="default"
        size="sm"
        class="mr-1 gap-1.5"
        :label="t('panel.sendReview', { count: pendingReviewCount })"
        :loading="reviewSubmitting"
        :disabled="disabled || reviewSubmitting || pendingReviewCount === 0"
        data-git-submit-review
        @click="emit('submitReview')"
      >
        <Send v-if="!reviewSubmitting" :size="13" :stroke-width="1.75" aria-hidden="true" />
        <span>{{ t("panel.sendReviewAction", { count: pendingReviewCount }) }}</span>
      </UiButton>
      <UiButton variant="ghost" size="icon" :label="t('panel.expandAll')" :disabled="disabled || !summary.files || allExpanded" data-git-expand-all @click="emit('expandAll')">
        <ChevronsUpDown :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
      <UiButton variant="ghost" size="icon" :label="t('panel.collapseAll')" :disabled="disabled || expandedCount === 0" data-git-collapse-all @click="emit('collapseAll')">
        <ChevronsDownUp :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
      <UiDropdownMenu :label="t('panel.diffSettings')" trigger-variant="icon" menu-class="min-w-48">
        <template #trigger><SlidersHorizontal :size="15" :stroke-width="1.75" aria-hidden="true" /></template>
        <UiMenuLabel>{{ t("panel.diffSettings") }}</UiMenuLabel>
        <UiMenuRadioGroup :model-value="viewMode" @update:model-value="value => emit('update:viewMode', value === 'split' ? 'split' : 'unified')">
          <UiMenuRadioItem value="unified" :icon="FileDiff" data-git-view-mode="unified">{{ t("panel.diffViewMode.unified") }}</UiMenuRadioItem>
          <UiMenuRadioItem value="split" :icon="Columns2" data-git-view-mode="split">{{ t("panel.diffViewMode.split") }}</UiMenuRadioItem>
        </UiMenuRadioGroup>
        <UiMenuSeparator />
        <UiMenuCheckboxItem :checked="wrap" data-git-toggle-wrap @update:checked="emit('update:wrap', $event)">{{ t("panel.softWrap") }}</UiMenuCheckboxItem>
        <UiMenuCheckboxItem :checked="ignoreWhitespace" data-git-toggle-ignore-whitespace @update:checked="emit('update:ignoreWhitespace', $event)">{{ t("panel.hideWhitespace") }}</UiMenuCheckboxItem>
        <UiMenuCheckboxItem :checked="hideViewed" data-git-toggle-hide-viewed @update:checked="emit('update:hideViewed', $event)">{{ t("panel.hideViewed") }}</UiMenuCheckboxItem>
      </UiDropdownMenu>
    </div>
  </div>
</template>
