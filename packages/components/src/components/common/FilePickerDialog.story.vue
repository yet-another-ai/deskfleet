<script setup lang="ts">
import type { FileEntry, FilesApi } from "@deskfleet/client/files"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import FilePickerDialog from "./FilePickerDialog.vue"
import UiButton from "./UiButton.vue"

interface FilePickerState {
  open: boolean
  selected: FileEntry[]
  initialPath: string
  machineName: string
}

const defaultFilesApi: FilesApi = createStoryDesktopApi().files!

const emptyFilesApi: FilesApi = {
  ...defaultFilesApi,
  list: async (_target, path = "/workspace/empty") => ({
    path,
    parentPath: "/workspace",
    homePath: "/Users/ada",
    roots: [{ name: "/", path: "/" }, { name: "Workspace", path: "/workspace" }],
    entries: [],
  }),
}

const errorFilesApi: FilesApi = {
  ...defaultFilesApi,
  list: async () => {
    throw new Error("Permission denied: unable to read directory /root/private")
  },
}

function makeState(overrides: Partial<FilePickerState> = {}): FilePickerState {
  return {
    open: true,
    selected: [],
    initialPath: "/workspace/deskfleet",
    machineName: "MacBook Pro (Studio)",
    ...overrides,
  }
}

function onSelect(state: FilePickerState, entries: FileEntry[]) {
  state.selected = entries
  state.open = false
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/FilePickerDialog">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Choose Files...</UiButton>
            <span v-if="state.selected.length" class="text-xs text-ui-text-muted font-mono">
              Selected: {{ state.selected.map((e: FileEntry) => e.name).join(", ") }}
            </span>
          </div>
          <FilePickerDialog
            v-if="state.open"
            :api="defaultFilesApi"
            :target="{ kind: 'local' }"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="entries => onSelect(state, entries)"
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
      title="Empty Directory"
      :init-state="() => makeState({ initialPath: '/workspace/empty', machineName: 'MacBook Pro (Studio)' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Choose Files...</UiButton>
            <span v-if="state.selected.length" class="text-xs text-ui-text-muted font-mono">
              Selected: {{ state.selected.map((e: FileEntry) => e.name).join(", ") }}
            </span>
          </div>
          <FilePickerDialog
            v-if="state.open"
            :api="emptyFilesApi"
            :target="{ kind: 'local' }"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="entries => onSelect(state, entries)"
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
      :init-state="() => makeState({ initialPath: '/root/private', machineName: 'Linux Build Server' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="flex flex-col items-start gap-3">
          <div class="flex items-center gap-3">
            <UiButton variant="primary" @click="state.open = true">Choose Files...</UiButton>
            <span v-if="state.selected.length" class="text-xs text-ui-text-muted font-mono">
              Selected: {{ state.selected.map((e: FileEntry) => e.name).join(", ") }}
            </span>
          </div>
          <FilePickerDialog
            v-if="state.open"
            :api="errorFilesApi"
            :target="{ kind: 'local' }"
            :initial-path="state.initialPath"
            :machine-name="state.machineName"
            @select="entries => onSelect(state, entries)"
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
