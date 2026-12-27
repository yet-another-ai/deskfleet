<script setup lang="ts">
import { FolderInput, LoaderCircle } from "@lucide/vue"
import { useAsyncState } from "@vueuse/core"
import { DialogDescription, DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, toRefs, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentProviderConfig } from "@deskfleet/protocol/provider"
import { useWorkspaceImportsStore } from "../../stores/workspace-imports.ts"
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import UiDialog from "../common/UiDialog.vue"
import UiScrollArea from "../common/UiScrollArea.vue"

const props = defineProps<{ provider: AgentProviderConfig; machineName: string }>()
const emit = defineEmits<{ close: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const { t } = useI18n()
const imports = useWorkspaceImportsStore()
const id = props.provider.id
const job = imports.open(id)
const { rows, importing, importError } = toRefs(job)
onBeforeUnmount(() => imports.release(id, job))
const selected = computed(() => rows.value.filter(row => row.selected && row.status === "available"))
const imported = computed(() => rows.value.filter(row => row.status === "imported").length)
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const { state: discovery, isLoading: loading, error: discoveryError, executeImmediate: discover } = useAsyncState(() => imports.discover(id, job), null)
</script>

<template>
  <UiDialog ref="dialog" class="flex w-[min(38rem,calc(100vw-2rem))] flex-col" described data-provider-workspace-import @close="emit('close')">
    <div class="mb-5 flex items-start gap-3">
      <FolderInput :size="22" :stroke-width="1.5" class="mt-0.5 shrink-0 text-ui-text-muted" aria-hidden="true" />
      <div class="min-w-0">
        <DialogTitle class="ui-dialog-title">{{ t("providers.workspaceImport.title") }}</DialogTitle>
        <DialogDescription class="ui-dialog-description">{{ t("providers.workspaceImport.description", { provider: provider.name, machine: machineName }) }}</DialogDescription>
      </div>
    </div>
    <p v-if="loading" role="status" class="m-0 flex items-center gap-2 py-6 text-sm text-ui-text-muted"><LoaderCircle :size="16" class="animate-spin" aria-hidden="true" />{{ t("providers.workspaceImport.loading") }}</p>
    <div v-else-if="discoveryError" class="flex items-center justify-between gap-3">
      <p role="alert" class="m-0 text-sm text-ui-danger">{{ message(discoveryError) }}</p>
      <UiButton type="button" @click="discover()">{{ t("folderPicker.retry") }}</UiButton>
    </div>
    <template v-else-if="discovery">
      <p v-for="warning in discovery.warnings" :key="warning" role="status" class="m-0 mb-3 text-sm text-ui-text-muted">{{ warning }}</p>
      <p v-if="!rows.length" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t(discovery.supported ? "providers.workspaceImport.empty" : "providers.workspaceImport.unsupported") }}</p>
      <UiScrollArea v-else class="max-h-[min(26rem,50dvh)] min-h-0 rounded-xl border border-ui-border" fade-size="sm">
        <label v-for="row in rows" :key="row.path" class="flex items-start gap-3 border-b border-ui-border p-3 last:border-b-0" :data-workspace-import-path="row.path">
          <UiCheckbox v-model="row.selected" :disabled="importing || row.status !== 'available'" :aria-label="t('providers.workspaceImport.select', { name: row.name })" class="mt-0.5" />
          <span class="min-w-0 flex-1">
            <span class="block text-sm font-medium">{{ row.name }}</span>
            <span class="mt-1 block break-all font-mono text-xs text-ui-text-muted">{{ row.path }}</span>
            <span class="mt-1 block break-all text-xs text-ui-text-faint">{{ t("providers.workspaceImport.source", { source: row.source }) }}</span>
            <span v-if="row.status !== 'available'" role="status" class="mt-1 block text-xs text-ui-text-muted">{{ t(`providers.workspaceImport.${row.status}`) }}</span>
            <span v-if="row.error" role="alert" class="mt-1 block text-xs text-ui-danger">{{ row.error }}</span>
          </span>
        </label>
      </UiScrollArea>
      <p v-if="imported" role="status" class="m-0 mt-3 text-sm text-ui-text-muted">{{ t("providers.workspaceImport.importedCount", imported) }}</p>
    </template>
    <p v-if="importError" role="alert" class="m-0 mt-3 text-sm text-ui-danger">{{ importError }}</p>
    <div class="ui-dialog-actions flex-wrap">
      <UiButton type="button" data-workspace-import-close @click="dialog?.close()">{{ t(importing ? "common.close" : imported ? "providers.workspaceImport.done" : "providers.workspaceImport.skip") }}</UiButton>
      <UiButton v-if="rows.length" variant="primary" type="button" :disabled="loading || importing || !selected.length" data-import-selected @click="imports.importSelected(job)">{{ importing ? t("providers.workspaceImport.importing") : t("providers.workspaceImport.importSelected", selected.length) }}</UiButton>
    </div>
  </UiDialog>
</template>
