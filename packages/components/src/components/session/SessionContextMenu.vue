<script setup lang="ts">
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { Archive, ArchiveRestore, Copy, ExternalLink, Mail, Pencil, Pin, PinOff } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import { formatWorkerReference } from "@deskfleet/client/worker-reference"
import { DialogTitle } from "reka-ui"
import { computed, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { canOpenSessionInNewWindow, openSessionInNewWindow } from "@deskfleet/client/session-window"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useActiveSessionLimit } from "../../composables/useActiveSessionLimit.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { sessionCanMarkUnread } from "../../services/agent-conversation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import UiDialog from "../common/UiDialog.vue"
import RenameSessionDialog from "./RenameSessionDialog.vue"
import SessionConfirmDialog from "./SessionConfirmDialog.vue"

const props = defineProps<{ sessionId: string; machineId?: string; title: string; context?: "directory" | "worktree"; archiveState?: "active" | "archiving" | "archived"; disabled?: boolean; projectWorker?: boolean }>()
const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
const sessionLimit = useActiveSessionLimit(account)
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const layout = useLayoutStore()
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
const canOpenInNewWindow = computed(() => !layout.standaloneSession && canOpenSessionInNewWindow(client))
const pinned = computed(() => pins.isPinned(machineId.value, props.sessionId))
const canMarkUnread = computed(() => sessionCanMarkUnread(agents.sessions[props.sessionId]))
const menu = useTemplateRef<InstanceType<typeof UiContextMenu>>("menu")
const dialog = ref<"rename" | "archive" | "restore" | "unread">()
const restoreLimitBlocked = ref(false)
const unreadDialog = useTemplateRef<InstanceType<typeof UiDialog>>("unreadDialog")
const pending = ref(false)
const error = ref<string>()

async function choose(action: "rename" | "archive" | "restore"): Promise<void> {
  if (action !== "rename" && !props.context) return
  // Capture a durable row as the dialog's focus target before the menu unmounts.
  menu.value?.focusTrigger()
  error.value = undefined
  restoreLimitBlocked.value = false
  if (action === "restore") restoreLimitBlocked.value = await sessionLimit.isReached()
  dialog.value = action
}
async function markUnread(): Promise<void> {
  if (pending.value || props.disabled || !canMarkUnread.value) return
  menu.value?.focusTrigger()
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
  if (pinned.value) pins.unpin(machineId.value, props.sessionId)
  else pins.pin(machineId.value, props.sessionId, props.title)
}
async function copyWorkerId(): Promise<void> {
  const registration = workerRegistration.value
  if (!registration) return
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
  openSessionInNewWindow({
    sessionId: props.sessionId,
    ...(account?.teamId.value ? { teamId: account.teamId.value } : {}),
    ...(machineId.value ? { machineId: machineId.value } : {}),
  }, client)
}
function confirmArchive(): void {
  if (props.disabled || !props.context) return
  dialog.value = undefined
  void agents.archive(props.sessionId).catch(error => console.warn("[deskfleet] archive session failed:", error))
}
async function confirmRestore(): Promise<void> {
  if (props.disabled || !props.context) return
  await agents.restore(props.sessionId)
}

defineExpose({ cursor: computed(() => menu.value?.cursor), pointerReference: computed(() => menu.value?.pointerReference ?? null) })
</script>

<template>
  <UiContextMenu ref="menu" :label="t('agent.sessionActions')" menu-class="w-44" :prevent-outside-dismiss="!!dialog">
    <slot :request-archive="() => choose('archive')" :pending="pending" />
    <template #menu>
      <UiMenuItem v-if="canOpenInNewWindow" :icon="ExternalLink" data-session-action="open-in-new-window" @select="openInNewWindow">{{ t("agent.openInNewWindow") }}</UiMenuItem>
      <UiMenuItem v-if="workerRegistration" :icon="Copy" data-session-action="copy-id" @select="copyWorkerId">{{ t("superAgent.copyWorkerId") }}</UiMenuItem>
      <UiMenuItem v-if="archiveState !== 'archived'" :icon="pinned ? PinOff : Pin" @select="togglePin">{{ t(pinned ? "agent.unpin" : "agent.pin") }}</UiMenuItem>
      <UiMenuItem v-if="canMarkUnread" :icon="Mail" :disabled="disabled || pending" @select="markUnread">{{ t("agent.markUnread") }}</UiMenuItem>
      <UiMenuItem :icon="Pencil" :disabled="disabled || !archiveState" @select="choose('rename')">{{ t("agent.rename") }}</UiMenuItem>
      <UiMenuItem v-if="archiveState === 'archived'" :icon="ArchiveRestore" :disabled="disabled || !context" @select="choose('restore')">{{ t("agent.restore") }}</UiMenuItem>
      <UiMenuItem v-else :icon="Archive" :disabled="disabled || !archiveState || !context" @select="choose('archive')">{{ t(archiveState === "archiving" ? "agent.retryArchive" : "agent.archive") }}</UiMenuItem>
    </template>
  </UiContextMenu>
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
  <SessionConfirmDialog v-else-if="dialog === 'restore'" action="restore" :context="context" :execute="confirmRestore" :limit-blocked="restoreLimitBlocked" @close="dialog = undefined" />
  <SessionConfirmDialog v-else-if="dialog" :action="dialog" :context="context" @close="dialog = undefined" @confirm="confirmArchive" />
</template>
