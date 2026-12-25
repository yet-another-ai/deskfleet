<script setup lang="ts">
import { vNavigationMotion } from "../directives/navigation-motion.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { Archive, ArchiveRestore, RefreshCw, Trash2 } from "@lucide/vue"
import { useAsyncState } from "@vueuse/core"
import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, useRouter } from "vue-router"
import { useAccountSession } from "../composables/account-session-context.ts"
import { isActiveSessionLimitError, useActiveSessionLimit } from "../composables/useActiveSessionLimit.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import MachineTabs from "../components/account/MachineTabs.vue"
import PaneHeader from "../components/chrome/PaneHeader.vue"
import HoldButton from "../components/common/HoldButton.vue"
import ErrorNotice from "../components/common/ErrorNotice.vue"
import UiButton from "../components/common/UiButton.vue"
import UiDialog from "../components/common/UiDialog.vue"
import UiScrollArea from "../components/common/UiScrollArea.vue"
import SessionContextMenu from "../components/session/SessionContextMenu.vue"
import SessionLimitDialog from "../components/session/SessionLimitDialog.vue"

const { t } = useI18n()
const sessionLimit = useActiveSessionLimit(useAccountSession())
const motion = useNavigationMotion()
const router = useRouter()
const sessionLabel = useSessionLabel()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const confirmingId = ref<string>()
const confirmingAction = ref<"restore" | "delete">("restore")
const restoreError = shallowRef<unknown>()
const limitBlocked = ref(false)
const busy = ref(false)
let disposed = false
onBeforeUnmount(() => { disposed = true })

const archived = computed(() => Object.values(agents.sessions)
  .filter(session => session.archiveState === "archived")
  .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  .map(session => {
    const location = fleet.findSession(session.id)
    return {
      session,
      title: sessionLabel(session),
      machine: location?.machine,
      workspace: location?.workspace,
      online: location?.machine.online ?? fleet.localDesktopTarget.online,
    }
  }))
const confirming = computed(() => archived.value.find(item => item.session.id === confirmingId.value))
const limitReached = computed(() => limitBlocked.value || isActiveSessionLimitError(restoreError.value))
const { isLoading, error: loadError, executeImmediate: refresh } = useAsyncState(async () => {
  agents.error = null
  agents.relayDeniedReason = undefined
  await agents.refresh()
  if (agents.error) throw Object.assign(new Error(agents.error), { relayDeniedReason: agents.relayDeniedReason })
}, undefined, { onError: () => {} }) // Load failures are shown below with a retry action.

async function requestAction(sessionId: string, action: "restore" | "delete"): Promise<void> {
  if (busy.value) return
  restoreError.value = undefined
  limitBlocked.value = false
  if (action === "restore") {
    busy.value = true
    try {
      limitBlocked.value = await sessionLimit.isReached()
    } finally {
      busy.value = false
    }
    if (disposed) return
  }
  confirmingAction.value = action
  confirmingId.value = sessionId
}
async function confirmAction(): Promise<void> {
  const item = confirming.value
  if (!item || !item.online || busy.value) return
  busy.value = true
  restoreError.value = undefined
  try {
    if (confirmingAction.value === "delete") {
      await agents.remove(item.session.id)
      confirmingId.value = undefined
    } else {
      await agents.restore(item.session.id)
      confirmingId.value = undefined
      if (!disposed) await router.push({ name: "session", params: { sessionId: item.session.id } })
    }
  } catch (reason) {
    restoreError.value = reason
  } finally { busy.value = false }
}
</script>

<template>
  <PaneHeader>{{ t('archivedSessions.title') }}</PaneHeader>
  <UiScrollArea class="min-h-0 flex-1" viewport-class="px-5 pb-10 pt-6 lg:px-8">
    <div v-navigation-motion="motion" class="mx-auto flex max-w-4xl flex-col gap-5">
      <div class="flex flex-wrap items-end justify-between gap-4">
        <div class="min-w-0">
          <h1 class="ui-page-title">{{ t('archivedSessions.title') }}</h1>
          <p class="m-0 mt-1 text-sm text-ui-text-muted">{{ t('archivedSessions.description') }}</p>
        </div>
        <UiButton type="button" class="px-2" :aria-label="t('catalog.refresh')" :title="t('catalog.refresh')" :disabled="isLoading || busy" @click="refresh()"><RefreshCw :size="14" aria-hidden="true" /></UiButton>
      </div>
      <MachineTabs :label="t('archivedSessions.machine')" :disabled="busy" />
      <ErrorNotice v-if="loadError" :error="loadError">
        <UiButton type="button" :disabled="isLoading" @click="refresh()">{{ t('folderPicker.retry') }}</UiButton>
      </ErrorNotice>
      <p v-if="isLoading && !archived.length" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t('archivedSessions.loading') }}</p>
      <div v-else-if="!archived.length && !loadError" class="ui-empty">
        <Archive :size="25" class="mb-2 text-ui-text-muted" aria-hidden="true" />
        <p class="m-0 text-sm font-medium">{{ t('archivedSessions.empty') }}</p>
        <p class="m-0 max-w-sm text-[13px] leading-5 text-ui-text-muted">{{ t('archivedSessions.emptyDescription') }}</p>
      </div>
      <ul v-else-if="archived.length" class="ui-card m-0 list-none p-0" :aria-label="t('archivedSessions.title')">
        <li v-for="(item, index) in archived" :key="item.session.id" class="px-4 py-3 ui-motion hover:bg-ui-hover" :class="index > 0 && 'border-t border-ui-border'" :data-archived-session="item.session.id">
          <SessionContextMenu :machine-id="item.machine?.id" :session-id="item.session.id" :title="item.session.title" :context="item.session.context" :archive-state="item.session.archiveState" :disabled="!item.online || busy">
            <div class="flex items-center gap-3">
              <RouterLink :to="{ name: 'session', params: { sessionId: item.session.id } }" class="min-w-0 flex-1 rounded-md text-inherit no-underline ui-motion" :aria-label="t('archivedSessions.openLabel', { title: item.title })">
                <span class="block truncate text-sm">{{ item.title }}</span>
                <span v-if="item.machine" class="block truncate text-[13px] text-ui-text-muted">{{ item.workspace ? t('archivedSessions.location', { machine: item.machine.name, workspace: item.workspace.name }) : item.machine.name }}</span>
              </RouterLink>
              <span v-if="!item.online" class="ui-badge shrink-0 rounded-full font-normal">{{ t('machine.offline') }}</span>
              <UiButton variant="ghost" size="icon" :label="t('archivedSessions.restoreLabel', { title: item.title })" :disabled="!item.online || busy" :data-restore-session="item.session.id" @click="requestAction(item.session.id, 'restore')"><ArchiveRestore :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
              <UiButton variant="ghost" size="icon" :label="t('archivedSessions.deleteLabel', { title: item.title })" :disabled="!item.online || busy" :data-delete-session="item.session.id" @click="requestAction(item.session.id, 'delete')"><Trash2 :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
            </div>
          </SessionContextMenu>
        </li>
      </ul>
    </div>
  </UiScrollArea>
  <SessionLimitDialog v-if="confirming && limitReached" @close="confirmingId = undefined" />
  <UiDialog v-else-if="confirming" v-slot="{ close }" class="w-[24rem]" :prevent-close="busy" @close="confirmingId = undefined">
    <DialogTitle class="ui-dialog-title">{{ t(confirmingAction === 'delete' ? 'agent.delete' : 'agent.restore') }}</DialogTitle>
    <p class="m-0 text-sm leading-relaxed">{{ t(confirmingAction === 'delete' ? (confirming.session.context === 'directory' ? 'agent.deleteDirectoryQuestion' : 'agent.deleteQuestion') : (confirming.session.context === 'worktree' ? 'agent.restoreWorktreeQuestion' : 'agent.restoreQuestion')) }}</p>
    <ErrorNotice v-if="restoreError" :error="restoreError" class="mt-3" />
    <div class="ui-dialog-actions">
      <UiButton type="button" :disabled="busy" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <HoldButton v-if="confirmingAction === 'delete'" variant="danger" :text="t('agent.delete')" :hold-label="t('agent.holdToConfirm')" :disabled="busy || !confirming.online" data-confirm-delete @confirm="confirmAction" />
      <UiButton v-else variant="primary" type="button" :disabled="busy || !confirming.online" data-confirm-restore @click="confirmAction">{{ t('agent.restore') }}</UiButton>
    </div>
  </UiDialog>
</template>
