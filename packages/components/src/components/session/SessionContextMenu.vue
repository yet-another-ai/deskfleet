<script setup lang="ts">
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { Archive, ArchiveRestore, ArrowUpRight, Copy, ExternalLink, Mail, Pencil, Pin, PinOff } from "@lucide/vue"
import { onLongPress, useEventListener, useTimeoutFn } from "@vueuse/core"
import { formatWorkerReference } from "@deskfleet/client/worker-reference"
import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { isActiveSessionLimitError, useActiveSessionLimit } from "../../composables/useActiveSessionLimit.ts"
import { useOpenInNewWindow } from "../../composables/useOpenInNewWindow.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { sessionCanMarkUnread } from "../../services/agent-conversation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import UiDialog from "../common/UiDialog.vue"
import RenameSessionDialog from "./RenameSessionDialog.vue"
import SessionConfirmDialog from "./SessionConfirmDialog.vue"
import SessionPeekDialog, { type SessionPeekAction } from "./SessionPeekDialog.vue"

const props = withDefaults(defineProps<{
  sessionId: string; machineId?: string; machineName?: string; title: string
  context?: "directory" | "worktree"; archiveState?: "active" | "archiving" | "archived"
  disabled?: boolean; online?: boolean; projectWorker?: boolean; peekOpen?: () => void
}>(), { online: true })

const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
const sessionLimit = useActiveSessionLimit(account)
const agents = useAgentSessionsStore()
const edits = useCatalogEditsStore()
const rename = computed(() => edits.renames.get(props.sessionId))
const operation = computed(() => edits.lifecycle.get(props.sessionId))
const acting = computed(() => !!operation.value?.pending || !!rename.value?.pending)
let disposed = false
onBeforeUnmount(() => { disposed = true })
const fleet = useFleetStore()
const layout = useLayoutStore()
const pins = usePinnedSessionsStore()
const machineId = computed(() => props.machineId ?? fleet.findSession(props.sessionId)?.machine.id ?? account?.machineId.value ?? fleet.targetId)
const workspaceMode = useWorkspaceAgentMode()
const workerRegistration = computed(() => {
  if (!workspaceMode.value || !props.projectWorker || props.archiveState !== "active" || !props.machineId) return
  const target = client.target
  if (target?.teamId) return target.id === props.machineId && (!account || account.teamId.value === target.teamId) ? { teamId: target.teamId, machineId: target.id } : undefined
  const registration = account?.machines.value.find(machine => machine.id === props.machineId && machine.teamId === account.teamId.value)
  return registration ? { teamId: registration.teamId, machineId: registration.id } : undefined
})
const copyFeedback = ref<"copied" | "failed">()
const { start: resetCopyFeedback, stop: cancelCopyReset } = useTimeoutFn(() => { copyFeedback.value = undefined }, 2200, { immediate: false })
const newWindow = useOpenInNewWindow()
const canOpenInNewWindow = computed(() =>
  !layout.shellScope.chromeless && newWindow.canOpen({
    mode: "chromeless",
    path: `/sessions/${encodeURIComponent(props.sessionId)}`,
  }),
)
const pinned = computed(() => pins.isPinned(machineId.value, props.sessionId))
const canMarkUnread = computed(() => sessionCanMarkUnread(agents.sessions[props.sessionId]))
const menu = useTemplateRef<InstanceType<typeof UiContextMenu>>("menu")
const peekTrigger = useTemplateRef<HTMLElement>("peekTrigger")
const dialog = ref<"rename" | "archive" | "restore" | "unread">()
const restoreLimitBlocked = ref(false)
const unreadDialog = useTemplateRef<InstanceType<typeof UiDialog>>("unreadDialog")
const pending = ref(false)
const error = ref<string>()
const peeking = ref(false)
const peekOpeningPointerId = ref<number | null>(null)
let suppressClickUntil = 0
let peekPressCancelled = false

let choice = 0
watch([() => props.sessionId, machineId, () => account?.teamId.value, () => props.archiveState], () => {
  choice++
  dialog.value = undefined
})
function beginChoice() {
  const owner = ++choice
  return edits.beginIntent(() => !disposed && owner === choice)
}
async function choose(action: "rename" | "archive" | "restore"): Promise<void> {
  if (props.disabled || operation.value?.pending || (action !== "rename" && (!props.context || acting.value))) return
  const current = beginChoice()
  const id = props.sessionId
  error.value = undefined
  restoreLimitBlocked.value = false
  if (action === "restore") {
    try {
      const blocked = await sessionLimit.isReached()
      if (!current() || props.sessionId !== id || props.disabled || acting.value) return
      restoreLimitBlocked.value = blocked
    } catch (reason) {
      if (current()) edits.lifecycle.set(id, { draft: action, pending: false, error: String(reason) })
      return
    }
  }
  dialog.value = action
}
async function markUnread(): Promise<void> {
  if (pending.value || props.disabled || !canMarkUnread.value) return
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
    await navigator.clipboard.writeText(formatWorkerReference({ ...registration, sessionId: props.sessionId }))
    copyFeedback.value = "copied"
  } catch { copyFeedback.value = "failed" }
  resetCopyFeedback()
}
function openInNewWindow(): void {
  newWindow.openRoute(
    { name: "session", params: { sessionId: props.sessionId } },
    { mode: "chromeless", ...(machineId.value ? { machineId: machineId.value } : {}) },
  )
}
async function confirmLifecycle(): Promise<void> {
  const action = dialog.value
  dialog.value = undefined
  if (props.disabled || !props.context || acting.value || (action !== "restore" && action !== "archive")) return
  const id = props.sessionId
  const current = beginChoice()
  try {
    await edits.submit(edits.lifecycle, id, action, () => agents[action](id))
  } catch (reason) {
    if (current() && props.sessionId === id && isActiveSessionLimitError(reason)) {
      edits.lifecycle.delete(id)
      restoreLimitBlocked.value = true
      dialog.value = "restore"
    }
  }
}

const menuActions = computed<SessionPeekAction[]>(() => {
  const items: SessionPeekAction[] = []
  if (canOpenInNewWindow.value) items.push({ id: "open-in-new-window", icon: ExternalLink, label: t("agent.openInNewWindow"), run: openInNewWindow })
  if (workerRegistration.value) items.push({ id: "copy-id", icon: Copy, label: t("superAgent.copyWorkerId"), run: copyWorkerId })
  if (props.archiveState !== "archived") items.push({ id: "pin", icon: pinned.value ? PinOff : Pin, label: t(pinned.value ? "agent.unpin" : "agent.pin"), run: togglePin })
  if (canMarkUnread.value) items.push({ id: "mark-unread", icon: Mail, label: t("agent.markUnread"), disabled: props.disabled || pending.value, opensDialog: true, run: markUnread })
  items.push({ id: "rename", icon: Pencil, label: t("agent.rename"), disabled: props.disabled || operation.value?.pending || !props.archiveState, opensDialog: true, run: () => choose("rename") })
  if (props.archiveState === "archived") items.push({ id: "restore", icon: ArchiveRestore, label: t("agent.restore"), disabled: props.disabled || acting.value || !props.context, opensDialog: true, run: () => choose("restore") })
  else items.push({ id: "archive", icon: Archive, tone: "danger", label: t(props.archiveState === "archiving" ? "agent.retryArchive" : "agent.archive"), disabled: props.disabled || acting.value || !props.archiveState || !props.context, opensDialog: true, run: () => choose("archive") })
  return items
})
const peekActions = computed<SessionPeekAction[]>(() => [
  ...(props.peekOpen ? [{ id: "open", icon: ArrowUpRight, tone: "accent" as const, label: t("agent.peek.openSession"), run: () => props.peekOpen?.() }] : []),
  ...menuActions.value,
])

function cancelPeekPress(): void {
  peekPressCancelled = true
}
useEventListener(peekTrigger, "pointerdown", () => { peekPressCancelled = false })
useEventListener(peekTrigger, ["dragstart", "pointercancel"], cancelPeekPress)
useEventListener(window, "scroll", cancelPeekPress, { capture: true, passive: true })

onLongPress(peekTrigger, event => {
  if (peekPressCancelled || !props.peekOpen) return
  if (event.pointerType !== "touch" && event.pointerType !== "pen") return
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  if (event.target instanceof Element && event.target.closest("[data-peek-ignore]")) return
  suppressClickUntil = performance.now() + 800
  window.getSelection()?.removeAllRanges()
  client.haptic?.("activate")
  peekOpeningPointerId.value = event.pointerId
  peeking.value = true
}, { delay: 450, distanceThreshold: 10 })

function swallowAfterPeek(event: MouseEvent, includeOpen = false): void {
  if (performance.now() <= suppressClickUntil || (includeOpen && peeking.value)) {
    if (!includeOpen) suppressClickUntil = 0
    event.preventDefault()
    event.stopPropagation()
  }
}

defineExpose({ cursor: computed(() => menu.value?.cursor), pointerReference: computed(() => menu.value?.pointerReference ?? null) })
</script>

<template>
  <UiContextMenu ref="menu" :label="t('agent.sessionActions')" menu-class="w-44" :touch-long-press="!peekOpen" :prevent-outside-dismiss="!!dialog">
    <div v-if="peekOpen" ref="peekTrigger" class="ui-context-trigger w-full select-none [-webkit-user-select:none]" data-session-peek-trigger @click.capture="swallowAfterPeek($event)" @contextmenu.capture="swallowAfterPeek($event, true)">
      <slot :request-archive="() => choose('archive')" :pending="pending || acting" />
    </div>
    <slot v-else :request-archive="() => choose('archive')" :pending="pending || acting" />
    <template #menu>
      <UiMenuItem v-for="item in menuActions" :key="item.id" :icon="item.icon" :disabled="item.disabled" :opens-dialog="item.opensDialog" :data-session-action="item.id" @select="item.run()">{{ item.label }}</UiMenuItem>
    </template>
  </UiContextMenu>
  <SessionPeekDialog v-if="peeking" :session-id="sessionId" :machine-id="machineId" :machine-name="machineName ?? machineId" :title="title" :context="context" :online="online" :actions="peekActions" :opening-pointer-id="peekOpeningPointerId" @close="peeking = false; peekOpeningPointerId = null" />
  <p v-if="copyFeedback" data-worker-id-feedback :role="copyFeedback === 'failed' ? 'alert' : 'status'" class="mx-2.5 my-1 text-xs" :class="copyFeedback === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted'">{{ t(copyFeedback === 'copied' ? 'superAgent.workerIdCopied' : 'superAgent.copyWorkerIdFailed') }}</p>
  <p v-if="!dialog && rename?.error" role="alert" class="mx-2.5 my-1 text-xs text-ui-danger">
    {{ rename.error }} <button type="button" :disabled="disabled" @click="choose('rename')">{{ t('folderPicker.retry') }}</button>
  </p>
  <p v-if="!dialog && operation?.error" role="alert" class="mx-2.5 my-1 text-xs text-ui-danger">
    {{ operation.error }} <button v-if="operation.draft !== 'delete'" type="button" :disabled="disabled" @click="choose(operation.draft)">{{ t('folderPicker.retry') }}</button>
  </p>
  <RenameSessionDialog v-if="dialog === 'rename'" :session-id="sessionId" :title="title" :disabled="disabled || operation?.pending" :confirm="value => agents.rename(sessionId, value)" @close="dialog = undefined" />
  <UiDialog v-else-if="dialog === 'unread'" ref="unreadDialog" v-slot="{ close }" class="w-[24rem]" :prevent-close="pending" @close="dialog = undefined">
    <DialogTitle class="ui-dialog-title">{{ t('agent.markUnread') }}</DialogTitle>
    <p v-if="error" role="alert" class="mb-0 mt-3 text-sm text-ui-danger">{{ error }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="pending" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton variant="primary" type="button" :disabled="pending || disabled || !canMarkUnread" @click="markUnread">{{ t('agent.markUnread') }}</UiButton>
    </div>
  </UiDialog>
  <SessionConfirmDialog v-else-if="dialog" :action="dialog" :context="context" :limit-blocked="restoreLimitBlocked" @close="dialog = undefined" @confirm="confirmLifecycle" />
</template>
