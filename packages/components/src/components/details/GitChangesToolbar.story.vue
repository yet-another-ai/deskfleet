<script setup lang="ts">
import type { GitChangesSummary } from "./git-diff-review.ts"
import GitChangesToolbar from "./GitChangesToolbar.vue"

interface ToolbarState {
  viewedCount: number
  expandedCount: number
  allExpanded: boolean
  viewMode: "unified" | "split"
  wrap: boolean
  hideViewed: boolean
  disabled: boolean
}

const summary: GitChangesSummary = {
  files: 4,
  additions: 38,
  deletions: 12,
}

function makeState(overrides: Partial<ToolbarState> = {}): ToolbarState {
  return {
    viewedCount: 2,
    expandedCount: 1,
    allExpanded: false,
    viewMode: "unified",
    wrap: false,
    hideViewed: false,
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Domain/Git & File Transfer/GitChangesToolbar">
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <GitChangesToolbar
          :summary="summary"
          :viewed-count="state.viewedCount"
          :expanded-count="state.expandedCount"
          :all-expanded="state.allExpanded"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
          :hide-viewed="state.hideViewed"
          :disabled="state.disabled"
          @update:view-mode="state.viewMode = $event"
          @update:wrap="state.wrap = $event"
          @update:hide-viewed="state.hideViewed = $event"
          @expand-all="state.expandedCount = summary.files; state.allExpanded = true"
          @collapse-all="state.expandedCount = 0; state.allExpanded = false"
        />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.viewedCount" title="Viewed Count" />
        <HstNumber v-model="state.expandedCount" title="Expanded Count" />
        <HstCheckbox v-model="state.allExpanded" title="All Expanded" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
        <HstCheckbox v-model="state.hideViewed" title="Hide Viewed" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant
      title="All Viewed"
      :init-state="() => makeState({ viewedCount: 4, allExpanded: true, expandedCount: 4, hideViewed: true })"
    >
      <template #default="{ state }">
        <GitChangesToolbar
          :summary="summary"
          :viewed-count="state.viewedCount"
          :expanded-count="state.expandedCount"
          :all-expanded="state.allExpanded"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
          :hide-viewed="state.hideViewed"
          :disabled="state.disabled"
          @update:view-mode="state.viewMode = $event"
          @update:wrap="state.wrap = $event"
          @update:hide-viewed="state.hideViewed = $event"
          @expand-all="state.expandedCount = summary.files; state.allExpanded = true"
          @collapse-all="state.expandedCount = 0; state.allExpanded = false"
        />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.viewedCount" title="Viewed Count" />
        <HstNumber v-model="state.expandedCount" title="Expanded Count" />
        <HstCheckbox v-model="state.allExpanded" title="All Expanded" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
        <HstCheckbox v-model="state.hideViewed" title="Hide Viewed" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
