<script setup lang="ts">
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiButton from "../common/UiButton.vue"
import { Pencil, Plus, TextQuote, Trash2 } from "@lucide/vue"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePromptSnippetsStore, type PromptSnippet, type PromptSnippetInput } from "../../stores/prompt-snippets.ts"
import PromptSnippetDialog from "./PromptSnippetDialog.vue"

const { t } = useI18n()
const account = useAccountSession()
const snippets = usePromptSnippetsStore()
const signedIn = computed(() => !!account && !!account.account.value.user)
const editor = ref<{ initial?: PromptSnippet }>()
const removing = ref<PromptSnippet>()
const ordered = computed(() => [...snippets.snippets].sort((left, right) => left.command.localeCompare(right.command)))

function save(input: PromptSnippetInput): void {
  const initial = editor.value?.initial
  if (initial) snippets.update(initial.id, input)
  else snippets.create(input)
}
function remove(): void {
  if (removing.value) snippets.remove(removing.value.id)
}
</script>

<template>
  <div class="mb-6 flex flex-wrap items-start justify-between gap-4">
    <div class="min-w-0">
      <h1 class="ui-page-title">{{ t("promptSnippets.title") }}</h1>
      <p class="m-0 mt-1 max-w-2xl text-sm text-ui-text-muted">{{ t("promptSnippets.description") }}</p>
      <p v-if="signedIn && snippets.syncState !== 'local'" role="status" aria-live="polite" class="m-0 mt-2 flex flex-wrap items-center gap-2 text-xs text-ui-text-muted" data-prompt-sync-state>
        <span>{{ t(`promptSnippets.sync.${snippets.syncState}`) }}</span>
        <UiButton v-if="snippets.syncState === 'error'" size="sm" @click="snippets.retrySync()">{{ t("promptSnippets.sync.retry") }}</UiButton>
      </p>
    </div>
    <UiButton type="button" variant="primary" data-prompt-add @click="editor = {}"><Plus :size="15" aria-hidden="true" />{{ t("promptSnippets.add") }}</UiButton>
  </div>

  <div v-if="!ordered.length" class="ui-empty">
    <TextQuote :size="25" class="mb-2 text-ui-text-muted" aria-hidden="true" />
    <p class="m-0 text-sm text-ui-text-muted">{{ t("promptSnippets.empty") }}</p>
  </div>
  <ul v-else class="ui-card">
    <li v-for="snippet in ordered" :key="snippet.id" :data-prompt-snippet="snippet.id" class="flex items-start gap-3 border-b border-ui-border px-4 py-3 last:border-b-0">
      <TextQuote :size="18" class="mt-0.5 shrink-0 text-ui-text-muted" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span class="font-mono text-sm font-medium">/{{ snippet.command }}</span>
          <span v-if="snippet.description" class="text-xs text-ui-text-muted">{{ snippet.description }}</span>
        </div>
        <p class="m-0 mt-1 line-clamp-2 text-xs leading-5 text-ui-text-muted whitespace-pre-wrap break-words">{{ snippet.content }}</p>
      </div>
      <UiButton variant="ghost" size="icon" data-prompt-edit :label="t('promptSnippets.editNamed', { command: snippet.command })" @click="editor = { initial: snippet }"><Pencil :size="14" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      <UiButton variant="ghost" size="icon" data-prompt-remove :label="t('promptSnippets.removeNamed', { command: snippet.command })" @click="removing = snippet"><Trash2 :size="14" :stroke-width="1.75" aria-hidden="true" /></UiButton>
    </li>
  </ul>

  <PromptSnippetDialog v-if="editor" :initial="editor.initial" :snippets="snippets.snippets" :save="save" @close="editor = undefined" />
  <ConfirmDialog v-if="removing" :title="t('promptSnippets.removeTitle', { command: removing.command })" :description="t('promptSnippets.removeHint')" :confirm-label="t('promptSnippets.remove')" :confirm="async () => remove()" @close="removing = undefined" />
</template>
