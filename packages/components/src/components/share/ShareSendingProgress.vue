<script setup lang="ts">
import { CheckCircle2, UploadCloud } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import type { FileConflict, FileTransfer } from "@deskfleet/client/files"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import FileTransferRow from "../files/FileTransferRow.vue"

defineProps<{
  transfers: FileTransfer[]
  allCompleted: boolean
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
</script>

<template>
  <div class="mt-4 flex flex-col gap-4" data-share-progress>
    <div class="hidden flex-col gap-4 sm:flex">
      <UiScrollArea fade-size="sm" class="max-h-72 rounded-xl border border-ui-border bg-ui-canvas">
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
      <p v-else-if="transferActive" class="m-0 text-xs text-ui-text-muted">{{ t("share.backgroundHint") }}</p>
      <ErrorNotice v-if="error" :error="error" />
      <div class="ui-dialog-actions">
        <UiButton v-if="closable" variant="primary" type="button" :disabled="busy" data-share-close @click="emit('close')">{{ t("common.close") }}</UiButton>
      </div>
    </div>

    <div class="flex flex-col items-center gap-5 py-8 sm:hidden">
      <div class="share-upload-frame relative flex h-36 w-56 items-center justify-center rounded-2xl border-2 border-ui-accent/60 bg-ui-accent/5" aria-hidden="true">
        <span class="share-upload-pulse absolute h-20 w-20 rounded-full bg-ui-accent/12" />
        <CheckCircle2 v-if="allCompleted" :size="42" :stroke-width="1.6" class="relative text-ui-accent" />
        <UploadCloud v-else :size="42" :stroke-width="1.6" class="share-upload-icon relative text-ui-accent" />
      </div>
      <p class="m-0 text-lg font-medium text-ui-accent">{{ allCompleted ? t("share.sentShort") : t("share.uploading") }}</p>
      <progress
        v-if="allCompleted || progress !== undefined"
        class="share-progress"
        max="100"
        :value="allCompleted ? 100 : progress"
        :aria-label="t('share.uploading')"
      />
      <div v-else class="share-progress-track" aria-hidden="true"><div class="share-progress-waiting" /></div>
      <ErrorNotice v-if="error" :error="error" class="w-full" />
      <UiButton v-if="closable" variant="primary" type="button" class="w-full" :disabled="busy" data-share-close-mobile @click="emit('close')">{{ t("common.close") }}</UiButton>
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

.share-progress-track {
  overflow: hidden;
  width: 100%;
  height: 0.25rem;
  border-radius: 999px;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
}

.share-progress-waiting {
  width: 35%;
  height: 100%;
  border-radius: inherit;
  background: var(--ui-color-accent);
  animation: share-progress-indeterminate 1.4s infinite linear;
}

.share-upload-icon {
  animation: share-upload-float 1.8s ease-in-out infinite;
}

.share-upload-pulse {
  animation: share-upload-pulse 1.8s ease-in-out infinite;
}

@keyframes share-progress-indeterminate {
  from {
    translate: -100%;
  }
  to {
    translate: 285%;
  }
}

@keyframes share-upload-float {
  0%, 100% {
    translate: 0 2px;
  }
  50% {
    translate: 0 -3px;
  }
}

@keyframes share-upload-pulse {
  0%, 100% {
    scale: 0.9;
    opacity: 0.45;
  }
  50% {
    scale: 1.12;
    opacity: 0.8;
  }
}

@media (prefers-reduced-motion: reduce) {
  .share-progress::-webkit-progress-value {
    transition: none;
  }

  .share-progress-waiting {
    animation-duration: 10s;
  }

  .share-upload-icon,
  .share-upload-pulse {
    animation: none;
  }
}
</style>
