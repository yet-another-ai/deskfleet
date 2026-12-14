<script setup lang="ts">
import { fileSize } from "../../services/file-format.ts"
import { ArrowLeft, ArrowRight, ChevronDown, ChevronUp, File, Folder, FolderSync, RotateCcw, X } from "@lucide/vue"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FileConflict, FileTransfer, TransferMiniApi } from "@deskfleet/client/files"

const props = defineProps<{ api: TransferMiniApi }>()
const { t } = useI18n()
const transfers = ref<FileTransfer[]>([])
const collapsed = ref(false)
const error = shallowRef<unknown>()
const busy = ref(false)
let disposed = false
let eventRevision = 0

const ACTIVE_STATES = new Set<FileTransfer["state"]>(["queued", "preparing", "transferring", "conflict"])
const activeTasks = computed(() => transfers.value.filter(task => ACTIVE_STATES.has(task.state)))
const finishedTasks = computed(() => transfers.value.filter(task => !ACTIVE_STATES.has(task.state)))
const visibleTasks = computed(() => [...activeTasks.value, ...finishedTasks.value].slice(0, 8))
const activeCount = computed(() => activeTasks.value.length)
const direction = (task: FileTransfer) => task.source.target.kind === "local" ? ArrowRight : ArrowLeft
const directionLabel = (task: FileTransfer) => t(task.source.target.kind === "local" ? "files.send" : "files.receive")
const percent = (task: FileTransfer) => task.totalBytes
  ? Math.min(100, Math.floor(task.transferredBytes / task.totalBytes * 100))
  : task.state === "completed" ? 100 : 0
/** Metadata discovery has no denominator yet; a waiting track covers that short interval. */
const barValue = (task: FileTransfer) => task.state === "preparing" || (task.state === "queued" && task.totalBytes === null) ? undefined : percent(task)
const aggregate = computed<number | undefined>(() => {
  if (!activeTasks.value.length) return undefined
  let transferred = 0
  let total = 0
  for (const task of activeTasks.value) {
    if (task.totalBytes === null) return undefined
    transferred += Math.min(task.transferredBytes, task.totalBytes)
    total += task.totalBytes
  }
  return total ? Math.floor(transferred / total * 100) : 0
})
/** Finished work keeps a full bar only when every item completed; failed or cancelled queues stay neutral. */
const summaryPercent = computed(() => activeCount.value
  ? aggregate.value
  : finishedTasks.value.length && finishedTasks.value.every(task => task.state === "completed") ? 100 : undefined)
const byteSummary = (task: FileTransfer) => task.totalBytes
  ? `${fileSize(task.transferredBytes)} / ${fileSize(task.totalBytes)}`
  : fileSize(task.transferredBytes)

function apply(next: FileTransfer[]): void {
  if (!disposed) transfers.value = next
}
const unsubscribe = props.api.onChanged(next => { ++eventRevision; apply(next) })

async function refresh(): Promise<void> {
  const version = eventRevision
  try {
    const next = await props.api.transfers()
    if (!disposed && version === eventRevision) apply(next)
  } catch (reason) {
    if (!disposed) error.value = reason
  }
}
async function operation(action: () => Promise<unknown>): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  try { await action() } catch (reason) { if (!disposed) error.value = reason }
  finally { if (!disposed) busy.value = false }
}
function retry(task: FileTransfer, conflict?: FileConflict): void { void operation(() => props.api.retry(task.id, conflict)) }
function cancel(task: FileTransfer): void { void operation(() => props.api.cancel(task.id)) }
function toggleCollapsed(): void {
  const next = !collapsed.value
  void operation(async () => {
    await props.api.setCollapsed(next)
    if (!disposed) collapsed.value = next
  })
}
function close(): void { void props.api.close().catch(() => {}) }

onMounted(() => { void refresh() })
onBeforeUnmount(() => { disposed = true; unsubscribe() })
</script>

<template>
  <section
    class="flex h-full w-full flex-col overflow-hidden rounded-[14px] border border-ui-border-strong bg-ui-surface text-ui-text"
    role="region"
    :aria-label="t('files.mini.title')"
    data-testid="file-transfer-mini"
    :data-collapsed="collapsed ? 'true' : 'false'"
  >
    <header class="app-drag flex shrink-0 items-center gap-1.5 border-b border-ui-border py-1.5 pr-1.5 pl-2.5" :class="collapsed && 'border-b-0'">
      <FolderSync :size="14" :stroke-width="1.75" class="shrink-0 text-ui-accent" aria-hidden="true" />
      <div class="flex min-w-0 flex-1 items-baseline gap-1.5">
        <h2 class="m-0 shrink-0 text-[13px] font-semibold">{{ t("files.mini.title") }}</h2>
        <span v-if="activeCount" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted">{{ t("files.mini.active", { count: activeCount }) }}</span>
        <span v-else-if="finishedTasks.length" class="min-w-0 truncate text-[11px] text-ui-text-muted">{{ t("files.mini.finished") }}</span>
      </div>
      <span v-if="activeCount && aggregate !== undefined" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted">{{ aggregate }}%</span>
      <button type="button" class="ui-button-ghost app-no-drag h-7 w-7 shrink-0 p-0" :aria-label="t(collapsed ? 'files.mini.expand' : 'files.mini.collapse')" :title="t(collapsed ? 'files.mini.expand' : 'files.mini.collapse')" :disabled="busy" data-testid="file-transfer-mini-toggle" @click="toggleCollapsed">
        <ChevronUp v-if="collapsed" :size="16" :stroke-width="1.75" aria-hidden="true" />
        <ChevronDown v-else :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button type="button" class="ui-button-ghost app-no-drag h-7 w-7 shrink-0 p-0" :aria-label="t('files.mini.close')" :title="t('files.mini.close')" data-testid="file-transfer-mini-close" @click="close">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </header>

    <div v-if="collapsed" class="flex shrink-0 items-center px-3 pb-2">
      <progress
        v-if="summaryPercent !== undefined"
        class="transfer-progress h-1 flex-1"
        max="100"
        :value="summaryPercent"
        :aria-label="t('files.mini.title')"
      />
      <div v-else-if="activeCount" class="transfer-progress-track h-1 flex-1" aria-hidden="true"><div class="transfer-progress-waiting" /></div>
    </div>

    <div v-else class="flex min-h-0 flex-1 flex-col">
      <p v-if="!visibleTasks.length" class="m-0 flex flex-1 flex-col items-center justify-center gap-1 px-4 py-4 text-center">
        <FolderSync :size="22" :stroke-width="1.5" class="text-ui-text-faint" aria-hidden="true" />
        <span class="text-[13px] font-medium">{{ t("files.mini.empty") }}</span>
        <span class="text-xs text-ui-text-muted">{{ t("files.mini.emptyHint") }}</span>
      </p>
      <div v-else class="transfer-mini-scroll min-h-0 flex-1 overflow-y-auto">
        <ul class="m-0 list-none p-0">
          <li v-for="task in visibleTasks" :key="task.id" class="border-b border-ui-border px-3 py-2 last:border-b-0" :data-transfer-id="task.id">
            <div class="flex items-center gap-2">
              <component :is="task.kind === 'directory' ? Folder : File" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate text-[12.5px]" :title="task.name">{{ task.name }}</span>
              <component :is="direction(task)" :size="12" class="shrink-0 text-ui-text-faint" :aria-label="directionLabel(task)" />
              <span v-if="task.state === 'transferring'" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted">{{ percent(task) }}%</span>
              <span v-else class="shrink-0 text-[11px]" :class="task.state === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted'">{{ t(`files.state.${task.state}`) }}</span>
              <button v-if="['failed', 'cancelled'].includes(task.state)" type="button" class="ui-button-ghost h-7 w-7 shrink-0 p-0" :aria-label="t('files.retry')" :title="t('files.retry')" :disabled="busy" data-testid="file-transfer-mini-retry" @click="retry(task)">
                <RotateCcw :size="14" :stroke-width="1.75" aria-hidden="true" />
              </button>
              <button v-else-if="task.state !== 'completed' && task.state !== 'conflict'" type="button" class="ui-button-ghost h-7 w-7 shrink-0 p-0" :aria-label="t('files.cancel')" :title="t('files.cancel')" :disabled="busy" data-testid="file-transfer-mini-cancel" @click="cancel(task)">
                <X :size="14" :stroke-width="1.75" aria-hidden="true" />
              </button>
            </div>
            <div class="mt-1.5 flex items-center gap-2 pl-[1.375rem]">
              <progress
                v-if="barValue(task) !== undefined"
                class="transfer-progress h-1 flex-1"
                :class="['failed', 'cancelled'].includes(task.state) && 'transfer-progress-danger'"
                max="100"
                :value="barValue(task)"
                :aria-label="task.name"
              />
              <div v-else class="transfer-progress-track h-1 flex-1" aria-hidden="true"><div class="transfer-progress-waiting" /></div>
              <span class="shrink-0 text-[10.5px] tabular-nums text-ui-text-muted">{{ byteSummary(task) }}</span>
              <span class="w-14 shrink-0 text-right text-[10.5px] tabular-nums text-ui-text-muted">{{ task.state === "transferring" ? `${fileSize(task.bytesPerSecond)}/s` : "" }}</span>
            </div>
            <div v-if="task.state === 'conflict'" class="mt-1.5 flex flex-wrap items-center gap-1 pl-[1.375rem]">
              <button type="button" class="ui-button min-h-7 px-2 py-0.5" :disabled="busy" @click="retry(task, 'rename')">{{ t("files.keepBoth") }}</button>
              <button type="button" class="ui-button min-h-7 px-2 py-0.5" :disabled="busy" @click="retry(task, 'skip')">{{ t("files.skip") }}</button>
              <button type="button" class="ui-button-danger min-h-7 px-2 py-0.5" :disabled="busy" @click="retry(task, 'replace')">{{ t("files.replace") }}</button>
            </div>
            <p v-if="task.error && ['failed', 'conflict'].includes(task.state)" class="mt-1 mb-0 truncate pl-[1.375rem] text-[11px] text-ui-danger" :title="task.error">{{ task.error }}</p>
          </li>
        </ul>
      </div>
      <p v-if="error" class="m-0 border-t border-ui-border px-3 py-2 text-xs text-ui-danger" role="alert">{{ error instanceof Error ? error.message : String(error) }}</p>
    </div>
  </section>
</template>

<style scoped>
.transfer-mini-scroll {
  scrollbar-width: thin;
  scrollbar-color: var(--ui-color-border-strong) transparent;
}

.transfer-progress {
  appearance: none;
  border: 0 solid;
  overflow: clip;
  border-radius: 999px;
  inline-size: 100%;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
}

.transfer-progress::-webkit-progress-bar {
  background: transparent;
}

.transfer-progress::-webkit-progress-value {
  background: var(--ui-color-accent);
  border-radius: 999px;
  transition: inline-size 0.3s ease;
}

.transfer-progress::-moz-progress-bar {
  background: var(--ui-color-accent);
  border-radius: 999px;
}

.transfer-progress-danger::-webkit-progress-value,
.transfer-progress-danger::-moz-progress-bar {
  background: var(--ui-color-danger);
}

.transfer-progress-track {
  overflow: hidden;
  border-radius: 999px;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
  container-type: inline-size;
}

.transfer-progress-waiting {
  inline-size: 35%;
  block-size: 100%;
  border-radius: inherit;
  background: var(--ui-color-accent);
  animation: transfer-progress-indeterminate 1.4s infinite linear;
}

@keyframes transfer-progress-indeterminate {
  from {
    translate: -100%;
  }
  to {
    translate: 100cqi;
  }
}

@media (prefers-reduced-motion: reduce) {
  .transfer-progress::-webkit-progress-value {
    transition: none;
  }

  .transfer-progress-waiting {
    animation-duration: 10s;
  }
}
</style>
