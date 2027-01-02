<script setup lang="ts">
import { useTimeoutFn } from "@vueuse/core"
import { computed, inject, ref, useId } from "vue"
import { useI18n } from "vue-i18n"
import { textPageSize, textPrefix, useConversationText } from "../../composables/useConversationText.ts"
import { conversationReadingKey } from "../../stores/conversation-reading.ts"

defineOptions({ inheritAttrs: false })
const props = defineProps<{ text: string; section: string; format?: "plain" | "code" }>()
const { t } = useI18n()
const id = useId()
const { entry, expanded, conversation } = useConversationText()
const reading = inject(conversationReadingKey, undefined)
const key = computed(() => JSON.stringify([entry?.value, props.section]))
const local = ref(textPageSize)
const limit = computed(() => reading?.().textLimits?.get(key.value) ?? local.value)
const paged = computed(() => conversation && !expanded.value && props.text.length > textPageSize)
const visible = computed(() => paged.value ? textPrefix(props.text, limit.value) : props.text)
// Search can expose more text than the reader requested. Keep
// that automatic expansion out of the syntax highlighter.
const manuallyExpanded = computed(() => limit.value > textPageSize && visible.value.length <= limit.value)
const complete = computed(() => visible.value.length === props.text.length)

function reveal() {
  const next = complete.value ? textPageSize : limit.value + textPageSize
  const state = reading?.()
  if (!state || !entry?.value) local.value = next
  else if (next === textPageSize) state.textLimits?.delete(key.value)
  else (state.textLimits ??= new Map()).set(key.value, next)
}

const copied = ref(false)
const failed = ref(false)
const { start: resetCopied, stop: stopReset } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
async function copyFullText() {
  stopReset()
  copied.value = false
  failed.value = false
  try { await navigator.clipboard.writeText(props.text) }
  catch { failed.value = true; return }
  copied.value = true
  resetCopied()
}
</script>

<template>
  <div v-if="format === 'plain'" v-bind="$attrs" :id="id">{{ visible }}</div>
  <pre v-else-if="format === 'code'" v-bind="$attrs" :id="id"><slot v-if="manuallyExpanded && $slots.code" name="code" :visible="visible" /><code v-else>{{ visible }}</code></pre>
  <pre v-else v-bind="$attrs" :id="id">{{ visible }}</pre>
  <div v-if="paged" class="flex flex-wrap gap-2 px-1 text-xs text-ui-accent print:hidden" data-message-actions>
    <button type="button" class="min-h-7 cursor-pointer px-1 hover:underline" :aria-controls="id" @click="reveal">{{ t(complete ? "agent.collapseText" : "agent.showMoreText") }}</button>
    <button v-if="format !== 'code'" type="button" class="min-h-7 cursor-pointer px-1 hover:underline" aria-live="polite" @click="copyFullText">{{ t(copied ? "common.copied" : "agent.copyFullText") }}</button>
    <span v-if="failed" role="alert" class="text-ui-danger">{{ t("agent.copyFailed") }}</span>
  </div>
</template>
