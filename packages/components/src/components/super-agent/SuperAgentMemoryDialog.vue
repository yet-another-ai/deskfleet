<script setup lang="ts">
import type { CentralApi } from "@deskfleet/client/central"
import type { SuperAgentMemory, SuperAgentMemoryEdit, SuperAgentNote } from "@deskfleet/client/super-agent-memory"
import { DialogDescription, DialogTitle } from "reka-ui"
import { nextTick, onMounted, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"

const props = defineProps<{ teamId: string; api: Pick<CentralApi, "superAgentMemory" | "editSuperAgentMemory"> }>()
const emit = defineEmits<{ close: [] }>()
const { t, locale } = useI18n()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const editor = useTemplateRef<HTMLFormElement>("editor")
const memory = shallowRef<SuperAgentMemory>()
const error = shallowRef<unknown>()
const message = ref("")
const busy = ref(false)
const kinds = ["preference", "role", "decision", "lesson", "fact"] as const
const draft = ref<Pick<SuperAgentNote, "key" | "fact" | "kind"> & { revision?: number }>()
const forgetting = shallowRef<SuperAgentNote>()
const versions = (note: SuperAgentNote) => memory.value?.history.filter(item => item.key === note.key) ?? []
const date = (at: number) => new Date(at).toLocaleString(locale.value, { dateStyle: "medium", timeStyle: "short" })

async function load() {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  try { memory.value = await props.api.superAgentMemory(props.teamId) }
  catch (reason) { error.value = reason }
  finally { busy.value = false }
}
onMounted(load)

function edit(note?: SuperAgentNote) {
  draft.value = note ? { key: note.key, fact: note.fact, kind: note.kind, revision: note.revision }
    : { key: "", fact: "", kind: "preference" }
  message.value = ""
  void nextTick(() => editor.value?.querySelector<HTMLElement>(note ? "textarea" : "input")?.focus())
}

// Reuse the operation when retrying after a lost acknowledgement.
let pending: { signature: string; id: string } | undefined
async function change(edit: SuperAgentMemoryEdit) {
  if (busy.value) return
  busy.value = true
  error.value = undefined
  message.value = ""
  const signature = JSON.stringify({ ...edit, operationId: undefined })
  if (pending?.signature !== signature) pending = { signature, id: edit.operationId }
  try {
    const result = await props.api.editSuperAgentMemory(props.teamId, { ...edit, operationId: pending.id })
    pending = undefined
    draft.value = undefined
    message.value = result.status === "replayed" ? "" : t(result.ok && result.status !== "not_found" ? "superAgent.memory.changed" : "superAgent.memory.missing")
    memory.value = undefined
    memory.value = await props.api.superAgentMemory(props.teamId)
  } catch (reason) {
    error.value = reason
    // A concurrent edit may have won. Never silently retry against a newer revision.
    try { memory.value = await props.api.superAgentMemory(props.teamId) }
    catch { memory.value = undefined }
  } finally { busy.value = false }
}

function save() {
  if (draft.value) void change({ ...draft.value, action: "remember", operationId: crypto.randomUUID() })
}
function apply(note: SuperAgentNote, action: "forget" | "undo" | "confirm" | "dismiss") {
  return change({ action, key: note.key, revision: note.revision, operationId: crypto.randomUUID() })
}
</script>

<template>
  <UiDialog ref="dialog" class="w-[36rem] max-w-[calc(100vw-2rem)]" described :prevent-close="busy" data-memory-dialog @close="emit('close')">
    <DialogTitle class="ui-dialog-title">{{ t("superAgent.memory.title") }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ t("superAgent.memory.description") }}</DialogDescription>
    <p v-if="message" class="my-2 text-sm text-ui-text-muted" role="status">{{ message }}</p>
    <ErrorNotice v-if="error" :error="error" class="mt-3">
      <UiButton size="sm" @click="load">{{ t("errors.retry") }}</UiButton>
    </ErrorNotice>
    <div class="mt-4 max-h-[55dvh] overflow-y-auto text-sm" :aria-busy="busy">
      <form v-if="draft" ref="editor" class="grid gap-3" @submit.prevent="save">
        <label class="grid gap-1">{{ t("superAgent.memory.key") }}
          <input v-model.trim="draft.key" class="ui-input" name="topic" required maxlength="48" autocomplete="off" :readonly="draft.revision !== undefined" />
        </label>
        <label class="grid gap-1">{{ t("superAgent.memory.kind") }}
          <select v-model="draft.kind" name="kind" class="ui-input">
            <option v-for="kind in kinds" :key="kind" :value="kind">{{ t(`superAgent.memory.kinds.${kind}`) }}</option>
          </select>
        </label>
        <label class="grid gap-1">{{ t("superAgent.memory.fact") }}
          <textarea v-model.trim="draft.fact" class="ui-input h-auto" name="fact" required rows="3" maxlength="240" />
        </label>
        <div class="flex justify-end gap-2 pb-1">
          <UiButton :disabled="busy" @click="draft = undefined">{{ t("catalog.cancel") }}</UiButton>
          <UiButton type="submit" variant="primary" :disabled="!draft.fact || !draft.key" :loading="busy">{{ t("superAgent.memory.save") }}</UiButton>
        </div>
      </form>
      <template v-else-if="memory">
        <section v-if="memory.suggestions.length" class="mb-4">
          <h3 class="m-0 text-xs font-semibold text-ui-accent">{{ t("superAgent.memory.suggestions") }}</h3>
          <div v-for="note in memory.suggestions" :key="note.revision" class="mt-2 rounded-lg border border-ui-border p-3">
            <strong class="break-words">{{ note.key }}</strong>
            <p class="my-1 break-words">{{ note.fact }}</p>
            <div class="mt-2 flex gap-1">
              <UiButton variant="primary" size="sm" :disabled="busy" @click="apply(note, 'confirm')">{{ t("superAgent.memory.accept") }}</UiButton>
              <UiButton variant="ghost" size="sm" :disabled="busy" @click="apply(note, 'dismiss')">{{ t("superAgent.memory.dismiss") }}</UiButton>
            </div>
          </div>
        </section>
        <h3 class="m-0 text-xs font-semibold text-ui-text-muted">{{ t("superAgent.memory.saved") }} ({{ memory.notes.length }})</h3>
        <p v-if="!memory.notes.length" class="text-ui-text-muted">{{ t("superAgent.memory.empty") }}</p>
        <article v-for="note in memory.notes" :key="note.key" class="mt-2 border-t border-ui-border py-2">
          <div class="flex flex-wrap items-center gap-2">
            <strong class="break-words">{{ note.key }}</strong>
            <span class="text-xs text-ui-accent">{{ t(`superAgent.memory.kinds.${note.kind}`) }}</span>
          </div>
          <p class="my-1 break-words">{{ note.fact }}</p>
          <div class="flex flex-wrap items-center justify-between gap-1">
            <span class="text-xs text-ui-text-muted">{{ t(note.sourceSessionId ? "superAgent.memory.source" : "superAgent.memory.manual") }} · {{ date(note.updatedAt) }}</span>
            <div class="flex gap-1">
              <UiButton size="sm" variant="ghost" :disabled="busy" @click="edit(note)">{{ t("superAgent.memory.edit") }}</UiButton>
              <UiButton size="sm" variant="ghost" :disabled="busy" @click="forgetting = note">{{ t("superAgent.memory.forget") }}</UiButton>
            </div>
          </div>
          <details v-if="versions(note).length" class="mt-1 text-xs text-ui-text-muted">
            <summary class="cursor-pointer py-1">{{ t("superAgent.memory.history") }}</summary>
            <p v-for="prior in versions(note)" :key="prior.revision" class="my-1 break-words">{{ date(prior.updatedAt) }} · {{ prior.fact }}</p>
            <UiButton size="sm" :disabled="busy" @click="apply(note, 'undo')">{{ t("superAgent.memory.undo") }}</UiButton>
          </details>
        </article>
      </template>
      <p v-else-if="busy" role="status">{{ t("agent.loading") }}</p>
    </div>
    <div v-if="!draft" class="ui-dialog-actions">
      <UiButton :disabled="busy" @click="dialog?.close()">{{ t("superAgent.memory.close") }}</UiButton>
      <UiButton v-if="memory" variant="primary" :disabled="busy" @click="edit()">{{ t("superAgent.memory.add") }}</UiButton>
    </div>
    <ConfirmDialog v-if="forgetting" :title="t('superAgent.memory.forgetTitle', { key: forgetting.key })"
      :description="t('superAgent.memory.forgetDetail')" :confirm-label="t('superAgent.memory.forget')"
      :confirm="() => apply(forgetting!, 'forget')" @close="forgetting = undefined" />
  </UiDialog>
</template>
