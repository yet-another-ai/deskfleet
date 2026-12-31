<script setup lang="ts">
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiButton from "../common/UiButton.vue"
import { AlertTriangle, Pencil, Plus, TextQuote, Trash2 } from "@lucide/vue"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import {
  usePromptSnippetsStore,
  type PromptSnippet,
  type PromptSnippetConflict,
  type PromptSnippetInput,
} from "../../stores/prompt-snippets.ts"
import PromptSnippetDialog from "./PromptSnippetDialog.vue"

const { t } = useI18n()
const account = useAccountSession()
const snippets = usePromptSnippetsStore()
const signedIn = computed(() => !!account && !!account.account.value.user)
const editor = ref<{ initial?: PromptSnippet }>()
const removing = ref<PromptSnippet>()
const ordered = computed(() => snippets.snippets.toSorted((left, right) => left.command.localeCompare(right.command)))
const validationSnippets = computed(() => {
  const list: PromptSnippet[] = []
  const seen = new Set<string>()
  const add = (item: PromptSnippet | null | undefined) => {
    if (!item) return
    const key = `${item.id}\u0000${item.command.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    list.push(item)
  }
  for (const item of snippets.snippets) add(item)
  for (const item of snippets.cloudSnippets) add(item)
  for (const conflict of snippets.conflicts) add(conflict.remote)
  return list
})

function conflictCommand(conflict: PromptSnippetConflict): string {
  return conflict.local?.command ?? conflict.remote?.command ?? conflict.id
}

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

  <section v-if="snippets.conflicts.length" role="alert" class="ui-card mb-6 border-ui-danger/40 p-4" data-prompt-conflicts>
    <div class="flex items-start gap-2.5">
      <AlertTriangle :size="18" class="mt-0.5 shrink-0 text-ui-danger" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <h2 class="m-0 text-sm font-semibold text-ui-text">{{ t("promptSnippets.conflicts.title") }}</h2>
        <p class="m-0 mt-1 text-xs text-ui-text-muted">{{ t("promptSnippets.conflicts.description") }}</p>
      </div>
    </div>
    <ul class="m-0 mt-3 list-none divide-y divide-ui-border p-0">
      <li v-for="conflict in snippets.conflicts" :key="conflict.id" :data-prompt-conflict="conflict.id" class="py-3 first:pt-1 last:pb-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-mono text-sm font-medium">/{{ conflictCommand(conflict) }}</span>
          <div class="flex flex-wrap items-center gap-2">
            <UiButton
              type="button"
              size="sm"
              data-prompt-resolve-local
              :aria-label="t('promptSnippets.conflicts.keepLocalNamed', { command: conflictCommand(conflict) })"
              @click="snippets.resolveConflict(conflict.id, 'local')"
            >{{ t("promptSnippets.conflicts.keepLocal") }}</UiButton>
            <UiButton
              type="button"
              size="sm"
              variant="primary"
              data-prompt-resolve-remote
              :aria-label="t('promptSnippets.conflicts.useCloudNamed', { command: conflictCommand(conflict) })"
              @click="snippets.resolveConflict(conflict.id, 'remote')"
            >{{ t("promptSnippets.conflicts.useCloud") }}</UiButton>
          </div>
        </div>
        <div class="mt-2 grid gap-2 sm:grid-cols-2">
          <div class="rounded-md border border-ui-border bg-ui-canvas px-3 py-2">
            <div class="text-[11px] font-medium text-ui-text-muted">{{ t("promptSnippets.conflicts.thisDevice") }}</div>
            <template v-if="conflict.local">
              <div v-if="conflict.local.description" class="mt-0.5 text-xs text-ui-text-muted">{{ conflict.local.description }}</div>
              <p class="m-0 mt-1 line-clamp-2 font-mono text-xs text-ui-text whitespace-pre-wrap break-words">{{ conflict.local.content }}</p>
            </template>
            <p v-else class="m-0 mt-1 text-xs italic text-ui-text-muted">{{ t("promptSnippets.conflicts.deleted") }}</p>
          </div>
          <div class="rounded-md border border-ui-border bg-ui-canvas px-3 py-2">
            <div class="text-[11px] font-medium text-ui-text-muted">{{ t("promptSnippets.conflicts.cloudAccount") }}</div>
            <template v-if="conflict.remote">
              <div v-if="conflict.local && conflict.local.command !== conflict.remote.command" class="mt-0.5 font-mono text-xs font-medium text-ui-text">/{{ conflict.remote.command }}</div>
              <div v-if="conflict.remote.description" class="mt-0.5 text-xs text-ui-text-muted">{{ conflict.remote.description }}</div>
              <p class="m-0 mt-1 line-clamp-2 font-mono text-xs text-ui-text whitespace-pre-wrap break-words">{{ conflict.remote.content }}</p>
            </template>
            <p v-else class="m-0 mt-1 text-xs italic text-ui-text-muted">{{ t("promptSnippets.conflicts.deleted") }}</p>
          </div>
        </div>
      </li>
    </ul>
  </section>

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

  <PromptSnippetDialog v-if="editor" :initial="editor.initial" :snippets="validationSnippets" :save="save" @close="editor = undefined" />
  <ConfirmDialog v-if="removing" :title="t('promptSnippets.removeTitle', { command: removing.command })" :description="t('promptSnippets.removeHint')" :confirm-label="t('promptSnippets.remove')" :confirm="async () => remove()" @close="removing = undefined" />
</template>
