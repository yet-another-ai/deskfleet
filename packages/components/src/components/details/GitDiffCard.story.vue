<script setup lang="ts">
import type { GitFileChange } from "@deskfleet/protocol/git"
import { storyPatch } from "../../../histoire/fixtures.ts"
import type { GitDiffCard as GitDiffCardData } from "./git-diff-card.ts"
import GitDiffCard from "./GitDiffCard.vue"

interface DiffCardState {
  expanded: boolean
  viewed: boolean
  connected: boolean
  viewMode: "unified" | "split"
  wrap: boolean
}

const sampleChange: GitFileChange = {
  path: "packages/components/src/components/common/UiButton.vue",
  kind: "unstaged",
  status: "modified",
  additions: 1,
  deletions: 0,
}

const largeChange: GitFileChange = {
  ...sampleChange,
  additions: 420,
  deletions: 80,
}

const sampleRequest = {
  sessionId: "sess-1",
  repositoryId: "repo-1",
  path: sampleChange.path,
  kind: sampleChange.kind,
}

const sampleCard: GitDiffCardData = {
  request: sampleRequest,
  loading: false,
  error: null,
  diff: {
    ...sampleRequest,
    patch: storyPatch,
    binary: false,
    truncated: false,
  },
}

function makeState(overrides: Partial<DiffCardState> = {}): DiffCardState {
  return {
    expanded: true,
    viewed: false,
    connected: true,
    viewMode: "unified",
    wrap: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Collapsible Panels/GitDiffCard">
    <Variant title="Expanded With Diff" :init-state="() => makeState({ expanded: true })">
      <template #default="{ state }">
        <GitDiffCard
          repository-id="repo-1"
          :change="sampleChange"
          :expanded="state.expanded"
          :viewed="state.viewed"
          :connected="state.connected"
          :panel-error="null"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
          :card="sampleCard"
          @toggle="state.expanded = !state.expanded"
          @update:viewed="state.viewed = $event"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstCheckbox v-model="state.viewed" title="Viewed" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Collapsed" :init-state="() => makeState({ expanded: false })">
      <template #default="{ state }">
        <GitDiffCard
          repository-id="repo-1"
          :change="sampleChange"
          :expanded="state.expanded"
          :viewed="state.viewed"
          :connected="state.connected"
          :panel-error="null"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
          :card="sampleCard"
          @toggle="state.expanded = !state.expanded"
          @update:viewed="state.viewed = $event"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstCheckbox v-model="state.viewed" title="Viewed" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Large Diff Prompt" :init-state="() => makeState({ expanded: false, viewed: false })">
      <template #default="{ state }">
        <GitDiffCard
          repository-id="repo-1"
          :change="largeChange"
          :expanded="state.expanded"
          :viewed="state.viewed"
          :connected="state.connected"
          :panel-error="null"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
          :card="sampleCard"
          prompt="large"
          @toggle="state.expanded = !state.expanded"
          @update:viewed="state.viewed = $event"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstCheckbox v-model="state.viewed" title="Viewed" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>
  </Story>
</template>
