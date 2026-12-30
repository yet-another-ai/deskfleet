<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { ArrowUp, CheckSquare, Copy, File, Folder, FolderOpen, Home, RefreshCw, Square } from "@lucide/vue"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { FileEntry, FileListing, FileLocation, FilesApi, FileTarget } from "@deskfleet/client/files"
import { useDropZone } from "../../composables/useDropZone.ts"
import { fileSize } from "../../services/file-format.ts"
const props = withDefaults(defineProps<{ api: FilesApi; target: FileTarget; name: string; revision?: number; resetKey: number; selection: FileEntry[]; initialPath?: string; selectable?: boolean; droppable?: boolean; dropDisabled?: boolean }>(), { selectable: true, droppable: false, dropDisabled: false })
const emit = defineEmits<{ selection: [entries: FileEntry[]]; location: [location: FileLocation | undefined]; dropFiles: [transfer: DataTransfer, directoryPath?: string] }>()
const { t } = useI18n()
function isNativeOhos(): boolean {
  const capacitor = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string } }).Capacitor
  return Boolean(capacitor?.isNativePlatform?.() && capacitor.getPlatform?.() === "ohos")
}
/** HarmonyOS NEXT has no external folder picker; downloads stay in the app Documents root. */
const canChooseLocalDirectory = !isNativeOhos()
const listing = ref<FileListing>()
const target = computed<FileTarget>(() => props.target.kind === "local" && listing.value?.grantId
  ? { kind: "local", grantId: listing.value.grantId } : props.target)
const selected = computed(() => new Set(props.selection.map(entry => entry.path)))
const hidden = ref(false)
const loading = ref(false)
const error = shallowRef<unknown>()
const entries = computed(() => listing.value?.entries.filter(entry => hidden.value || !entry.name.startsWith('.')) ?? [])
const paneRef = useTemplateRef<HTMLElement>("paneRef")
function directoryFromTarget(node: EventTarget | null): string | undefined {
  const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null
  const path = element?.closest("[data-drop-directory]")?.getAttribute("data-drop-directory") ?? undefined
  return path && entries.value.some(entry => entry.kind === "directory" && entry.path === path) ? path : undefined
}
const { isOverDropZone, dropTarget: activeDropDirectory } = useDropZone(paneRef, {
  enabled: () => props.droppable,
  disabled: () => props.dropDisabled,
  resolveTarget: event => directoryFromTarget(event.target),
  onDrop: (transfer, targetDirectory) => emit("dropFiles", transfer, targetDirectory),
})
let requestedPath: string | undefined
let generation = 0
let disposed = false
let refreshing = false
let dirty = false
const pendingDestinations = new Set<string>()
function directoryKey(target: FileTarget, path: string): string {
  return target.kind === "local"
    ? JSON.stringify(["local", target.grantId, path])
    : JSON.stringify(["machine", target.teamId, target.machineId, path])
}
function clearSelection(): void { emit("selection", []) }
function select(entry: FileEntry): void {
  const next = new Set(selected.value)
  if (!next.delete(entry.path)) next.add(entry.path)
  emit("selection", listing.value?.entries.filter(value => next.has(value.path)) ?? [])
}
async function navigate(path?: string, chosen?: FileListing): Promise<void> {
  const current = ++generation
  refreshing = dirty = false
  pendingDestinations.clear()
  requestedPath = path
  loading.value = true; error.value = undefined
  emit("location", undefined); clearSelection()
  try {
    const next = chosen ?? await props.api.list(target.value, path)
    if (disposed || current !== generation) return
    listing.value = next
    dirty ||= pendingDestinations.has(directoryKey(target.value, next.path))
    emit("location", { target: target.value, path: next.path })
  } catch (reason) {
    if (!disposed && current === generation) error.value = reason
  } finally {
    if (current === generation) {
      pendingDestinations.clear()
      loading.value = false
      if (dirty && !error.value) void refreshDirectory()
    }
  }
}
async function choose(): Promise<void> {
  const current = generation
  try {
    const next = await props.api.chooseLocalDirectory()
    if (next && !disposed && current === generation) await navigate(next.path, next)
  } catch (reason) { if (!disposed && current === generation) error.value = reason }
}
// Completion is an invalidation of the destination, never a navigation.
// Preserve the visible list and coalesce further hints during a read.
function invalidate(destination: FileLocation): void {
  const key = directoryKey(destination.target, destination.path)
  // The initial listing supplies the local grant and default directory.
  // Compare only against the resolved location for this navigation.
  if (loading.value) {
    pendingDestinations.add(key)
    return
  }
  if (!listing.value || key !== directoryKey(target.value, listing.value.path)) return
  dirty = true
  if (!refreshing && !error.value) void refreshDirectory()
}
defineExpose({ invalidate })

async function refreshDirectory(): Promise<void> {
  const current = generation
  const previous = listing.value
  if (!previous || disposed) return
  refreshing = true
  try {
    do {
      dirty = false
      const next = await props.api.list(target.value, previous.path)
      if (disposed || current !== generation) return
      if (next.path !== previous.path || next.grantId !== previous.grantId) {
        await navigate(next.path, next)
        return
      }
      listing.value = next
      const selectedKinds = new Map(props.selection.map(entry => [entry.path, entry.kind]))
      if (selectedKinds.size) emit("selection", next.entries.filter(entry => selectedKinds.get(entry.path) === entry.kind))
    } while (dirty)
  } catch (reason) {
    if (disposed || current !== generation) return
    // A revoked grant must not leave an actionable selection.
    error.value = reason
    emit("location", undefined)
    clearSelection()
  } finally { if (current === generation) refreshing = false }
}
function refreshListing(): void {
  if (listing.value) void refreshDirectory()
  else void navigate(requestedPath)
}
watch(() => props.revision, () => {
  dirty = true
  if (!loading.value && !refreshing) void refreshDirectory()
})
watch(() => props.resetKey, () => {
  listing.value = undefined
  requestedPath = undefined
  error.value = undefined
  emit("location", undefined)
  clearSelection()
  void navigate()
})
onMounted(() => { void navigate(props.initialPath) })
watch(hidden, clearSelection)
onBeforeUnmount(() => { disposed = true; ++generation; pendingDestinations.clear() })
</script>

<template>
  <section ref="paneRef" class="flex min-h-64 min-w-0 flex-col overflow-hidden rounded-lg border ui-motion @[36rem]/files:min-h-0" :class="isOverDropZone ? (activeDropDirectory ? 'border-ui-accent/50' : 'border-ui-accent bg-ui-accent/5') : 'border-ui-border'" :data-dropping="isOverDropZone ? '' : undefined" :aria-label="name">
    <div class="flex shrink-0 items-center justify-between px-3 py-2"><span class="truncate text-sm font-medium">{{ name }}</span><UiButton v-if="target.kind === 'local' && canChooseLocalDirectory" variant="ghost" size="icon" :label="t('files.chooseFolder')" @click="choose"><FolderOpen :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton></div>
    <nav class="flex min-w-0 shrink-0 items-center gap-1 px-2 pb-2" :aria-label="t('folderPicker.location')">
      <UiButton variant="ghost" size="icon" :label="t('folderPicker.home')" @click="navigate(listing?.homePath)"><Home :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      <UiButton variant="ghost" size="icon" :label="t('folderPicker.up')" :disabled="!listing?.parentPath" @click="navigate(listing?.parentPath ?? undefined)"><ArrowUp :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      <span v-if="listing" class="min-w-0 flex-1 truncate text-xs" :title="listing.path" :data-current-path="listing.path">{{ listing.path }}</span>
      <UiButton variant="ghost" size="icon" :label="t('files.refresh')" :disabled="loading" @click="refreshListing"><RefreshCw :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    </nav>
    <UiScrollArea fade-size="sm" class="max-h-80 min-h-40 flex-1 border-t border-ui-border ui-motion @[36rem]/files:max-h-none @[36rem]/files:min-h-0" :class="isOverDropZone && !activeDropDirectory ? 'bg-ui-accent/5' : 'bg-ui-canvas'" :aria-busy="loading">
      <p v-if="loading" class="m-0 p-3 text-sm text-ui-text-muted" role="status">{{ t('folderPicker.loading') }}</p>
      <ErrorNotice v-else-if="error" :error="error" class="m-3">
        <UiButton v-if="target.kind === 'local' && canChooseLocalDirectory" type="button" @click="choose">{{ t('files.chooseFolder') }}</UiButton>
        <UiButton v-else type="button" @click="navigate(requestedPath)">{{ t('folderPicker.retry') }}</UiButton>
      </ErrorNotice>
      <ul v-else-if="entries.length" class="m-0 list-none p-0">
        <li v-for="entry in entries" :key="entry.path" :data-drop-directory="entry.kind === 'directory' ? entry.path : undefined" :data-dropping-into="activeDropDirectory === entry.path ? '' : undefined" :data-file-entry="entry.path">
          <UiContextMenu :label="entry.name" menu-class="w-48">
            <div class="flex min-w-0 items-center gap-2 px-3 py-2 text-[13px] ui-motion" :class="activeDropDirectory === entry.path ? 'bg-ui-accent/15 text-ui-accent ring-1 ring-inset ring-ui-accent' : selected.has(entry.path) ? 'ui-nav-active' : 'hover:bg-ui-hover'">
              <UiCheckbox v-if="selectable !== false" :model-value="selected.has(entry.path)" :aria-label="t('files.select', { name: entry.name })" @update:model-value="select(entry)" />
              <button type="button" class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left" :aria-label="entry.kind === 'directory' ? t('folderPicker.openFolder', { name: entry.name }) : t('files.select', { name: entry.name })" :disabled="selectable === false && entry.kind === 'file'" @click="entry.kind === 'directory' ? navigate(entry.path) : select(entry)">
                <component :is="entry.kind === 'directory' ? Folder : File" :size="15" class="shrink-0 [.ui-nav-active_&]:text-current" :class="activeDropDirectory === entry.path ? 'text-ui-accent' : 'text-ui-text-muted'" aria-hidden="true" /><span class="truncate" :title="entry.name">{{ entry.name }}</span>
              </button>
              <span v-if="entry.kind === 'file'" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted [.ui-nav-active_&]:text-current">{{ fileSize(entry.size) }}</span>
            </div>
            <template #menu>
              <UiMenuItem v-if="entry.kind === 'directory'" :icon="FolderOpen" data-file-action="open" @select="navigate(entry.path)">{{ t("contextMenu.open") }}</UiMenuItem>
              <UiMenuItem v-if="selectable !== false" :icon="selected.has(entry.path) ? Square : CheckSquare" data-file-action="toggle-select" @select="select(entry)">{{ t(selected.has(entry.path) ? "contextMenu.deselectItem" : "contextMenu.selectItem") }}</UiMenuItem>
              <UiMenuItem :icon="Copy" data-file-action="copy-path" @select="copyClipboardText(entry.path)">{{ t("contextMenu.copyPath") }}</UiMenuItem>
              <UiMenuItem :icon="Copy" data-file-action="copy-name" @select="copyClipboardText(entry.name)">{{ t("contextMenu.copyName") }}</UiMenuItem>
              <UiMenuSeparator />
              <UiMenuItem :icon="RefreshCw" :disabled="loading" data-file-action="refresh" @select="refreshListing">{{ t("files.refresh") }}</UiMenuItem>
            </template>
          </UiContextMenu>
        </li>
      </ul>
      <p v-else class="m-0 p-3 text-sm text-ui-text-muted">{{ t('files.empty') }}</p>
    </UiScrollArea>
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-t border-ui-border px-3 py-1.5 text-xs text-ui-text-muted">
      <button v-for="root in listing?.roots" :key="root.path" type="button" class="cursor-pointer rounded px-1 ui-motion hover:bg-ui-hover" :title="root.path" @click="navigate(root.path)">{{ root.name }}</button>
      <label class="ml-auto flex items-center gap-1.5"><UiCheckbox v-model="hidden" />{{ t('files.showHidden') }}</label>
    </div>
  </section>
</template>
