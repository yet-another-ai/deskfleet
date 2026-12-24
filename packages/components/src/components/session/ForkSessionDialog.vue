<script setup lang="ts">
import { FolderOpen, GitBranch, LoaderCircle } from "@lucide/vue"
import { DialogDescription, DialogTitle, RadioGroupIndicator, RadioGroupItem, RadioGroupRoot } from "reka-ui"
import { computed, ref, shallowRef, useId, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import { isActiveSessionLimitError } from "../../composables/useActiveSessionLimit.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import SessionLimitDialog from "./SessionLimitDialog.vue"

const props = withDefaults(defineProps<{
  context: AgentSessionContext
  disabled: boolean
  retrying: boolean
  /** Machine-scoped Sessions can only fork into directory context. */
  allowWorktree?: boolean
  confirm(context: AgentSessionContext): Promise<void>
}>(), { allowWorktree: true })
const emit = defineEmits<{ close: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const { t } = useI18n()
const id = useId()
const context = ref(props.allowWorktree ? props.context : "directory" as const)
const pending = ref(false)
const error = shallowRef<unknown>()
const limitReached = computed(() => isActiveSessionLimitError(error.value))
const errorMessage = computed(() => error.value instanceof Error ? error.value.message : error.value !== undefined ? String(error.value) : undefined)
const contexts = computed(() => {
  const options = [{ id: "worktree" as const, icon: GitBranch }, { id: "directory" as const, icon: FolderOpen }]
  return props.allowWorktree ? options : options.filter(option => option.id === "directory")
})

function cancel(): void { if (!pending.value) dialog.value?.close() }
async function submit(): Promise<void> {
  if (pending.value || props.disabled) return
  pending.value = true
  error.value = undefined
  try {
    await props.confirm(context.value)
    dialog.value?.close()
  } catch (reason) { error.value = reason }
  finally { pending.value = false }
}
</script>

<template>
  <SessionLimitDialog v-if="limitReached" @close="emit('close')" />
  <UiDialog v-else ref="dialog" class="w-[28rem]" described :prevent-close="pending" @close="emit('close')">
    <DialogTitle class="ui-dialog-title">{{ t('agent.fork') }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ t('agent.forkDescription') }}</DialogDescription>
    <fieldset class="m-0 mt-5 border-0 p-0">
      <legend class="mb-2 text-xs font-medium text-ui-text-muted">{{ t('composer.context') }}</legend>
      <RadioGroupRoot v-model="context" :name="`${id}-context`" :aria-label="t('composer.context')" :disabled="pending || retrying" class="flex flex-col gap-2">
        <RadioGroupItem v-for="option in contexts" :key="option.id" :value="option.id" class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left ui-motion disabled:cursor-default disabled:op-50" :class="context === option.id ? 'border-ui-accent/60 bg-ui-accent/6 hover:bg-ui-accent/12' : 'border-ui-border hover:border-ui-border-strong hover:bg-ui-hover'">
          <span class="ui-radio mt-1"><RadioGroupIndicator class="ui-radio-dot" /></span>
          <component :is="option.icon" :size="16" class="mt-0.5 shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="min-w-0"><span class="block text-sm">{{ t(`composer.contextOption.${option.id}`) }}</span><span class="mt-1 block text-xs text-ui-text-muted">{{ t(`composer.contextHint.${option.id}`) }}</span></span>
        </RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <p v-if="pending" role="status" class="mb-0 mt-4 flex items-center gap-2 text-sm text-ui-text-muted"><LoaderCircle :size="14" class="animate-spin" aria-hidden="true" />{{ t('agent.forking') }}</p>
    <p v-else-if="errorMessage" role="alert" class="mb-0 mt-4 text-sm text-ui-danger">{{ errorMessage }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="pending" @click="cancel">{{ t('catalog.cancel') }}</UiButton>
      <UiButton variant="primary" type="button" :disabled="pending || disabled" @click="submit">{{ t(retrying ? 'agent.checkResult' : 'agent.fork') }}</UiButton>
    </div>
  </UiDialog>
</template>
