<script setup lang="ts">
import { ArrowUp, CircleCheck, Copy, CornerUpLeft, GitFork } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import { ref } from "vue"
import { useI18n } from "vue-i18n"
import UiButton from "../common/UiButton.vue"

const props = defineProps<{ text: string; canFork?: boolean; forkDisabled?: boolean; alwaysVisible?: boolean; canQuote?: boolean; canLocatePrevious?: boolean }>()
const emit = defineEmits<{ fork: []; quote: []; locatePrevious: [] }>()
const { t } = useI18n()
const copied = ref(false)
const copyFailed = ref(false)
const { start: scheduleCopiedReset, stop: cancelCopiedReset } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
async function copy(): Promise<void> {
  cancelCopiedReset()
  copied.value = false
  copyFailed.value = false
  try { await navigator.clipboard.writeText(props.text) }
  catch { copyFailed.value = true; return }
  copied.value = true
  scheduleCopiedReset()
}
</script>

<template>
  <div v-if="text || canFork || canQuote || canLocatePrevious" data-message-actions class="-my-1 flex ui-motion" :class="!alwaysVisible && 'can-hover:opacity-0 group-hover:opacity-100 focus-within:opacity-100'">
    <!-- Every loaded message has a copy action. Avoid keeping an entire
         tooltip provider and portal alive for each one. -->
    <button v-if="text" type="button" class="ui-button-ghost h-7 w-7 shrink-0 p-0"
      :aria-label="t(copied ? 'agent.copied' : 'agent.copy')" :title="t(copied ? 'agent.copied' : 'agent.copy')" @click="copy">
      <component :is="copied ? CircleCheck : Copy" :size="16" :stroke-width="1.75" aria-hidden="true" />
    </button>
    <UiButton v-if="canFork" variant="ghost" size="icon" :label="t('agent.fork')" :disabled="forkDisabled" @click="emit('fork')"><GitFork :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    <UiButton v-if="canQuote" variant="ghost" size="icon" :label="t('superAgent.quote')" @click="emit('quote')"><CornerUpLeft :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    <UiButton v-if="canLocatePrevious" variant="ghost" size="icon" data-locate-previous-user :label="t('superAgent.locatePreviousUserMessage')" @click="emit('locatePrevious')"><ArrowUp :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
  </div>
  <p v-if="copyFailed" role="alert" class="m-0 text-xs text-ui-danger">{{ t('agent.copyFailed') }}</p>
</template>
