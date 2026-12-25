<script setup lang="ts">
import type { LocalApplicationsApi } from "@deskfleet/client/applications"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import OpenWithMenu from "./OpenWithMenu.vue"

const defaultApplicationsApi: LocalApplicationsApi = createStoryDesktopApi().applications!

interface OpenWithMenuState {
  machineId: string
  workspaceId: string
  worktreeId: string
  directoryIndex: number | undefined
  directoryPath: string
  compact: boolean
  split: boolean
  hideError: boolean
  disabled: boolean
}

function makeState(overrides: Partial<OpenWithMenuState> = {}): OpenWithMenuState {
  return {
    machineId: "machine-1",
    workspaceId: "ws-1",
    worktreeId: "",
    directoryIndex: undefined,
    directoryPath: "",
    compact: false,
    split: false,
    hideError: false,
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/OpenWithMenu">
    <Variant title="Default Dropdown" :init-state="() => makeState()">
      <template #default="{ state }">
        <OpenWithMenu
          :api="defaultApplicationsApi"
          :machine-id="state.machineId"
          :workspace-id="state.workspaceId || undefined"
          :worktree-id="state.worktreeId || undefined"
          :directory-index="state.directoryIndex"
          :directory-path="state.directoryPath || undefined"
          :compact="state.compact"
          :split="state.split"
          :hide-error="state.hideError"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.machineId" title="Machine ID" />
        <HstText v-model="state.workspaceId" title="Workspace ID" />
        <HstText v-model="state.worktreeId" title="Worktree ID" />
        <HstText v-model="state.directoryPath" title="Directory Path" />
        <HstCheckbox v-model="state.compact" title="Compact" />
        <HstCheckbox v-model="state.split" title="Split" />
        <HstCheckbox v-model="state.hideError" title="Hide Error" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Split Primary Editor Button" :init-state="() => makeState({ split: true })">
      <template #default="{ state }">
        <OpenWithMenu
          :api="defaultApplicationsApi"
          :machine-id="state.machineId"
          :workspace-id="state.workspaceId || undefined"
          :worktree-id="state.worktreeId || undefined"
          :directory-index="state.directoryIndex"
          :directory-path="state.directoryPath || undefined"
          :compact="state.compact"
          :split="state.split"
          :hide-error="state.hideError"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.machineId" title="Machine ID" />
        <HstText v-model="state.workspaceId" title="Workspace ID" />
        <HstText v-model="state.worktreeId" title="Worktree ID" />
        <HstText v-model="state.directoryPath" title="Directory Path" />
        <HstCheckbox v-model="state.compact" title="Compact" />
        <HstCheckbox v-model="state.split" title="Split" />
        <HstCheckbox v-model="state.hideError" title="Hide Error" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant
      title="Compact Icon Only"
      :init-state="() => makeState({ compact: true, directoryIndex: 1, directoryPath: '/workspace/deskfleet-docs' })"
    >
      <template #default="{ state }">
        <OpenWithMenu
          :api="defaultApplicationsApi"
          :machine-id="state.machineId"
          :workspace-id="state.workspaceId || undefined"
          :worktree-id="state.worktreeId || undefined"
          :directory-index="state.directoryIndex"
          :directory-path="state.directoryPath || undefined"
          :compact="state.compact"
          :split="state.split"
          :hide-error="state.hideError"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.machineId" title="Machine ID" />
        <HstText v-model="state.workspaceId" title="Workspace ID" />
        <HstText v-model="state.worktreeId" title="Worktree ID" />
        <HstNumber v-model="state.directoryIndex" title="Directory Index" />
        <HstText v-model="state.directoryPath" title="Directory Path" />
        <HstCheckbox v-model="state.compact" title="Compact" />
        <HstCheckbox v-model="state.split" title="Split" />
        <HstCheckbox v-model="state.hideError" title="Hide Error" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
