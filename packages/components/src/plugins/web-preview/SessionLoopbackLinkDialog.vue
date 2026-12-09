<script setup lang="ts">
import type { PortsApi } from "@deskfleet/client/ports"
import { ExternalLink, Globe } from "@lucide/vue"
import { DialogDescription, DialogTitle } from "reka-ui"
import { computed, onScopeDispose, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import ErrorNotice from "../../components/common/ErrorNotice.vue"
import UiButton from "../../components/common/UiButton.vue"
import UiDialog from "../../components/common/UiDialog.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { portsApiKey, useOptionalPluginService, windowsSdkKey } from "../../sdk/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { formatWebPreviewUrl, openLoopbackTargetExternally, type WebPreviewTarget } from "./web-preview.ts"

const props = defineProps<{
  sessionId: string
  target: WebPreviewTarget
  ports?: PortsApi
  openInPreview?: (url: string) => boolean
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
const fleet = useFleetStore()
const layout = useLayoutStore()
const injectedPorts = useOptionalPluginService(portsApiKey)
const injectedWindows = useOptionalPluginService(windowsSdkKey)
const resolvedPorts = computed(() => props.ports ?? injectedPorts)
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const pending = ref(false)
const error = shallowRef<unknown>()
let disposed = false
onScopeDispose(() => { disposed = true })

const machine = computed(() => fleet.findSession(props.sessionId)?.machine)
const directLocal = computed(() => Boolean(machine.value?.local && client.platform !== "web"))
const teamId = computed(() => account?.machines.value.find(m => m.id === machine.value?.id)?.teamId ?? fleet.catalog?.teamId)
const machineOffline = computed(() => Boolean(machine.value && !machine.value.local && !machine.value.online))
const canOpenExternal = computed(() => directLocal.value || Boolean(resolvedPorts.value && teamId.value && machine.value?.id && machine.value.online))
const displayUrl = computed(() => formatWebPreviewUrl(props.target))
const description = computed(() => directLocal.value
  ? t("webPreview.linkDialogLocalDescription")
  : t("webPreview.linkDialogRemoteDescription", { machine: machine.value?.name || t("catalog.machines") }))

function cancel(): void { if (!pending.value) dialog.value?.close() }
function openPreview(): void {
  if (pending.value) return
  const open = props.openInPreview
    ?? ((url: string) =>
      Boolean(
        injectedWindows?.openWindow({
          windowId: "web-preview",
          target: { sessionId: props.sessionId },
          params: { url },
        }),
      ))
  if (open(displayUrl.value)) dialog.value?.close()
}
async function openExternal(): Promise<void> {
  if (pending.value || !canOpenExternal.value) return
  pending.value = true
  error.value = undefined
  try {
    await openLoopbackTargetExternally({
      client,
      ports: resolvedPorts.value,
      target: props.target,
      local: directLocal.value,
      portTarget: teamId.value && machine.value?.id ? { teamId: teamId.value, machineId: machine.value.id } : undefined,
      unavailableMessage: t("ports.unavailable"),
    })
    if (!disposed) dialog.value?.close()
  } catch (reason) {
    if (!disposed) error.value = reason
  } finally {
    if (!disposed) pending.value = false
  }
}
function focusPrimary(event: Event): void {
  event.preventDefault()
  ;(event.target instanceof HTMLElement ? event.target : null)?.querySelector<HTMLElement>("[data-loopback-open-preview]")?.focus()
}
</script>

<template>
  <UiDialog ref="dialog" :class="layout.compact ? 'w-[min(26rem,calc(100dvw-2rem))]' : 'w-[min(32rem,calc(100dvw-2rem))]'" described :prevent-close="pending" data-loopback-link-dialog @open-auto-focus="focusPrimary" @close="emit('close')">
    <DialogTitle class="ui-dialog-title">{{ t("webPreview.linkDialogTitle") }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ description }}</DialogDescription>
    <code data-loopback-link-url class="mt-3 block break-all rounded-lg border border-ui-border bg-ui-canvas px-3 py-2 text-xs text-ui-text">{{ displayUrl }}</code>
    <p v-if="machineOffline" role="status" data-loopback-link-offline class="mb-0 mt-3 rounded-lg bg-ui-warning/10 px-3 py-2 text-xs text-ui-warning">{{ t("ports.offline") }}</p>
    <ErrorNotice v-if="error" :error="error" class="mt-3" />
    <div data-loopback-link-actions :class="layout.compact ? 'mt-5 flex flex-col gap-2' : 'ui-dialog-actions flex-wrap [flex-wrap:balance]'">
      <UiButton v-if="!layout.compact" type="button" data-loopback-cancel :disabled="pending" @click="cancel">{{ t("ports.cancel") }}</UiButton>
      <UiButton v-if="layout.compact" type="button" variant="primary" class="min-h-10 w-full" data-loopback-open-preview :disabled="pending" @click="openPreview"><Globe :size="14" aria-hidden="true" />{{ t("webPreview.openInPreview") }}</UiButton>
      <UiButton type="button" :class="layout.compact && 'min-h-10 w-full'" data-loopback-open-external :loading="pending" :disabled="pending || !canOpenExternal" @click="openExternal"><ExternalLink v-if="!pending" :size="14" aria-hidden="true" />{{ t("webPreview.openExternal") }}</UiButton>
      <UiButton v-if="!layout.compact" type="button" variant="primary" data-loopback-open-preview :disabled="pending" @click="openPreview"><Globe :size="14" aria-hidden="true" />{{ t("webPreview.openInPreview") }}</UiButton>
      <UiButton v-if="layout.compact" type="button" class="min-h-10 w-full" data-loopback-cancel :disabled="pending" @click="cancel">{{ t("ports.cancel") }}</UiButton>
    </div>
  </UiDialog>
</template>
