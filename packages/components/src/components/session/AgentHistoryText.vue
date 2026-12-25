<script setup lang="ts">
import { ref, useId } from "vue"
import { useI18n } from "vue-i18n"
import type { HistoryBody } from "../../services/history-content.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"

const props = defineProps<{ text: string; source: HistoryBody }>()
const store = useAgentSessionsStore()
const { t } = useI18n()
const id = useId()
const index = ref(0)
const text = ref(props.text)
const loading = ref(false)
const error = ref("")

async function show(page: number) {
  if (loading.value || page < 0 || page >= props.source.count) return
  loading.value = true
  error.value = ""
  try {
    text.value = page === 0 ? props.text : await store.readHistoryPart(props.source.sessionId, props.source.seq, page)
    index.value = page
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally { loading.value = false }
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2 px-1 text-xs text-ui-accent" data-message-actions>
    <button type="button" class="min-h-7 cursor-pointer px-1 hover:underline disabled:opacity-50" :aria-controls="id" :disabled="loading || !index" @click="show(index - 1)">{{ t("billing.previousPage") }}</button>
    <span aria-live="polite">{{ index + 1 }} / {{ source.count }}</span>
    <button type="button" class="min-h-7 cursor-pointer px-1 hover:underline disabled:opacity-50" :aria-controls="id" :disabled="loading || index + 1 === source.count" @click="show(index + 1)">{{ t("billing.nextPage") }}</button>
    <span v-if="error" role="alert" class="text-ui-danger">{{ error }}</span>
  </div>
  <div :id="id" class="whitespace-pre-wrap" :aria-busy="loading" data-reading-surface>{{ text }}</div>
</template>
