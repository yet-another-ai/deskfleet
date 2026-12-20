<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { ArrowLeft, ArrowRight, PictureInPicture2 } from "@lucide/vue"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FileConflict, FileEntry, FileLocation, FilesApi, FileTarget, FileTransfer } from "@deskfleet/client/files"
import FileBrowserPane from "./FileBrowserPane.vue"
import FileTransferRow from "./FileTransferRow.vue"

const client = usePlatformClient()
const props = defineProps<{ api: FilesApi; target: FileTarget; machineName: string }>()
const { t } = useI18n()
const miniWindowAvailable = client.platform !== "web" && !client.mobile && typeof props.api.openTransferMiniWindow === "function"
const local: FileTarget = { kind: "local" }
const paths = ref<{ local?: FileLocation; remote?: FileLocation }>({})
const selection = ref<{ local: FileEntry[]; remote: FileEntry[] }>({ local: [], remote: [] })
const resetKey = ref(0)
const transfers = ref<FileTransfer[]>([])
const error = shallowRef<unknown>()
const busy = ref(false)
const revision = ref(0)
let disposed = false
let eventRevision = 0
const relevant = (target: FileTarget) => target.kind === props.target.kind && (target.kind === "local" || (props.target.kind === "machine" && target.machineId === props.target.machineId && target.teamId === props.target.teamId))
const tasks = computed(() => transfers.value.filter(task => relevant(task.source.target) || relevant(task.destination.target)))
const activeCount = computed(() => tasks.value.filter(task => !["completed", "failed", "cancelled"].includes(task.state)).length)
function apply(next: FileTransfer[]): void {
  if (disposed) return
  const finished = next.some(task => task.state === "completed" && transfers.value.some(previous => previous.id === task.id && previous.state !== "completed"))
  transfers.value = next
  if (finished) ++revision.value
}
const unsubscribe = props.api.onChanged(next => { ++eventRevision; apply(next) })
function resetBrowsers(): void {
  paths.value = {}
  selection.value = { local: [], remote: [] }
  error.value = undefined
  resetKey.value += 1
}
const unsubscribeAccount = client.central?.onEvent(event => { if (event.type === "accountChanged") resetBrowsers() })
async function operation(action: () => Promise<unknown>): Promise<void> {
  if (busy.value) return
  busy.value = true; error.value = undefined
  try { await action() } catch (reason) { if (!disposed) error.value = reason }
  finally { if (!disposed) busy.value = false }
}
function transfer(side: "local" | "remote"): void {
  const other = side === "local" ? "remote" : "local"
  const destination = paths.value[other]
  const source = paths.value[side]
  if (!destination || !source) return
  const entries = [...selection.value[side]]
  void operation(async () => {
    for (const entry of entries) {
      // Vue proxies, including nested targets, cannot cross the Electron bridge or queue clone.
      await props.api.enqueue({
        kind: entry.kind,
        source: { target: { ...source.target }, path: entry.path },
        destination: { target: { ...destination.target }, path: destination.path },
      })
      selection.value[side] = selection.value[side].filter(selected => selected.path !== entry.path)
    }
  })
}
function dropRemote(dataTransfer: DataTransfer, directoryPath?: string): void {
  const destination = paths.value.remote
  const enqueueDropped = props.api.enqueueDropped
  if (busy.value || !destination || !enqueueDropped) return
  const target = { target: { ...destination.target }, path: directoryPath ?? destination.path }
  void operation(() => enqueueDropped.call(props.api, dataTransfer, target))
}
function retry(task: FileTransfer, conflict?: FileConflict): void { void operation(() => props.api.retry(task.id, conflict)) }
onMounted(() => {
  const version = eventRevision
  void operation(async () => { const next = await props.api.transfers(); if (version === eventRevision) apply(next) })
})
onBeforeUnmount(() => { disposed = true; unsubscribe(); unsubscribeAccount?.() })
</script>

<template>
  <div class="@container/files flex min-h-0 min-w-0 flex-1 flex-col">
    <div class="flex min-w-0 flex-1 flex-col @[36rem]/files:min-h-0">
      <div class="grid flex-1 grid-cols-1 gap-3 @[36rem]/files:min-h-0 @[36rem]/files:grid-cols-[minmax(0,1fr)_2rem_minmax(0,1fr)]">
        <FileBrowserPane :api="api" :target="local" :name="t('files.local')" :revision="revision" :reset-key="resetKey" :selection="selection.local" @selection="selection.local = $event" @location="paths.local = $event" />
        <div class="flex items-center justify-center gap-2 @[36rem]/files:flex-col">
          <UiButton variant="ghost" size="icon" :label="t('files.send')" :disabled="busy || !selection.local.length || !paths.remote" class="[transform:rotate(90deg)] @[36rem]/files:[transform:none]" @click="transfer('local')"><ArrowRight :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <UiButton variant="ghost" size="icon" :label="t('files.receive')" :disabled="busy || !selection.remote.length || !paths.local" class="[transform:rotate(90deg)] @[36rem]/files:[transform:none]" @click="transfer('remote')"><ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
        <FileBrowserPane :api="api" :target="target" :name="machineName" :revision="revision" :reset-key="resetKey" :selection="selection.remote" :droppable="!!api.enqueueDropped" :drop-disabled="busy || !paths.remote" @selection="selection.remote = $event" @location="paths.remote = $event" @drop-files="dropRemote" />
      </div>
      <section class="mt-5 shrink-0" :aria-label="t('files.queue')">
        <div class="mb-2 flex min-h-7 items-center gap-2">
          <div class="text-sm font-medium">{{ t('files.queue') }}<span v-if="activeCount" class="ml-1.5 text-xs font-normal text-ui-text-muted">({{ activeCount }})</span></div>
          <UiButton v-if="miniWindowAvailable" variant="ghost" size="icon" :label="t('files.mini.open')" data-testid="open-transfer-mini" @click="operation(() => api.openTransferMiniWindow!())"><PictureInPicture2 :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
        <p v-if="!tasks.length" class="m-0 py-3 text-sm text-ui-text-muted">{{ t('files.noTransfers') }}</p>
        <UiScrollArea v-else fade-size="sm" class="max-h-64 border-t border-ui-border">
          <ul class="m-0 list-none p-0">
            <FileTransferRow v-for="task in tasks" :key="task.id" :task="task" :busy="busy" @cancel="task => operation(() => api.cancel(task.id))" @retry="retry" />
          </ul>
        </UiScrollArea>
      </section>
      <ErrorNotice v-if="error" :error="error" class="mt-3 shrink-0" />
    </div>
  </div>
</template>
