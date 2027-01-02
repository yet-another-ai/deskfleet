<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import type { FilesApi, FileTransfer } from "@deskfleet/client/files"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import FileTransferRow from "../files/FileTransferRow.vue"
import { useTransferActions } from "../files/useTransferActions.ts"

const props = defineProps<{ api: FilesApi; ids: string[] }>()
const { t } = useI18n()
const { pending, error, cancel, retry } = useTransferActions(props.api)
const transfers = shallowRef<FileTransfer[]>([])
const downloads = computed(() => transfers.value.filter(task => props.ids.includes(task.id)))

// A download may have reached conflict before saveResource returned its ID.
// A later queue event takes precedence over the initial snapshot.
let awaitingSnapshot = true
const unsubscribe = props.api.onChanged(next => {
  awaitingSnapshot = false
  transfers.value = next
})
void props.api.transfers().then(next => {
  if (awaitingSnapshot) transfers.value = next
}, reason => {
  if (awaitingSnapshot) error.value = reason
})
onBeforeUnmount(() => { awaitingSnapshot = false; unsubscribe() })
</script>

<template>
  <UiScrollArea v-if="downloads.length" fade-size="sm" class="max-h-56 shrink-0 border-t border-ui-border">
    <ul class="m-0 list-none p-0" :aria-label="t('files.queue')">
      <FileTransferRow v-for="task in downloads" :key="task.id" :task="task" :show-direction="false" :busy="pending.has(task.id)" @cancel="cancel" @retry="retry" />
    </ul>
  </UiScrollArea>
  <ErrorNotice v-if="error" :error="error" />
</template>
