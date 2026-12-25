<script setup lang="ts">
import type { GitFileChange } from "@deskfleet/protocol/git"
import GitDiffCardHeader from "./GitDiffCardHeader.vue"

interface DiffCardHeaderState {
  expanded: boolean
  viewed: boolean
}

const sampleChange: GitFileChange = {
  path: "packages/components/src/components/details/GitDiffCardHeader.vue",
  previousPath: "packages/components/src/components/details/GitChangeFile.vue",
  kind: "staged",
  status: "renamed",
  additions: 24,
  deletions: 6,
}

function makeState(overrides: Partial<DiffCardHeaderState> = {}): DiffCardHeaderState {
  return {
    expanded: false,
    viewed: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Domain/Git & File Transfer/GitDiffCardHeader">
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <GitDiffCardHeader
          repository-id="repo-1"
          :expanded="state.expanded"
          :viewed="state.viewed"
          :change="sampleChange"
          @toggle="state.expanded = !state.expanded"
          @update:viewed="state.viewed = $event"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstCheckbox v-model="state.viewed" title="Viewed" />
      </template>
    </Variant>

    <Variant title="Viewed" :init-state="() => makeState({ viewed: true, expanded: true })">
      <template #default="{ state }">
        <GitDiffCardHeader
          repository-id="repo-1"
          :expanded="state.expanded"
          :viewed="state.viewed"
          :change="sampleChange"
          @toggle="state.expanded = !state.expanded"
          @update:viewed="state.viewed = $event"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstCheckbox v-model="state.viewed" title="Viewed" />
      </template>
    </Variant>
  </Story>
</template>
