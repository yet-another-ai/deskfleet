<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { ArrowLeft, ArrowRight, PictureInPicture2 } from "@lucide/vue"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FileEntry, FileLocation, FilesApi, FileTarget, FileTransfer } from "@deskfleet/client/files"
import { useTransferActions } from "./useTransferActions.ts"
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
const transfers = shallowRef<FileTransfer[]>([])
const { pending, error, reset, cancel, retry } = useTransferActions(props.api)
const busy = ref(false)
const localPane = useTemplateRef<InstanceType<typeof FileBrowserPane>>("localPane")
const remotePane = useTemplateRef<InstanceType<typeof FileBrowserPane>>("remotePane")
let disposed = false
let eventRevision = 0
const relevant = (target: FileTarget) => target.kind === props.target.kind && (target.kind === "local" || (props.target.kind === "machine" && target.machineId === props.target.machineId && target.teamId === props.target.teamId))
const tasks = computed(() => transfers.value.filter(task => relevant(task.source.target) || relevant(task.destination.target)))
const activeCount = computed(() => tasks.value.filter(task => !["completed", "failed", "cancelled"].includes(task.state)).length)
function apply(next: FileTransfer[], initial = false): void {
  if (disposed) return
  const previous = new Map(transfers.value.map(task => [task.id, task]))
  transfers.value = next.map(task => {
    const prior = previous.get(task.id)
    if (task.state !== "completed" || initial) return task
    // A completion can race the initial snapshot, before we know the task.
    if (prior?.state === "completed") return prior
    if (task.destination.target.kind === "local") localPane.value?.invalidate(task.destination)
    else remotePane.value?.invalidate(task.destination)
    return task
  })
}
const unsubscribe = props.api.onChanged(next => { ++eventRevision; apply(next) })
function resetBrowsers(): void {
  paths.value = {}
  selection.value = { local: [], remote: [] }
  reset()
  busy.value = false
  eventRevision++
  transfers.value = []
  resetKey.value += 1
}
const unsubscribeAccount = client.central?.onEvent(event => { if (event.type === "accountChanged") resetBrowsers() })
async function operation(action: () => Promise<unknown>): Promise<void> {
  if (busy.value) return
  const current = resetKey.value
  busy.value = true; error.value = undefined
  try { await action() } catch (reason) { if (!disposed && current === resetKey.value) error.value = reason }
  finally { if (!disposed && current === resetKey.value) busy.value = false }
}
function transfer(side: "local" | "remote"): void {
  const other = side === "local" ? "remote" : "local"
  const destination = paths.value[other]
  const source = paths.value[side]
  if (!destination || !source) return
  const entries = [...selection.value[side]]
  const current = resetKey.value
  void operation(async () => {
    for (const entry of entries) {
      if (disposed || current !== resetKey.value) break
      // Vue proxies, including nested targets, cannot cross the Electron bridge or queue clone.
      await props.api.enqueue({
        kind: entry.kind,
        source: { target: { ...source.target }, path: entry.path },
        destination: { target: { ...destination.target }, path: destination.path },
      })
      if (paths.value[side] === source) selection.value[side] = selection.value[side].filter(selected => selected.path !== entry.path)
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
onMounted(async () => {
  const version = eventRevision
  try {
    const next = await props.api.transfers()
    if (version === eventRevision) apply(next, true)
  } catch (reason) { if (!disposed && version === eventRevision) error.value = reason }
})
onBeforeUnmount(() => { disposed = true; unsubscribe(); unsubscribeAccount?.() })
</script>

<template>
  <div class="@container/files flex min-h-0 min-w-0 flex-1 flex-col">
    <div class="flex min-w-0 flex-1 flex-col @[36rem]/files:min-h-0">
      <!-- The outer page can scroll. Keep long listings out of its intrinsic height. -->
      <div
        class="grid grid-cols-1 grid-rows-[20rem_auto_20rem] gap-3
          @[36rem]/files:min-h-80 @[36rem]/files:flex-1 @[36rem]/files:[contain:size]
          @[36rem]/files:grid-cols-[minmax(0,1fr)_2rem_minmax(0,1fr)] @[36rem]/files:grid-rows-1"
      >
        <FileBrowserPane ref="localPane" :api="api" :target="local" :name="t('files.local')" :reset-key="resetKey" :selection="selection.local" @selection="selection.local = $event" @location="paths.local = $event" />
        <div class="flex items-center justify-center gap-2 @[36rem]/files:flex-col">
          <UiButton variant="ghost" size="icon" :label="t('files.send')" :disabled="busy || !selection.local.length || !paths.remote" class="[transform:rotate(90deg)] @[36rem]/files:[transform:none]" @click="transfer('local')"><ArrowRight :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <UiButton variant="ghost" size="icon" :label="t('files.receive')" :disabled="busy || !selection.remote.length || !paths.local" class="[transform:rotate(90deg)] @[36rem]/files:[transform:none]" @click="transfer('remote')"><ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
        <FileBrowserPane ref="remotePane" :api="api" :target="target" :name="machineName" :reset-key="resetKey" :selection="selection.remote" :droppable="!!api.enqueueDropped" :drop-disabled="busy || !paths.remote" @selection="selection.remote = $event" @location="paths.remote = $event" @drop-files="dropRemote" />
      </div>
      <section class="mt-5 shrink-0" :aria-label="t('files.queue')">
        <div class="mb-2 flex min-h-7 items-center gap-2">
          <div class="text-sm font-medium">{{ t('files.queue') }}<span v-if="activeCount" class="ml-1.5 text-xs font-normal text-ui-text-muted">({{ activeCount }})</span></div>
          <UiButton v-if="miniWindowAvailable" variant="ghost" size="icon" :label="t('files.mini.open')" data-testid="open-transfer-mini" @click="operation(() => api.openTransferMiniWindow!())"><PictureInPicture2 :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
        <p v-if="!tasks.length" class="m-0 py-3 text-sm text-ui-text-muted">{{ t('files.noTransfers') }}</p>
        <UiScrollArea v-else fade-size="sm" class="max-h-64 border-t border-ui-border">
          <ul class="m-0 list-none p-0">
            <FileTransferRow v-for="task in tasks" :key="task.id" :task="task" :busy="pending.has(task.id)" @cancel="cancel" @retry="retry" />
          </ul>
        </UiScrollArea>
      </section>
      <ErrorNotice v-if="error" :error="error" class="mt-3 shrink-0" />
    </div>
  </div>
</template>
