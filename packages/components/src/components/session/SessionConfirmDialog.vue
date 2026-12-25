<script setup lang="ts">
import { computed, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { isActiveSessionLimitError } from "../../composables/useActiveSessionLimit.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import SessionLimitDialog from "./SessionLimitDialog.vue"

const props = defineProps<{
  action?: "stop" | "archive" | "restore" | null
  context?: "directory" | "worktree"
  execute?: () => Promise<void>
  limitBlocked?: boolean
}>()
const emit = defineEmits<{ close: []; confirm: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const pending = ref(false)
const error = shallowRef<unknown>()
let confirmed = false
watch(() => props.action, () => {
  confirmed = false
  pending.value = false
  error.value = undefined
})
async function confirm(): Promise<void> {
  if (pending.value) return
  if (!props.execute) {
    confirmed = true
    dialog.value?.close()
    return
  }
  pending.value = true
  error.value = undefined
  try {
    await props.execute()
    dialog.value?.close()
  } catch (reason) {
    error.value = reason
  } finally {
    pending.value = false
  }
}
function closed(): void {
  if (confirmed) emit("confirm")
  else emit("close")
}
const { t } = useI18n()
const limitReached = computed(() => !!props.limitBlocked || isActiveSessionLimitError(error.value))
const confirmationQuestion = computed(() => {
  if (props.action === "stop") return "agent.stopQuestion"
  if (props.action === "restore") return props.context === "worktree" ? "agent.restoreWorktreeQuestion" : "agent.restoreQuestion"
  return props.context === "worktree" ? "agent.archiveWorktreeQuestion" : "agent.archiveQuestion"
})
</script>

<template>
  <SessionLimitDialog v-if="action && limitReached" @close="closed" />
  <UiDialog v-else ref="dialog" v-slot="{ close }" :open="!!action" :title="t('agent.sessionActions')" :prevent-close="pending" class="w-[24rem]" @close="closed">
    <p class="m-0 text-sm leading-relaxed">{{ t(confirmationQuestion) }}</p>
    <ErrorNotice v-if="error" :error="error" class="mt-3" />
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="pending" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton :variant="action === 'archive' && context === 'worktree' ? 'danger' : 'primary'" type="button" :disabled="pending" @click="confirm">{{ t(action === 'stop' ? 'agent.stop' : action === 'restore' ? 'agent.restore' : 'agent.archive') }}</UiButton>
    </div>
  </UiDialog>
</template>
