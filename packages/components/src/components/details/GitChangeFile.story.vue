<script setup lang="ts">
import type { GitFileChange } from "@deskfleet/protocol/git"
import GitChangeFile from "./GitChangeFile.vue"

interface GitChangeFileState {
  selected: boolean
  disabled: boolean
  showParent: boolean
  disclosure: boolean
  expanded: boolean
  depth: number
}

const defaultChange: GitFileChange = {
  path: "packages/components/src/components/common/UiButton.vue",
  kind: "unstaged",
  status: "modified",
  additions: 12,
  deletions: 2,
}

const showcaseChanges: Array<{
  change: GitFileChange
  selected: boolean
  disclosure?: boolean
  expanded?: boolean
}> = [
  {
    selected: true,
    change: { path: "packages/components/src/components/common/UiButton.vue", kind: "unstaged", status: "modified", additions: 12, deletions: 2 },
  },
  {
    selected: false,
    change: { path: "packages/components/histoire.config.ts", kind: "staged", status: "added", additions: 28, deletions: 0 },
  },
  {
    selected: false,
    change: { path: "packages/components/src/old-helper.ts", kind: "unstaged", status: "deleted", additions: 0, deletions: 45 },
  },
  {
    selected: false,
    disclosure: true,
    expanded: true,
    change: { path: "packages/components/src/components/details/GitDiffView.vue", previousPath: "packages/components/src/components/GitDiffView.vue", kind: "staged", status: "renamed", additions: 4, deletions: 1 },
  },
  {
    selected: false,
    change: { path: "packages/components/package.json", kind: "unstaged", status: "conflicted", additions: 5, deletions: 5 },
  },
]

function initState(): GitChangeFileState {
  return {
    selected: false,
    disabled: false,
    showParent: true,
    disclosure: false,
    expanded: false,
    depth: 0,
  }
}
</script>

<template>
  <Story title="Domain/Git & File Transfer/GitChangeFile">
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <GitChangeFile
          repository-id="repo-1"
          :selected="state.selected"
          :disabled="state.disabled"
          :show-parent="state.showParent"
          :disclosure="state.disclosure"
          :expanded="state.expanded"
          :depth="state.depth"
          :change="defaultChange"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.selected" title="Selected" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.showParent" title="Show Parent" />
        <HstCheckbox v-model="state.disclosure" title="Disclosure" />
        <HstCheckbox v-model="state.expanded" title="Expanded" />
        <HstNumber v-model="state.depth" title="Depth" />
      </template>
    </Variant>

    <Variant title="All Statuses Showcase" auto-props-disabled>
      <div class="flex max-w-md flex-col gap-1">
        <GitChangeFile
          v-for="item in showcaseChanges"
          :key="item.change.path"
          repository-id="repo-1"
          :selected="item.selected"
          :disabled="false"
          show-parent
          :disclosure="item.disclosure"
          :expanded="item.expanded"
          :change="item.change"
        />
      </div>
    </Variant>
  </Story>
</template>
