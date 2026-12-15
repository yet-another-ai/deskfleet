<script setup lang="ts">
import { DialogDescription, DialogTitle } from "reka-ui"
import { ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { AgentProviderInput, ProviderProbeResult } from "@deskfleet/protocol/provider"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import ProviderSetup from "./ProviderSetup.vue"

defineProps<{
  provider: AgentProviderInput
  machineName: string
  probe(provider: AgentProviderInput): Promise<ProviderProbeResult>
  install(provider: AgentProviderInput): Promise<TerminalSummary>
  login(provider: AgentProviderInput): Promise<TerminalSummary>
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const busy = ref(false)

function close(): void {
  if (!busy.value) dialog.value?.close()
}
</script>

<template>
  <UiDialog ref="dialog" class="w-[min(42rem,calc(100vw-2rem))]" described :prevent-close="busy" data-provider-login-dialog @close="emit('close')">
    <DialogTitle class="ui-dialog-title">{{ provider.name }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ t("providers.runsOn", { template: provider.name, machine: machineName }) }}</DialogDescription>
    <div class="mt-4">
      <ProviderSetup :provider="provider" :machine-name="machineName" :probe="probe" :install="install" :login="login" auto-login @busy="busy = $event" />
    </div>
    <div class="ui-dialog-actions mt-4">
      <UiButton type="button" :disabled="busy" @click="close">{{ t("common.close") }}</UiButton>
    </div>
  </UiDialog>
</template>
