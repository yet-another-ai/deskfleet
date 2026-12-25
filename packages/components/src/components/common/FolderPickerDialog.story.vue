<script setup lang="ts">
import type { DirectoryListing } from "@deskfleet/client/filesystem"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import FolderPickerDialog from "./FolderPickerDialog.vue"
import UiButton from "./UiButton.vue"

interface FolderPickerState {
  open: boolean
  selectedPath: string | null
  initialPath: string
  machineName: string
}

const defaultBrowse = createStoryDesktopApi().filesystem.listDirectories

const emptyBrowse = async (path = "/workspace/empty"): Promise<DirectoryListing> => ({
  path,
  parentPath: "/workspace",
  homePath: "/Users/ada",
  roots: [{ name: "/", path: "/" }, { name: "Home", path: "/Users/ada" }],
  directories: [],
})

const failingBrowse = async (): Promise<DirectoryListing> => {
  throw new Error("EACCES: permission denied, scandir '/System/Volumes/Data/private'")
}

function makeState(overrides: Partial<FolderPickerState> = {}): FolderPickerState {
  return {
    open: true,
    selectedPath: null,
    initialPath: "/workspace",
    machineName: "MacBook Pro (Studio)",
    ...overrides,
  }
}

function onSelect(state: FolderPickerState, path: string) {
  state.selectedPath = path
  state.open = false
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/FolderPickerDialog">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Browse Folders...</UiButton>
            <span v-if="state.selectedPath" class="text-xs font-mono text-ui-text-muted">
              Selected: {{ state.selectedPath }}
            </span>
          </div>
          <FolderPickerDialog
            v-if="state.open"
            :browse="defaultBrowse"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="path => onSelect(state, path)"
            @cancel="state.open = false"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.initialPath" title="Initial Path" />
        <HstText v-model="state.machineName" title="Machine Name" />
      </template>
    </Variant>

    <Variant
      title="Empty Folder"
      :init-state="() => makeState({ initialPath: '/workspace/empty' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Browse Folders...</UiButton>
            <span v-if="state.selectedPath" class="text-xs font-mono text-ui-text-muted">
              Selected: {{ state.selectedPath }}
            </span>
          </div>
          <FolderPickerDialog
            v-if="state.open"
            :browse="emptyBrowse"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="path => onSelect(state, path)"
            @cancel="state.open = false"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.initialPath" title="Initial Path" />
        <HstText v-model="state.machineName" title="Machine Name" />
      </template>
    </Variant>

    <Variant
      title="Error State"
      :init-state="() => makeState({ initialPath: '/System/Volumes/Data/private' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Browse Folders...</UiButton>
            <span v-if="state.selectedPath" class="text-xs font-mono text-ui-text-muted">
              Selected: {{ state.selectedPath }}
            </span>
          </div>
          <FolderPickerDialog
            v-if="state.open"
            :browse="failingBrowse"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="path => onSelect(state, path)"
            @cancel="state.open = false"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.initialPath" title="Initial Path" />
        <HstText v-model="state.machineName" title="Machine Name" />
      </template>
    </Variant>
  </Story>
</template>
