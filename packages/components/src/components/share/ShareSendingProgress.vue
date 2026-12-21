<script setup lang="ts">
import { AlertCircle, CheckCircle2, UploadCloud } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { FileConflict, FileTransfer } from "@deskfleet/client/files"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import FileTransferRow from "../files/FileTransferRow.vue"

const props = defineProps<{
  transfers: FileTransfer[]
  allCompleted: boolean
  allTerminal: boolean
  transferActive: boolean
  progress?: number
  error?: unknown
  busy?: boolean
  closable: boolean
}>()
const emit = defineEmits<{
  cancel: [task: FileTransfer]
  retry: [task: FileTransfer, conflict?: FileConflict]
  close: []
}>()
const { t } = useI18n()

const hasIssue = computed(() =>
  props.transfers.some(task => task.state === "conflict" || task.state === "failed" || task.state === "cancelled"),
)
const failedSummary = computed(() => props.allTerminal && !props.allCompleted)
</script>

<template>
  <div class="mt-4 flex flex-col gap-4" data-share-progress>
    <div v-if="!hasIssue" class="flex flex-col items-center gap-3 pt-2 sm:hidden">
      <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-ui-accent/40 bg-ui-accent/8" aria-hidden="true">
        <CheckCircle2 v-if="allCompleted" :size="28" :stroke-width="1.75" class="text-ui-accent" />
        <AlertCircle v-else-if="failedSummary" :size="28" :stroke-width="1.75" class="text-ui-danger" />
        <UploadCloud v-else :size="28" :stroke-width="1.75" class="text-ui-accent" />
      </div>
      <p class="m-0 text-base font-medium" :class="failedSummary ? 'text-ui-danger' : 'text-ui-accent'">
        {{ allCompleted ? t("share.sentShort") : failedSummary ? t("share.failedShort") : t("share.uploading") }}
      </p>
      <progress
        v-if="allCompleted || progress !== undefined"
        class="share-progress"
        max="100"
        :value="allCompleted ? 100 : progress"
        :aria-label="t('share.uploading')"
      />
    </div>

    <UiScrollArea v-if="transfers.length" fade-size="sm" class="max-h-72 rounded-xl border border-ui-border bg-ui-canvas">
      <ul class="m-0 list-none p-0" :aria-label="t('files.queue')">
        <FileTransferRow
          v-for="task in transfers"
          :key="task.id"
          :task="task"
          :busy="busy"
          :show-direction="false"
          @cancel="emit('cancel', $event)"
          @retry="(task, conflict) => emit('retry', task, conflict)"
        />
      </ul>
    </UiScrollArea>

    <p v-if="allCompleted" role="status" class="m-0 text-sm text-ui-text-muted">{{ t("share.sent") }}</p>
    <p v-else-if="transferActive" class="m-0 hidden text-xs text-ui-text-muted sm:block">{{ t("share.backgroundHint") }}</p>
    <ErrorNotice v-if="error" :error="error" />

    <div v-if="closable" class="ui-dialog-actions">
      <UiButton variant="primary" type="button" class="w-full sm:w-auto" :disabled="busy" data-share-close @click="emit('close')">
        {{ t("common.close") }}
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
.share-progress {
  appearance: none;
  border: 0 solid;
  overflow: clip;
  width: 100%;
  height: 0.25rem;
  border-radius: 999px;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
}

.share-progress::-webkit-progress-bar {
  background: transparent;
}

.share-progress::-webkit-progress-value {
  border-radius: 999px;
  background: var(--ui-color-accent);
  transition: inline-size 0.3s ease;
}

.share-progress::-moz-progress-bar {
  border-radius: 999px;
  background: var(--ui-color-accent);
}

@media (prefers-reduced-motion: reduce) {
  .share-progress::-webkit-progress-value {
    transition: none;
  }
}
</style>
