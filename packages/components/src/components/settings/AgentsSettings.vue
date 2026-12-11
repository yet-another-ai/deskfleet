<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useAccountSession } from "../../composables/useAccountSession.ts"

import { Bot, Ellipsis, FolderInput, Import, Info, Pencil, Plus, Trash2 } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { DialogTitle, DialogDescription } from "reka-ui"
import { computed, onBeforeUnmount, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentProviderConfig, AgentProviderInput, ProviderSnapshot, ProviderTestResult } from "@deskfleet/protocol/provider"
import { useFleetStore } from "../../stores/fleet.ts"
import MachineTabs from "../account/MachineTabs.vue"
import ProviderIcon from "../common/ProviderIcon.vue"
import ProviderDialog from "./ProviderDialog.vue"
import ProviderWorkspaceImportDialog from "./ProviderWorkspaceImportDialog.vue"
import ProviderMcpImportDialog from "./ProviderMcpImportDialog.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import UiDialog from "../common/UiDialog.vue"

const platformClient = usePlatformClient()
const removeDialog = useTemplateRef<InstanceType<typeof UiDialog>>("removeDialog")

const { t } = useI18n()
const fleet = useFleetStore()
const account = useAccountSession()
const machines = computed(() => account?.machines.value ?? fleet.machines)
const machine = computed(() => machines.value.find(value => value.id === fleet.targetId))
const available = computed(() => !!machine.value?.online)
const snapshot = ref<ProviderSnapshot | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const editor = ref<{ initial?: AgentProviderConfig } | null>(null)
const importing = ref<AgentProviderConfig | null>(null)
const importingMcp = ref<AgentProviderConfig | null>(null)
const importMcpPending = ref(false)
let pendingImport: AgentProviderConfig | null = null
let scopeRevision = 0
const removing = ref<AgentProviderConfig | null>(null)
const removePending = ref(false)
const removeError = ref<string | null>(null)
let revision = 0

async function refresh(): Promise<void> {
  const request = ++revision
  if (!available.value) { snapshot.value = null; error.value = null; loading.value = false; return }
  loading.value = true
  error.value = null
  try {
    const value = await platformClient.providers.list()
    if (request === revision) snapshot.value = value
  } catch (reason) {
    if (request === revision) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally { if (request === revision) loading.value = false }
}
watchImmediate([() => machine.value?.id, () => account?.teamId.value, available], () => {
  scopeRevision++
  editor.value = null
  importing.value = null
  importingMcp.value = null
  pendingImport = null
  void refresh()
})
const unsubscribe = platformClient.providers.onChanged(() => { void refresh() })
onBeforeUnmount(() => { revision++; scopeRevision++; unsubscribe() })
const templateName = (provider: AgentProviderConfig) => snapshot.value?.templates.find(template => template.id === provider.template)?.name ?? provider.template
const legacyGrok = computed(() => !!snapshot.value?.providers.some(provider => provider.template === "grok"))

function edit(provider: AgentProviderConfig): void {
  editor.value = { initial: provider }
}
const supportsWorkspaceImport = (provider: AgentProviderConfig) => provider.template === "codex" || provider.template === "claude-code"

async function save(provider: AgentProviderInput): Promise<void> {
  const scope = scopeRevision
  const initial = editor.value?.initial
  if (initial) {
    const { name, binaryPath, env, icon, inheritShellEnvironment } = provider
    await platformClient.providers.update(initial.id, { name, binaryPath, env, icon, inheritShellEnvironment })
  } else {
    const created = await platformClient.providers.create(provider)
    if (scope === scopeRevision && supportsWorkspaceImport(created)) pendingImport = created
  }
  if (scope === scopeRevision) await refresh()
}
function saved(): void {
  editor.value = null
  importing.value = pendingImport
  pendingImport = null
}
function test(provider: AgentProviderInput): Promise<ProviderTestResult> {
  return platformClient.providers.test(provider)
}
function askRemove(provider: AgentProviderConfig): void {
  removing.value = provider
  removeError.value = null
}
async function remove(): Promise<void> {
  if (!removing.value || removePending.value) return
  removePending.value = true
  removeError.value = null
  try {
    await platformClient.providers.remove(removing.value.id)
    removeDialog.value?.close()
    await refresh()
  } catch (reason) { removeError.value = reason instanceof Error ? reason.message : String(reason) }
  finally { removePending.value = false }
}
</script>

<template>
  <div class="mb-6 flex items-center justify-between gap-4">
    <h1 class="ui-page-title">{{ t("settings.agents") }}</h1>
    <UiButton type="button" :disabled="!available || !snapshot || loading" @click="editor = {}">
      <Plus :size="16" :stroke-width="1.75" aria-hidden="true" />{{ t("providers.add") }}
    </UiButton>
  </div>
  <MachineTabs :disabled="importMcpPending" :label="t('providers.machines')" class="mb-5" />
  <p v-if="!available" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t("providers.offline") }}</p>
  <div v-else>
    <div v-if="error" class="mb-4 flex items-center justify-between gap-4">
      <p role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p>
      <UiButton type="button" class="shrink-0" :disabled="loading" @click="refresh">{{ t("folderPicker.retry") }}</UiButton>
    </div>
    <p v-if="loading && !snapshot" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t("providers.loading") }}</p>
    <template v-if="snapshot">
      <p v-if="legacyGrok" role="status" class="ui-notice m-0 mb-3 flex items-start gap-2 border-ui-warning/30 bg-ui-warning/8 text-[13px]" data-provider-legacy-grok-notice>
        <Info :size="15" :stroke-width="2" class="mt-0.5 shrink-0 text-ui-warning" aria-hidden="true" />
        <span>
          {{ t("providers.legacyGrokNotice") }}
          <a href="https://docs.grok.com/build/whats-new" target="_blank" rel="noopener noreferrer" class="text-ui-accent hover:underline">{{ t("providers.legacyGrokNoticeLink") }}</a>
        </span>
      </p>
      <div v-if="snapshot.providers.length" class="ui-card">
        <div v-for="(provider, index) in snapshot.providers" :key="provider.id" class="flex items-center gap-2 py-1.5 pr-3 pl-1.5" :class="index > 0 && 'border-t border-ui-border-strong'" :data-provider-id="provider.id">
          <button type="button" class="flex min-w-0 flex-1 cursor-pointer items-center gap-3.5 rounded-lg px-3 py-2.5 text-left ui-motion hover:bg-ui-hover" :aria-label="t('providers.editNamed', { name: provider.name })" data-provider-open @click="edit(provider)">
            <ProviderIcon :icon="provider.icon" :template="provider.template" :size="20" class="shrink-0" />
            <span class="min-w-0 truncate text-sm font-medium">{{ provider.name }}</span>
            <span v-if="templateName(provider) !== provider.name" class="ui-badge shrink-0" data-provider-row-template>{{ templateName(provider) }}</span>
          </button>
          <UiDropdownMenu :label="t('providers.actions', { name: provider.name })" trigger-variant="icon" menu-class="min-w-56" scrollable>
            <template #trigger><Ellipsis :size="16" aria-hidden="true" /></template>
            <UiMenuItem :icon="Pencil" opens-dialog @select="edit(provider)">{{ t("providers.edit") }}</UiMenuItem>
            <UiMenuItem :icon="Trash2" danger opens-dialog @select="askRemove(provider)">{{ t("providers.remove") }}</UiMenuItem>
            <UiMenuItem v-if="supportsWorkspaceImport(provider)" :icon="FolderInput" opens-dialog @select="importing = provider">{{ t("providers.workspaceImport.action") }}</UiMenuItem>
            <UiMenuItem v-if="supportsWorkspaceImport(provider)" :icon="Import" :disabled="!account || !available || loading || importMcpPending" opens-dialog @select="importingMcp = provider">{{ t("mcpServers.import.action") }}</UiMenuItem>
          </UiDropdownMenu>
        </div>
      </div>
      <div v-else class="ui-empty gap-2 py-12">
        <Bot :size="28" :stroke-width="1.5" class="mb-1 text-ui-text-muted" aria-hidden="true" />
        <p class="m-0 text-sm font-medium">{{ t("providers.empty") }}</p>
        <p class="m-0 max-w-sm text-[13px] text-ui-text-muted">{{ t("providers.emptyDescription") }}</p>
      </div>
    </template>
  </div>
  <ProviderDialog v-if="editor && snapshot" :initial="editor.initial" :templates="snapshot.templates" :shell-environment-default="snapshot.shellEnvironmentDefault" :disabled="!available" :machine-name="machine?.name ?? ''" :save="save" :test="test" :probe="platformClient.providers.probe" :install="platformClient.providers.install" :login="platformClient.providers.login" @saved="saved" @cancel="editor = null" />
  <ProviderWorkspaceImportDialog v-if="importing" :provider="importing" :machine-name="machine?.name ?? ''" @close="importing = null" />
  <ProviderMcpImportDialog v-if="importingMcp" :provider="importingMcp" :machine-name="machine?.name ?? ''" @busy="importMcpPending = $event" @close="importingMcp = null" />
  <UiDialog v-if="removing" ref="removeDialog" v-slot="{ close }" class="w-[26rem]" described :prevent-close="removePending" @close="removing = null">
    <DialogTitle class="ui-dialog-title">{{ t("providers.removeQuestion", { name: removing.name }) }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ t("providers.removeDescription") }}</DialogDescription>
    <p v-if="removeError" role="alert" class="m-0 mt-4 text-sm text-ui-danger">{{ removeError }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="removePending" @click="close">{{ t("catalog.cancel") }}</UiButton>
      <UiButton variant="danger" type="button" :disabled="removePending || !available" @click="remove">{{ t("providers.remove") }}</UiButton>
    </div>
  </UiDialog>
</template>
