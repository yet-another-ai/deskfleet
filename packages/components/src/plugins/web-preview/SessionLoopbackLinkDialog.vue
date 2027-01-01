<script setup lang="ts">
import type { PortsApi } from "@deskfleet/client/ports"
import { Check, Copy, ExternalLink, Globe } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import { DialogDescription, DialogTitle } from "reka-ui"
import { computed, onScopeDispose, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import ErrorNotice from "../../components/common/ErrorNotice.vue"
import UiButton from "../../components/common/UiButton.vue"
import UiDialog from "../../components/common/UiDialog.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { portsApiKey, useOptionalPluginService, windowsSdkKey } from "../../sdk/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { useExternalWebPreviewForwardsStore } from "./external-forwards.ts"
import { formatWebPreviewUrl, openExternalLoopbackUrl, type WebPreviewTarget } from "./web-preview.ts"

const props = defineProps<{
  sessionId?: string
  target: WebPreviewTarget
  ports?: PortsApi
  openInPreview?: (url: string) => boolean
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const layout = useLayoutStore()
const externalForwards = useExternalWebPreviewForwardsStore()
const injectedPorts = useOptionalPluginService(portsApiKey)
const injectedWindows = useOptionalPluginService(windowsSdkKey)
const resolvedPorts = computed(() => props.ports ?? injectedPorts)
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const pending = ref(false)
const copied = ref(false)
const copyAnnouncement = ref("")
const { start: resetCopiedLater, stop: cancelCopiedReset } = useTimeoutFn(() => {
  copied.value = false
  copyAnnouncement.value = ""
}, 1500, { immediate: false })
const error = shallowRef<unknown>()
let disposed = false
onScopeDispose(() => {
  disposed = true
  cancelCopiedReset()
})

const machine = computed(() =>
  (props.sessionId ? fleet.findSession(props.sessionId)?.machine : undefined) ?? fleet.machines[0],
)
const machineLabel = computed(() => machine.value?.name || t("catalog.machines"))
const directLocal = computed(() => Boolean(machine.value?.local && client.platform !== "web"))
const teamId = computed(() => account?.machines.value.find(m => m.id === machine.value?.id)?.teamId ?? fleet.catalog?.teamId)
const machineOffline = computed(() => Boolean(machine.value && !machine.value.local && !machine.value.online))
const sessionArchived = computed(() => {
  if (!props.sessionId) return false
  const state = agents.sessions[props.sessionId]?.archiveState ?? agents.views[props.sessionId]?.snapshot?.session.archiveState
  return state === "archiving" || state === "archived"
})
const canOpenPreview = computed(() =>
  !sessionArchived.value
  && Boolean(
    props.openInPreview
    || (props.sessionId && injectedWindows?.isAvailable("web-preview", { sessionId: props.sessionId })),
  ),
)
const pureWebNoPorts = computed(() => !directLocal.value && !resolvedPorts.value)
const canOpenExternal = computed(() =>
  directLocal.value || Boolean(resolvedPorts.value && teamId.value && machine.value?.id && machine.value.online),
)
const actionSlots = computed(() =>
  layout.compact ? (["primary", "secondary", "cancel"] as const) : (["cancel", "secondary", "primary"] as const),
)
const displayUrl = computed(() => formatWebPreviewUrl(props.target))
const description = computed(() => {
  if (directLocal.value) {
    return t(canOpenPreview.value ? "webPreview.linkDialogLocalDescription" : "webPreview.linkDialogLocalExternalOnlyDescription")
  }
  if (pureWebNoPorts.value) return t("webPreview.linkDialogWebDescription", { machine: machineLabel.value })
  if (!canOpenPreview.value) return t("webPreview.linkDialogExternalOnlyDescription", { machine: machineLabel.value })
  return t("webPreview.linkDialogRemoteDescription", { machine: machineLabel.value })
})

function cancel(): void {
  if (!pending.value) dialog.value?.close()
}

function openPreview(): void {
  if (pending.value || !canOpenPreview.value) return
  const open = props.openInPreview
    ?? ((url: string) =>
      Boolean(
        props.sessionId
        && injectedWindows?.openWindow({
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
    await externalForwards.openExternal({
      client,
      ports: resolvedPorts.value,
      target: props.target,
      local: directLocal.value,
      sessionId: props.sessionId,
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

async function copyUrl(): Promise<void> {
  if (pending.value) return
  cancelCopiedReset()
  copied.value = false
  copyAnnouncement.value = ""
  error.value = undefined
  try {
    await navigator.clipboard.writeText(displayUrl.value)
    if (!disposed) {
      copied.value = true
      copyAnnouncement.value = t("ports.copied")
      resetCopiedLater()
    }
  } catch {
    if (!disposed) error.value = new Error(t("ports.copyFailed"))
  }
}

async function openOnThisDevice(): Promise<void> {
  if (pending.value) return
  pending.value = true
  error.value = undefined
  try {
    await openExternalLoopbackUrl(client, formatWebPreviewUrl(props.target, true))
    if (!disposed) dialog.value?.close()
  } catch (reason) {
    if (!disposed) error.value = reason
  } finally {
    if (!disposed) pending.value = false
  }
}

function focusPrimary(event: Event): void {
  event.preventDefault()
  const root = event.target instanceof HTMLElement ? event.target : null
  const primary = root?.querySelector<HTMLElement>("[data-loopback-open-preview]")
    ?? root?.querySelector<HTMLElement>("[data-loopback-copy]")
  primary?.focus()
}
</script>

<template>
  <UiDialog ref="dialog" :class="layout.compact ? 'w-[min(26rem,calc(100dvw-2rem))]' : 'w-[min(32rem,calc(100dvw-2rem))]'" described :prevent-close="pending" data-loopback-link-dialog @open-auto-focus="focusPrimary" @close="emit('close')">
    <DialogTitle class="ui-dialog-title">{{ t("webPreview.linkDialogTitle") }}</DialogTitle>
    <DialogDescription class="ui-dialog-description">{{ description }}</DialogDescription>
    <code data-loopback-link-url class="mt-3 block break-all rounded-lg border border-ui-border bg-ui-canvas px-3 py-2 text-xs text-ui-text">{{ displayUrl }}</code>
    <p v-if="machineOffline && !pureWebNoPorts" role="status" data-loopback-link-offline class="mb-0 mt-3 rounded-lg bg-ui-warning/10 px-3 py-2 text-xs text-ui-warning">{{ t("ports.offline") }}</p>
    <ErrorNotice v-if="error" :error="error" class="mt-3" />
    <span role="status" class="sr-only">{{ copyAnnouncement }}</span>

    <div data-loopback-link-actions :class="layout.compact ? 'mt-5 flex flex-col gap-2' : 'ui-dialog-actions flex-wrap [flex-wrap:balance]'">
      <template v-for="slot in actionSlots" :key="slot">
        <UiButton v-if="slot === 'cancel'" type="button" :class="layout.compact && 'min-h-10 w-full'" data-loopback-cancel :disabled="pending" @click="cancel">{{ t("ports.cancel") }}</UiButton>
        <template v-else-if="slot === 'secondary'">
          <UiButton v-if="pureWebNoPorts" type="button" :class="layout.compact && 'min-h-10 w-full'" data-loopback-open-local :loading="pending" :disabled="pending" @click="openOnThisDevice"><ExternalLink v-if="!pending" :size="14" aria-hidden="true" />{{ t("webPreview.openOnThisDevice") }}</UiButton>
          <UiButton v-else type="button" :class="layout.compact && 'min-h-10 w-full'" data-loopback-open-external :loading="pending" :disabled="pending || !canOpenExternal" @click="openExternal"><ExternalLink v-if="!pending" :size="14" aria-hidden="true" />{{ t("webPreview.openExternal") }}</UiButton>
        </template>
        <template v-else>
          <UiButton v-if="canOpenPreview" type="button" variant="primary" :class="layout.compact && 'min-h-10 w-full'" data-loopback-open-preview :disabled="pending" @click="openPreview"><Globe :size="14" aria-hidden="true" />{{ t("webPreview.openInPreview") }}</UiButton>
          <UiButton v-else type="button" variant="primary" :class="layout.compact && 'min-h-10 w-full'" data-loopback-copy :data-copied="copied ? '' : undefined" :disabled="pending" @click="copyUrl"><Check v-if="copied" :size="14" aria-hidden="true" /><Copy v-else :size="14" aria-hidden="true" />{{ t(copied ? "ports.copied" : "webPreview.copyUrl") }}</UiButton>
        </template>
      </template>
    </div>
  </UiDialog>
</template>
