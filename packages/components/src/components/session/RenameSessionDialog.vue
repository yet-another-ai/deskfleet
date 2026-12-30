<script setup lang="ts">
import { DialogTitle } from "reka-ui"
import { computed, ref, useId, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import { isImeKeyEvent } from "../../services/ime.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"

const props = defineProps<{ sessionId: string; title: string; disabled?: boolean; confirm(title: string): Promise<void> }>()
const emit = defineEmits<{ close: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const { t } = useI18n()
const id = useId()
const edits = useCatalogEditsStore()
const attempt = computed(() => edits.renames.get(props.sessionId))
const title = ref(attempt.value?.draft ?? props.title)
const input = useTemplateRef<HTMLInputElement>("input")
const pending = computed(() => !!attempt.value?.pending)
const error = computed(() => attempt.value?.error)
const valid = computed(() => {
  const trimmed = title.value.trim()
  return !!trimmed && trimmed.length <= 200
})

function focus(event: Event): void {
  event.preventDefault()
  input.value?.focus()
  input.value?.select()
}
function submit(): void {
  if (pending.value || props.disabled || !valid.value) return
  const draft = title.value
  // The affected row and the reopened editor share the same failure and draft.
  void edits.submit(edits.renames, props.sessionId, draft, () => props.confirm(draft.trim())).catch(() => {})
  dialog.value?.close()
}
function onFormKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event) && (event.key === "Enter" || event.key === "Escape")) event.preventDefault()
}
</script>

<template>
  <UiDialog ref="dialog" v-slot="{ close }" class="w-[28rem]" @close="emit('close')" @open-auto-focus="focus">
    <DialogTitle class="ui-dialog-title">{{ t('agent.rename') }}</DialogTitle>
    <form class="mt-5" @submit.prevent="submit" @keydown="onFormKeydown">
      <label :for="id" class="mb-2 block text-sm font-medium">{{ t('agent.sessionName') }}</label>
      <input :id="id" ref="input" v-model="title" class="ui-input w-full" type="text" maxlength="200" required :aria-invalid="!!error" :aria-describedby="error ? `${id}-error` : undefined" />
      <p v-if="error" :id="`${id}-error`" role="alert" class="mb-0 mt-3 text-sm text-ui-danger">{{ error }}</p>
      <div class="ui-dialog-actions">
        <UiButton type="button" @click="close">{{ t('catalog.cancel') }}</UiButton>
        <UiButton variant="primary" type="submit" :disabled="pending || disabled || !valid">{{ t(pending ? 'agent.renaming' : 'catalog.save') }}</UiButton>
      </div>
    </form>
  </UiDialog>
</template>
