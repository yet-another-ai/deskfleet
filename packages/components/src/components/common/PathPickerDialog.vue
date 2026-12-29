<script setup lang="ts">
import UiButton from "./UiButton.vue"
import ErrorNotice from "./ErrorNotice.vue"
import { ArrowUp, Check, ChevronRight, File, Folder, Home, Pencil } from "@lucide/vue"
import { DialogTitle } from "reka-ui"
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FileEntry, FileListing, FilesApi, FileTarget } from "@deskfleet/client/files"
import type { DirectoryListing } from "@deskfleet/client/filesystem"
import { fileSize } from "../../services/file-format.ts"
import { isImeKeyEvent } from "../../services/ime.ts"
import UiCheckbox from "./UiCheckbox.vue"
import UiDialog from "./UiDialog.vue"
import UiScrollArea from "./UiScrollArea.vue"

type PickerSource =
  | { kind: "folder"; browse(path?: string): Promise<DirectoryListing> }
  | { kind: "file"; api: Pick<FilesApi, "list">; target: FileTarget }

const props = defineProps<{ source: PickerSource; initialPath?: string; machineName: string }>()
const emit = defineEmits<{ selectFolder: [path: string]; selectFiles: [entries: FileEntry[]]; cancel: [] }>()
const open = ref(true)
const { t } = useI18n()
const pathInputRef = useTemplateRef<HTMLInputElement>("pathInputRef")
const listing = shallowRef<FileListing | DirectoryListing>()
const files = computed(() => props.source.kind === "file")
const editingPath = ref(false)
const pathInput = ref("")
const loading = ref(false)
const error = shallowRef<unknown>()
const showHidden = ref(false)
const trail = ref<{ name: string; path: string }[]>([])
const selectedPaths = ref(new Set<string>())
const visibleEntries = computed(() => listing.value && "entries" in listing.value
  ? listing.value.entries.filter(entry => showHidden.value || !entry.name.startsWith(".")) : [])
const visibleDirectories = computed(() => listing.value && "directories" in listing.value
  ? listing.value.directories.filter(entry => showHidden.value || !entry.hidden) : [])
const selectedEntries = computed(() => visibleEntries.value.filter(entry => selectedPaths.value.has(entry.path)))
const canSelect = computed(() => {
  if (loading.value) return false
  if (files.value) return !error.value && selectedEntries.value.length > 0
  return editingPath.value ? !!pathInput.value.trim() : !error.value && !!listing.value
})
let requestedPath = props.initialPath
let requestId = 0
let selection: FileEntry[] | string | undefined

function toggleFile(entry: FileEntry): void {
  if (!selectedPaths.value.delete(entry.path)) selectedPaths.value.add(entry.path)
}

function browse(path?: string) {
  const { source } = props
  if (source.kind === "folder") return source.browse(path)
  const grantId = listing.value && "grantId" in listing.value && listing.value.grantId
  const target = source.target.kind === "local" && grantId ? { kind: "local" as const, grantId } : source.target
  return source.api.list(target, path)
}

async function navigate(path?: string, name?: string): Promise<boolean> {
  const request = ++requestId
  requestedPath = path
  editingPath.value = false
  loading.value = true
  error.value = null
  selectedPaths.value.clear()
  try {
    const next = await browse(path)
    if (request !== requestId || !open.value) return false
    const previous = listing.value
    const known = trail.value.findIndex(item => item.path === next.path)
    if (known !== -1) trail.value = trail.value.slice(0, known + 1)
    else if (previous?.path === next.parentPath) trail.value.push({ name: name ?? next.path, path: next.path })
    else trail.value = [{ name: next.path, path: next.path }]
    listing.value = next
    return true
  } catch (reason) {
    if (request === requestId && open.value) error.value = reason
    return false
  } finally {
    if (request === requestId) loading.value = false
  }
}

async function startEditingPath(): Promise<void> {
  if (loading.value || !open.value) return
  pathInput.value = listing.value?.path ?? requestedPath ?? ""
  editingPath.value = true
  await nextTick()
  pathInputRef.value?.focus()
  pathInputRef.value?.select()
}

function submitPathInput(): boolean | Promise<boolean> {
  const path = pathInput.value.trim()
  if (!path || loading.value || !open.value) return false
  if (path !== listing.value?.path || error.value) return navigate(path)
  editingPath.value = false
  return true
}

function onPathEnter(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  event.preventDefault()
  void submitPathInput()
}
function onPathEscape(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  event.stopPropagation()
  event.preventDefault()
  editingPath.value = false
}

async function select(): Promise<void> {
  if (!open.value || !canSelect.value) return
  if (files.value) selection = selectedEntries.value
  else {
    if (editingPath.value && !await submitPathInput()) return
    if (!open.value || loading.value || !listing.value) return
    selection = listing.value.path
  }
  open.value = false
}

function closed(): void {
  if (typeof selection === "string") emit("selectFolder", selection)
  else if (selection) emit("selectFiles", selection)
  else emit("cancel")
}

onMounted(() => { void navigate(props.initialPath) })
onBeforeUnmount(() => { requestId++ })
</script>

<template>
  <UiDialog v-model:open="open" class="w-[36rem]" @close="closed">
    <div class="mb-4 flex items-baseline justify-between gap-3">
      <DialogTitle class="ui-dialog-title">{{ files ? t("filePicker.title") : t("folderPicker.title") }}</DialogTitle>
      <span class="min-w-0 truncate text-sm text-ui-text-muted" :title="machineName">{{ machineName }}</span>
    </div>
    <nav class="mb-3 flex flex-wrap items-center gap-2" :aria-label="t('folderPicker.locations')">
      <UiButton type="button" :aria-label="t('folderPicker.home')" @click="navigate(listing?.homePath)"><Home :size="14" aria-hidden="true" />{{ t("folderPicker.home") }}</UiButton>
      <UiButton type="button" :disabled="!listing?.parentPath" :aria-label="t('folderPicker.up')" @click="navigate(listing?.parentPath ?? undefined)"><ArrowUp :size="14" aria-hidden="true" />{{ t("folderPicker.up") }}</UiButton>
      <UiButton v-for="root in listing?.roots" :key="root.path" type="button" class="font-mono" :data-path="root.path" @click="navigate(root.path)">{{ root.name }}</UiButton>
    </nav>
    <div v-if="listing || editingPath" class="mb-3 flex items-center gap-1 text-sm" :data-current-path="listing?.path ?? undefined">
      <template v-if="editingPath">
        <input
          ref="pathInputRef"
          v-model="pathInput"
          :name="files ? 'file-picker-path' : 'folder-picker-path'"
          class="ui-input min-w-0 flex-1 font-mono text-xs"
          :aria-label="t('folderPicker.location')"
          autocomplete="off"
          :spellcheck="false"
          @keydown.enter="onPathEnter"
          @keydown.esc.stop="onPathEscape"
        />
        <UiButton variant="ghost" size="icon" :label="t('folderPicker.applyPath')" :disabled="loading || !pathInput.trim()" data-apply-path @click="submitPathInput"><Check :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      </template>
      <template v-else-if="listing">
        <nav class="flex min-w-0 flex-1 flex-wrap items-center gap-1" :aria-label="t('folderPicker.location')">
          <template v-for="(item, index) in trail" :key="item.path">
            <ChevronRight v-if="index > 0" :size="12" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            <button type="button" class="max-w-full cursor-pointer break-all rounded-md px-1.5 py-1 text-left font-mono ui-motion hover:bg-ui-hover [&[aria-current]]:font-semibold" :aria-current="index === trail.length - 1 ? 'location' : undefined" @click="navigate(item.path)">{{ item.name }}</button>
          </template>
        </nav>
        <UiButton variant="ghost" size="icon" :label="t('folderPicker.editPath')" data-edit-path @click="startEditingPath"><Pencil :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      </template>
    </div>
    <UiScrollArea fade-size="sm" class="h-64 rounded-xl border border-ui-border bg-ui-canvas" :aria-busy="loading">
      <p v-if="loading" role="status" class="m-0 p-4 text-sm text-ui-text-muted">{{ t("folderPicker.loading") }}</p>
      <ErrorNotice v-else-if="error" :error="error" class="m-4">
        <UiButton type="button" @click="navigate(requestedPath)">{{ t("folderPicker.retry") }}</UiButton>
      </ErrorNotice>
      <ul v-else-if="visibleDirectories.length" :aria-label="t('folderPicker.folders')">
        <li v-for="directory in visibleDirectories" :key="directory.path">
          <button type="button" class="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm ui-motion hover:bg-ui-hover" :aria-label="t('folderPicker.openFolder', { name: directory.name })" :data-path="directory.path" @click="navigate(directory.path, directory.name)">
            <Folder :size="16" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ directory.name }}</span>
            <ChevronRight :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          </button>
        </li>
      </ul>
      <ul v-else-if="visibleEntries.length" class="m-0 list-none p-0" :aria-label="t('filePicker.title')">
        <li v-for="entry in visibleEntries" :key="entry.path" class="flex min-w-0 items-center gap-2 px-3 py-2 text-sm ui-motion hover:bg-ui-hover" :class="selectedPaths.has(entry.path) && 'bg-ui-hover'">
          <UiCheckbox v-if="entry.kind === 'file'" :model-value="selectedPaths.has(entry.path)" :aria-label="t('files.select', { name: entry.name })" @update:model-value="toggleFile(entry)" />
          <span v-else class="w-4 shrink-0" aria-hidden="true" />
          <button
            type="button"
            class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
            :aria-label="entry.kind === 'directory' ? t('folderPicker.openFolder', { name: entry.name }) : t('files.select', { name: entry.name })"
            :data-path="entry.path"
            @click="entry.kind === 'directory' ? navigate(entry.path, entry.name) : toggleFile(entry)"
          >
            <component :is="entry.kind === 'directory' ? Folder : File" :size="16" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ entry.name }}</span>
            <ChevronRight v-if="entry.kind === 'directory'" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
            <span v-else class="shrink-0 text-xs tabular-nums text-ui-text-muted">{{ fileSize(entry.size) }}</span>
          </button>
        </li>
      </ul>
      <p v-else role="status" class="m-0 p-4 text-sm text-ui-text-muted">{{ files ? t("filePicker.empty") : t("folderPicker.empty") }}</p>
    </UiScrollArea>
    <label class="mt-3 flex items-center gap-2 text-sm text-ui-text-muted">
      <UiCheckbox v-model="showHidden" />{{ files ? t("filePicker.showHidden") : t("folderPicker.showHidden") }}
    </label>
    <div class="ui-dialog-actions">
      <UiButton type="button" @click="open = false">{{ t("catalog.cancel") }}</UiButton>
      <UiButton variant="primary" type="button" :disabled="!canSelect" :data-confirm-files="files ? '' : undefined" @click="select">
        {{ files ? t("filePicker.select") : t("folderPicker.select") }}
      </UiButton>
    </div>
  </UiDialog>
</template>
