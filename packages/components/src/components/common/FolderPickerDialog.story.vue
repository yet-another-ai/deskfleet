<script setup lang="ts">
import type { DirectoryListing } from "@deskfleet/client/filesystem"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import PathPickerDialog from "./PathPickerDialog.vue"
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

const variants = [
  { title: "Default", browse: defaultBrowse, initialPath: "/workspace" },
  { title: "Empty Folder", browse: emptyBrowse, initialPath: "/workspace/empty" },
  { title: "Error State", browse: failingBrowse, initialPath: "/System/Volumes/Data/private" },
]

function makeState(initialPath: string, machineName = "MacBook Pro (Studio)"): FolderPickerState {
  return { open: true, selectedPath: null, initialPath, machineName }
}

function onSelect(state: FolderPickerState, path: string) {
  state.selectedPath = path
  state.open = false
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/FolderPickerDialog">
    <Variant v-for="variant in variants" :key="variant.title" :title="variant.title"
      :init-state="() => makeState(variant.initialPath)" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Browse Folders...</UiButton>
            <span v-if="state.selectedPath" class="text-xs font-mono text-ui-text-muted">
              Selected: {{ state.selectedPath }}
            </span>
          </div>
          <PathPickerDialog
            v-if="state.open"
            :source="{ kind: 'folder', browse: variant.browse }"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select-folder="path => onSelect(state, path)"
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
