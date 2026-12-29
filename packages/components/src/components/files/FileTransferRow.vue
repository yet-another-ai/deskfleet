<script setup lang="ts">
import { ArrowLeft, ArrowRight, File, Folder, RotateCcw, X } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import FileTransferProgress from "./FileTransferProgress.vue"
import type { FileConflict, FileTransfer } from "@deskfleet/client/files"
import ErrorNotice from "../common/ErrorNotice.vue"
import { fileTransferBarValue, fileTransferByteSummary, fileTransferPercent, fileTransferSpeed } from "../../services/file-transfer.ts"

const props = withDefaults(defineProps<{
  task: FileTransfer
  busy?: boolean
  showDirection?: boolean
  cancelTestId?: string
  retryTestId?: string
}>(), { showDirection: true })
const emit = defineEmits<{
  cancel: [task: FileTransfer]
  retry: [task: FileTransfer, conflict?: FileConflict]
}>()
const { t } = useI18n()
const percent = computed(() => fileTransferPercent(props.task))
const barValue = computed(() => fileTransferBarValue(props.task))
const byteSummary = computed(() => fileTransferByteSummary(props.task))
const speed = computed(() => fileTransferSpeed(props.task))
const direction = computed(() => props.task.source.target.kind === "local" ? ArrowRight : ArrowLeft)
const directionLabel = computed(() => t(props.task.source.target.kind === "local" ? "files.send" : "files.receive"))
const retryable = computed(() => ["failed", "cancelled"].includes(props.task.state))
const cancellable = computed(() => !["completed", "conflict"].includes(props.task.state) && !retryable.value)
</script>

<template>
  <li class="border-b border-ui-border px-3 py-2 last:border-b-0" :data-transfer-id="task.id">
    <div class="flex items-center gap-2">
      <component :is="task.kind === 'directory' ? Folder : File" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate text-[12.5px]" :title="task.name">{{ task.name }}</span>
      <component v-if="showDirection" :is="direction" :size="12" class="shrink-0 text-ui-text-faint" :aria-label="directionLabel" />
      <span v-if="task.state === 'transferring'" class="shrink-0 text-[11px] tabular-nums text-ui-text-muted">{{ percent }}%</span>
      <span v-else class="shrink-0 text-[11px]" :class="task.state === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted'">{{ t(`files.state.${task.state}`) }}</span>
      <button v-if="retryable" type="button" class="ui-button-ghost h-7 w-7 shrink-0 p-0" :aria-label="t('files.retry')" :title="t('files.retry')" :disabled="busy" :data-testid="retryTestId" @click="emit('retry', task)">
        <RotateCcw :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-else-if="cancellable" type="button" class="ui-button-ghost h-7 w-7 shrink-0 p-0" :aria-label="t('files.cancel')" :title="t('files.cancel')" :disabled="busy" :data-testid="cancelTestId" @click="emit('cancel', task)">
        <X :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
    <div class="mt-1.5 flex items-center gap-2 pl-[1.375rem]">
      <FileTransferProgress :value="barValue" :label="task.name" :danger="retryable" />
      <span class="shrink-0 text-[10.5px] tabular-nums text-ui-text-muted">{{ byteSummary }}</span>
      <span class="w-14 shrink-0 text-right text-[10.5px] tabular-nums text-ui-text-muted">{{ speed }}</span>
    </div>
    <div v-if="task.state === 'conflict'" class="mt-1.5 flex flex-wrap items-center gap-1 pl-[1.375rem]">
      <button type="button" class="ui-button min-h-7 px-2 py-0.5" :disabled="busy" @click="emit('retry', task, 'rename')">{{ t("files.keepBoth") }}</button>
      <button type="button" class="ui-button min-h-7 px-2 py-0.5" :disabled="busy" @click="emit('retry', task, 'skip')">{{ t("files.skip") }}</button>
      <button type="button" class="ui-button-danger min-h-7 px-2 py-0.5" :disabled="busy" @click="emit('retry', task, 'replace')">{{ t("files.replace") }}</button>
    </div>
    <p v-if="task.state === 'conflict' && task.error" class="mt-1 mb-0 pl-[1.375rem] text-[11px] text-ui-warning" role="alert">{{ task.error }}</p>
    <ErrorNotice v-else-if="retryable && task.error" :error="task.error" class="mt-2" />
  </li>
</template>
