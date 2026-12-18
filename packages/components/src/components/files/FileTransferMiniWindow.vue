<script setup lang="ts">
import { ChevronDown, ChevronUp, FolderSync, X } from "@lucide/vue"
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FileConflict, FileTransfer, TransferMiniApi } from "@deskfleet/client/files"
import FileTransferRow from "./FileTransferRow.vue"
import { ACTIVE_FILE_TRANSFER_STATES, aggregateFileTransferPercent } from "../../services/file-transfer.ts"

const props = defineProps<{ api: TransferMiniApi }>()
const { t } = useI18n()
const transfers = ref<FileTransfer[]>([])
const collapsed = ref(false)
const error = shallowRef<unknown>()
const busy = ref(false)
let disposed = false
let eventRevision = 0

const activeTasks = computed(() => transfers.value.filter(task => ACTIVE_FILE_TRANSFER_STATES.has(task.state)))
const finishedTasks = computed(() => transfers.value.filter(task => !ACTIVE_FILE_TRANSFER_STATES.has(task.state)))
const visibleTasks = computed(() => [...activeTasks.value, ...finishedTasks.value].slice(0, 8))
const activeCount = computed(() => activeTasks.value.length)
const aggregate = computed<number | undefined>(() => aggregateFileTransferPercent(activeTasks.value))
/** Finished work keeps a full bar only when every item completed; failed or cancelled queues stay neutral. */
const summaryPercent = computed(() => activeCount.value
  ? aggregate.value
  : finishedTasks.value.length && finishedTasks.value.every(task => task.state === "completed") ? 100 : undefined)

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
          <FileTransferRow
            v-for="task in visibleTasks"
            :key="task.id"
            :task="task"
            :busy="busy"
            cancel-test-id="file-transfer-mini-cancel"
            retry-test-id="file-transfer-mini-retry"
            @cancel="cancel"
            @retry="retry"
          />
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
