<script setup lang="ts">
import type { FileEntry, FilesApi } from "@deskfleet/client/files"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import PathPickerDialog from "./PathPickerDialog.vue"
import UiButton from "./UiButton.vue"

interface FilePickerState {
  open: boolean
  selected: FileEntry[]
  initialPath: string
  machineName: string
}

const defaultFilesApi: FilesApi = createStoryDesktopApi().files!

const emptyFilesApi: Pick<FilesApi, "list"> = {
  list: async (_target, path = "/workspace/empty") => ({
    path,
    parentPath: "/workspace",
    homePath: "/Users/ada",
    roots: [{ name: "/", path: "/" }, { name: "Workspace", path: "/workspace" }],
    entries: [],
  }),
}

const errorFilesApi: Pick<FilesApi, "list"> = {
  list: async () => {
    throw new Error("Permission denied: unable to read directory /root/private")
  },
}

const variants = [
  { title: "Default", api: defaultFilesApi, initialPath: "/workspace/deskfleet" },
  { title: "Empty Directory", api: emptyFilesApi, initialPath: "/workspace/empty" },
  { title: "Error State", api: errorFilesApi, initialPath: "/root/private", machineName: "Linux Build Server" },
]

function makeState(initialPath: string, machineName = "MacBook Pro (Studio)"): FilePickerState {
  return { open: true, selected: [], initialPath, machineName }
}

function onSelect(state: FilePickerState, entries: FileEntry[]) {
  state.selected = entries
  state.open = false
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/FilePickerDialog">
    <Variant v-for="variant in variants" :key="variant.title" :title="variant.title"
      :init-state="() => makeState(variant.initialPath, variant.machineName)" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Choose Files...</UiButton>
            <span v-if="state.selected.length" class="text-xs text-ui-text-muted font-mono">
              Selected: {{ state.selected.map((e: FileEntry) => e.name).join(", ") }}
            </span>
          </div>
          <PathPickerDialog
            v-if="state.open"
            :source="{ kind: 'file', api: variant.api, target: { kind: 'local' } }"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select-files="entries => onSelect(state, entries)"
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
