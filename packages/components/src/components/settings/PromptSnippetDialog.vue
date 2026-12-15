<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import { DialogTitle } from "reka-ui"
import { computed, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  promptSnippetCommand,
  promptSnippetIssue,
  type PromptSnippet,
  type PromptSnippetInput,
  type PromptSnippetIssue,
} from "../../stores/prompt-snippets.ts"

const props = defineProps<{
  initial?: PromptSnippet
  snippets: readonly PromptSnippet[]
  save(input: PromptSnippetInput): void
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const command = ref(props.initial?.command ?? "")
const description = ref(props.initial?.description ?? "")
const content = ref(props.initial?.content ?? "")
const contentDirty = ref(!!props.initial?.content)
watch(content, value => { if (value.length) contentDirty.value = true })
const issue = computed(() => promptSnippetIssue({ command: command.value, content: content.value }, props.snippets, props.initial?.id))
const errors: Record<PromptSnippetIssue, string> = {
  command: "promptSnippets.errors.command",
  commandInvalid: "promptSnippets.errors.commandInvalid",
  commandReserved: "promptSnippets.errors.commandReserved",
  commandDuplicate: "promptSnippets.errors.commandDuplicate",
  content: "promptSnippets.errors.content",
}
const commandError = computed(() => issue.value && issue.value !== "content" && command.value.trim() ? errors[issue.value] : undefined)
const contentError = computed(() => issue.value === "content" && contentDirty.value ? errors.content : undefined)

function close(): void { dialog.value?.close() }
function submit(): void {
  if (issue.value) return
  props.save({ command: promptSnippetCommand(command.value), description: description.value, content: content.value })
  close()
}
</script>

<template>
  <UiDialog ref="dialog" class="w-[36rem]" @close="emit('close')">
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <DialogTitle class="ui-dialog-title">{{ t(initial ? "promptSnippets.edit" : "promptSnippets.add") }}</DialogTitle>
      <label class="flex flex-col gap-1.5 text-sm">{{ t("promptSnippets.command") }}
        <input v-model="command" name="prompt-command" class="ui-input font-mono" maxlength="48" required autofocus autocomplete="off" autocapitalize="none" :spellcheck="false" :placeholder="t('promptSnippets.commandPlaceholder')" />
        <span class="text-xs text-ui-text-muted">{{ t("promptSnippets.commandHint", { command: promptSnippetCommand(command) || "review" }) }}</span>
      </label>
      <p v-if="commandError" role="alert" class="m-0 text-sm text-ui-danger">{{ t(commandError) }}</p>
      <label class="flex flex-col gap-1.5 text-sm">{{ t("promptSnippets.descriptionLabel") }}
        <input v-model="description" name="prompt-description" class="ui-input" maxlength="160" autocomplete="off" :placeholder="t('promptSnippets.descriptionPlaceholder')" />
      </label>
      <label class="flex flex-col gap-1.5 text-sm">{{ t("promptSnippets.content") }}
        <textarea v-model="content" name="prompt-content" class="ui-input min-h-36 resize-y font-mono text-xs" required :spellcheck="false" :placeholder="t('promptSnippets.contentPlaceholder')" />
      </label>
      <p v-if="contentError" role="alert" class="m-0 text-sm text-ui-danger">{{ t(contentError) }}</p>
      <div class="ui-dialog-actions mt-1">
        <UiButton type="button" @click="close">{{ t("catalog.cancel") }}</UiButton>
        <UiButton variant="primary" type="submit" data-prompt-save :disabled="!!issue">{{ t("catalog.save") }}</UiButton>
      </div>
    </form>
  </UiDialog>
</template>
