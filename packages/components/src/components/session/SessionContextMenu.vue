<script setup lang="ts">
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import SpringSurface from "../common/SpringSurface.ts"
import { Archive, ArchiveRestore, Copy, ExternalLink, Mail, Pencil, Pin, PinOff } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import { formatWorkerReference } from "@deskfleet/client/worker-reference"
import { ContextMenuContent, ContextMenuItem, ContextMenuPortal, ContextMenuRoot, ContextMenuTrigger, DialogTitle } from "reka-ui"
import { computed, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { openSessionInNewWindow } from "@deskfleet/client/session-window"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useContextMenuAnchor } from "../../composables/useContextMenuAnchor.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { sessionCanMarkUnread } from "../../services/agent-conversation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"
import RenameSessionDialog from "./RenameSessionDialog.vue"
import SessionConfirmDialog from "./SessionConfirmDialog.vue"

const props = defineProps<{ sessionId: string; machineId?: string; title: string; context?: "directory" | "worktree"; archiveState?: "active" | "archiving" | "archived"; disabled?: boolean; projectWorker?: boolean }>()
const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const pins = usePinnedSessionsStore()
const machineId = computed(() => props.machineId ?? fleet.findSession(props.sessionId)?.machine.id ?? account?.machineId.value ?? fleet.targetId)
const workspaceMode = useWorkspaceAgentMode()
const workerRegistration = computed(() => {
  if (!workspaceMode.value) return
  if (!props.projectWorker || props.archiveState !== "active" || !props.machineId) return
  // Target IDs name server registrations. The native catalog's numeric machine ID is local to its database.
  const target = client.target
  if (target?.teamId) {
    if (target.id !== props.machineId || (account && account.teamId.value !== target.teamId)) return
    return { teamId: target.teamId, machineId: target.id }
  }
  const registration = account?.machines.value.find(machine => machine.id === props.machineId && machine.teamId === account.teamId.value)
  if (registration) return { teamId: registration.teamId, machineId: registration.id }
})
const copyFeedback = ref<"copied" | "failed">()
const { start: resetCopyFeedback, stop: cancelCopyReset } = useTimeoutFn(() => { copyFeedback.value = undefined }, 2200, { immediate: false })
const canOpenInNewWindow = computed(() => client.platform !== "web" && !client.mobile)
const pinned = computed(() => pins.isPinned(machineId.value, props.sessionId))
const canMarkUnread = computed(() => sessionCanMarkUnread(agents.sessions[props.sessionId]))
const trigger = useTemplateRef<InstanceType<typeof ContextMenuTrigger>>("trigger")
const { open, cursor, pointerReference, openMenu, keyboardOpen } = useContextMenuAnchor()
const dialog = ref<"rename" | "archive" | "restore" | "unread">()
const unreadDialog = useTemplateRef<InstanceType<typeof UiDialog>>("unreadDialog")
const pending = ref(false)
const error = ref<string>()

function focusRow(): void {
  const element = trigger.value?.$el as HTMLElement | undefined
  element?.querySelector<HTMLElement>("a, button")?.focus()
}
function closeFocus(event: Event): void {
  event.preventDefault()
  if (!dialog.value) focusRow()
}
function choose(action: "rename" | "archive" | "restore"): void {
  if (action !== "rename" && !props.context) return
  // Capture a durable row as the dialog's focus target before the menu unmounts.
  focusRow()
  open.value = false
  error.value = undefined
  dialog.value = action
}
async function markUnread(): Promise<void> {
  if (pending.value || props.disabled || !canMarkUnread.value) return
  open.value = false
  focusRow()
  pending.value = true
  error.value = undefined
  try {
    await agents.markUnread(props.sessionId)
    unreadDialog.value?.close()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
    dialog.value = "unread"
  } finally { pending.value = false }
}
function togglePin(): void {
  open.value = false
  if (pinned.value) pins.unpin(machineId.value, props.sessionId)
  else pins.pin(machineId.value, props.sessionId, props.title)
}
async function copyWorkerId(): Promise<void> {
  const registration = workerRegistration.value
  if (!registration) return
  open.value = false
  copyFeedback.value = undefined
  cancelCopyReset()
  try {
    const reference = formatWorkerReference({ ...registration, sessionId: props.sessionId })
    await navigator.clipboard.writeText(reference)
    copyFeedback.value = "copied"
  } catch {
    copyFeedback.value = "failed"
  }
  resetCopyFeedback()
}
function openInNewWindow(): void {
  open.value = false
  openSessionInNewWindow({
    sessionId: props.sessionId,
    ...(account?.teamId.value ? { teamId: account.teamId.value } : {}),
    ...(machineId.value ? { machineId: machineId.value } : {}),
  })
}
function confirm(): void {
  if (props.disabled || !props.context) return
  const action = dialog.value
  dialog.value = undefined
  if (action === "restore") void agents.restore(props.sessionId).catch(() => {})
  else if (action === "archive") void agents.archive(props.sessionId).catch(() => {})
}

defineExpose({ cursor, pointerReference })
</script>

<template>
  <ContextMenuRoot v-model:open="open" :modal="false">
    <ContextMenuTrigger ref="trigger" as="div" class="ui-context-trigger" @contextmenu="openMenu" @keydown="keyboardOpen"><slot :request-archive="() => choose('archive')" :pending="pending" /></ContextMenuTrigger>
    <ContextMenuPortal>
      <ContextMenuContent :as="SpringSurface" :reference="pointerReference" :aria-label="t('agent.sessionActions')" :collision-padding="8" class="ui-menu z-50 flex w-44 flex-col" loop @close-auto-focus="closeFocus" @interact-outside="dialog && $event.preventDefault()">
        <ContextMenuItem v-if="canOpenInNewWindow" as="button" type="button" class="ui-menu-item" data-session-action="open-in-new-window" @select="openInNewWindow"><ExternalLink :size="14" aria-hidden="true" />{{ t('agent.openInNewWindow') }}</ContextMenuItem>
        <ContextMenuItem v-if="workerRegistration" as="button" type="button" class="ui-menu-item" data-session-action="copy-id" @select="copyWorkerId"><Copy :size="14" aria-hidden="true" />{{ t('superAgent.copyWorkerId') }}</ContextMenuItem>
        <ContextMenuItem v-if="archiveState !== 'archived'" as="button" type="button" class="ui-menu-item" @select="togglePin"><component :is="pinned ? PinOff : Pin" :size="14" aria-hidden="true" />{{ t(pinned ? 'agent.unpin' : 'agent.pin') }}</ContextMenuItem>
        <ContextMenuItem v-if="canMarkUnread" as="button" type="button" class="ui-menu-item" :disabled="disabled || pending" @select="markUnread"><Mail :size="14" aria-hidden="true" />{{ t('agent.markUnread') }}</ContextMenuItem>
        <ContextMenuItem as="button" type="button" class="ui-menu-item" :disabled="disabled || !archiveState" @select="choose('rename')"><Pencil :size="14" aria-hidden="true" />{{ t('agent.rename') }}</ContextMenuItem>
        <ContextMenuItem v-if="archiveState === 'archived'" as="button" type="button" class="ui-menu-item" :disabled="disabled || !context" @select="choose('restore')"><ArchiveRestore :size="14" aria-hidden="true" />{{ t('agent.restore') }}</ContextMenuItem>
        <ContextMenuItem v-else as="button" type="button" class="ui-menu-item" :disabled="disabled || !archiveState || !context" @select="choose('archive')"><Archive :size="14" aria-hidden="true" />{{ t(archiveState === 'archiving' ? 'agent.retryArchive' : 'agent.archive') }}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
  <p v-if="copyFeedback" data-worker-id-feedback :role="copyFeedback === 'failed' ? 'alert' : 'status'" class="mx-2.5 my-1 text-xs" :class="copyFeedback === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted'">{{ t(copyFeedback === 'copied' ? 'superAgent.workerIdCopied' : 'superAgent.copyWorkerIdFailed') }}</p>
  <RenameSessionDialog v-if="dialog === 'rename'" :title="title" :disabled="disabled" :confirm="value => agents.rename(sessionId, value)" @close="dialog = undefined" />
  <UiDialog v-else-if="dialog === 'unread'" ref="unreadDialog" v-slot="{ close }" class="w-[24rem]" :prevent-close="pending" @close="dialog = undefined">
    <DialogTitle class="ui-dialog-title">{{ t('agent.markUnread') }}</DialogTitle>
    <p v-if="error" role="alert" class="mb-0 mt-3 text-sm text-ui-danger">{{ error }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="pending" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton variant="primary" type="button" :disabled="pending || disabled || !canMarkUnread" @click="markUnread">{{ t('agent.markUnread') }}</UiButton>
    </div>
  </UiDialog>
  <SessionConfirmDialog v-else-if="dialog" :action="dialog" :context="context" @close="dialog = undefined" @confirm="confirm" />
</template>
