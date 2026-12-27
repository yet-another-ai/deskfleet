<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import { ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { CatalogDirectory } from "@deskfleet/client/catalog"
import type { DirectoryListing } from "@deskfleet/client/filesystem"
import DirectoryBindingsEditor from "./DirectoryBindingsEditor.vue"

const props = defineProps<{
  initial?: { name: string; directories: CatalogDirectory[]; trusted?: boolean }
  submitLabel: string
  disabled?: boolean
  pending?: boolean
  failure?: string
  browse(path?: string): Promise<DirectoryListing>
  machineName: string
  save(name: string, directories: CatalogDirectory[], trusted: boolean): Promise<void>
}>()
const emit = defineEmits<{ cancel: [] }>()
const { t } = useI18n()
const name = ref(props.initial?.name ?? "")
const directories = ref<CatalogDirectory[]>(props.initial?.directories.map(({ path }) => ({ path })) ?? [{ path: "" }])
const trusted = ref(Boolean(props.initial?.trusted))
const saving = ref(false)
const error = ref<string | null>(null)
let suggestedName = ""

function folderName(path: string): string {
  return path.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() ?? ""
}

watch(() => directories.value[0]?.path, (path) => {
  if (!path) return
  const candidate = folderName(path)
  if (!candidate) return
  if (!name.value.trim() || name.value === suggestedName) {
    name.value = candidate
    suggestedName = candidate
  }
})

async function submit(): Promise<void> {
  if (saving.value || props.pending || props.disabled) return
  error.value = null
  if (!name.value.trim()) { error.value = t("catalog.nameRequired"); return }
  if (directories.value.length === 0 || directories.value.some(directory => !directory.path)) {
    error.value = t("catalog.directoriesRequired"); return
  }
  saving.value = true
  try { await props.save(name.value.trim(), directories.value.map(({ path }) => ({ path })), trusted.value) }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { saving.value = false }
}
</script>

<template>
  <form class="flex flex-col gap-4" @submit.prevent="submit">
    <label class="flex flex-col gap-1.5 text-sm">
      {{ t("catalog.workspaceName") }}
      <input v-model="name" name="workspace-name" required class="ui-input" :disabled="saving || disabled" />
    </label>
    <DirectoryBindingsEditor v-model="directories" :browse="browse" :machine-name="machineName" :disabled="saving || disabled" />
    <label class="flex cursor-pointer items-start gap-2.5 rounded-md border border-ui-border bg-ui-surface/60 px-3 py-2.5 text-sm">
      <UiCheckbox v-model="trusted" name="workspace-trusted" class="mt-0.5" :disabled="saving || disabled" data-workspace-trusted />
      <span class="flex min-w-0 flex-col gap-0.5">
        <span class="font-medium text-ui-text">{{ t("catalog.trustWorkspace") }}</span>
        <span class="text-xs leading-relaxed text-ui-text-muted">{{ t("catalog.trustWorkspaceHint") }}</span>
      </span>
    </label>
    <p v-if="error || failure" role="alert" class="m-0 text-sm text-ui-danger">{{ error || failure }}</p>
    <div class="mt-2 flex justify-end gap-2">
      <UiButton type="button" @click="emit('cancel')">{{ t(saving || pending ? "common.close" : "catalog.cancel") }}</UiButton>
      <UiButton variant="primary" type="submit" :loading="saving || pending" :disabled="saving || pending || disabled">{{ saving || pending ? t("catalog.saving") : submitLabel }}</UiButton>
    </div>
  </form>
</template>
