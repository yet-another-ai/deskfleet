<script setup lang="ts">
import { vNavigationMotion } from "../directives/navigation-motion.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { Archive, ArchiveRestore, Cloud, RefreshCw, Trash2 } from "@lucide/vue"
import { useVirtualizer } from "@tanstack/vue-virtual"
import { useAsyncState } from "@vueuse/core"
import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, type ComponentPublicInstance } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, useRouter } from "vue-router"
import type { SuperAgentSession } from "@deskfleet/client/super-agent"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import { useAccountSession } from "../composables/account-session-context.ts"
import { isActiveSessionLimitError, useActiveSessionLimit } from "../composables/useActiveSessionLimit.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import {
  removeSharedSuperAgentSession,
  setSharedSuperAgentSessions,
  superAgentSessionKey,
  upsertSharedSuperAgentSession,
} from "../composables/useSuperAgentSessionsList.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useCatalogEditsStore } from "../stores/catalog-edits.ts"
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
const account = useAccountSession()
const sessionLimit = useActiveSessionLimit(account)
const edits = useCatalogEditsStore()
const motion = useNavigationMotion()
const router = useRouter()
const sessionLabel = useSessionLabel()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const confirmingId = ref<string>()
const confirmingAction = ref<"restore" | "delete">("restore")
const confirmingKind = ref<"machine" | "super-agent">("machine")
const limitBlocked = ref(false)
const hostedArchived = shallowRef<SuperAgentSession[]>([])
const hostedError = shallowRef<unknown>()
const hostedPending = ref(new Set<string>())
const area = useTemplateRef<InstanceType<typeof UiScrollArea>>("area")
const checking = ref(new Set<string>())
let disposed = false
onBeforeUnmount(() => { disposed = true })

const sharedScope = computed(() => JSON.stringify([
  account?.account.value.serverUrl,
  account?.account.value.user?.id,
  account?.teamId.value,
]))
const canLoadHosted = computed(() => !!account?.teamId.value && account.superAgentEnabled.value !== false)

const archived = computed(() => Object.values(agents.sessions)
  .filter(session => session.archiveState === "archived")
  .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)))
const windowed = computed(() => archived.value.length > 64)
const rows = useVirtualizer<HTMLElement, HTMLLIElement>(computed(() => {
  const sessions = archived.value
  return {
    enabled: windowed.value,
    count: sessions.length,
    getItemKey: (index: number) => sessions[index]!.id,
    estimateSize: () => 68,
    getScrollElement: () => area.value?.viewportElement ?? null,
    overscan: 10,
  }
}))
function measure(element: Element | ComponentPublicInstance | null): void {
  if (windowed.value && (element === null || element instanceof HTMLLIElement)) rows.value.measureElement(element)
}
function busy(id: string): boolean {
  return checking.value.has(id) || !!edits.lifecycle.get(id)?.pending || !!edits.renames.get(id)?.pending
}
function summary(session: typeof archived.value[number]) {
  const location = fleet.findSession(session.id)
  return {
    session,
    title: edits.pendingTitle(session.id) || sessionLabel(session),
    machine: location?.machine,
    workspace: location?.workspace,
    online: location?.machine.online ?? fleet.localDesktopTarget.online,
    pending: busy(session.id),
  }
}
const visible = computed(() => {
  const all = archived.value
  const range = rows.value.getVirtualItems()
  const first = range[0]
  const last = range.at(-1)
  const start = first?.index ?? 0
  const end = last ? last.index + 1 : 64
  return {
    items: all.slice(start, end).map((session, i) => ({ ...summary(session), index: start + i })),
    style: windowed.value && first && last
      ? { paddingTop: first.start + "px", paddingBottom: (rows.value.getTotalSize() - last.end) + "px" }
      : undefined,
  }
})
const confirming = computed(() => {
  if (confirmingKind.value === "super-agent") {
    const session = confirmingId.value && hostedArchived.value.find(item => item.sessionId === confirmingId.value)
    return session ? {
      kind: "super-agent" as const,
      session,
      title: session.title || t("superAgent.untitled"),
      pending: hostedPending.value.has(session.sessionId),
      online: true,
    } : undefined
  }
  const session = confirmingId.value && agents.sessions[confirmingId.value]
  return session && session.archiveState === "archived"
    ? { kind: "machine" as const, ...summary(session) }
    : undefined
})
const empty = computed(() => !archived.value.length && !hostedArchived.value.length)

const { isLoading, error: loadError, executeImmediate: refresh } = useAsyncState(async () => {
  agents.error = null
  agents.relayDeniedReason = undefined
  hostedError.value = undefined
  const teamId = account?.teamId.value
  const loadHosted = canLoadHosted.value && !!teamId && !!account
  const hosted = loadHosted
    ? withCentralRequestTrigger(account.central, "background").superAgentSessions(teamId)
      .then(list => {
        if (disposed || account.teamId.value !== teamId) return
        setSharedSuperAgentSessions(sharedScope.value, list)
        hostedArchived.value = list
          .filter(session => session.archived && (session.engine ?? "hosted") === "hosted")
          .sort((left, right) => right.lastActiveAt - left.lastActiveAt)
      })
      .catch(reason => {
        if (!disposed && account.teamId.value === teamId) hostedError.value = reason
      })
    : Promise.resolve().then(() => { hostedArchived.value = [] })
  await Promise.all([agents.refresh(), hosted])
  if (agents.error) throw Object.assign(new Error(agents.error), { relayDeniedReason: agents.relayDeniedReason })
}, undefined, { onError: () => {} }) // Load failures are shown below with a retry action.

function beginIntent() {
  const current = edits.beginIntent()
  const route = router.currentRoute.value
  const machine = account?.machineId.value
  const team = account?.teamId.value
  return () => current() && !disposed && route === router.currentRoute.value
    && account?.machineId.value === machine && account?.teamId.value === team
}

async function requestAction(id: string, action: "restore" | "delete"): Promise<void> {
  if (busy(id)) return
  const current = beginIntent()
  limitBlocked.value = false
  edits.lifecycle.delete(id)
  if (action === "restore") {
    checking.value.add(id)
    try {
      const blocked = await sessionLimit.isReached()
      if (!current()) return
      limitBlocked.value = blocked
    } catch (reason) {
      if (current()) edits.lifecycle.set(id, { draft: action, pending: false, error: String(reason) })
      return
    } finally { checking.value.delete(id) }
  }
  confirmingKind.value = "machine"
  confirmingAction.value = action
  confirmingId.value = id
}

async function confirmAction(): Promise<void> {
  const item = confirming.value
  if (!item || item.kind !== "machine" || !item.online || item.pending) return
  const id = item.session.id
  const action = confirmingAction.value
  const current = beginIntent()
  confirmingId.value = undefined
  try {
    await edits.submit(edits.lifecycle, id, action, () => action === "delete" ? agents.remove(id) : agents.restore(id))
  } catch (reason) {
    if (current() && isActiveSessionLimitError(reason)) {
      edits.lifecycle.delete(id)
      limitBlocked.value = true
      confirmingId.value = id
    }
    return
  }
  if (current() && action === "restore") await router.push({ name: "session", params: { sessionId: id } })
}

function requestHostedAction(session: SuperAgentSession, action: "restore" | "delete"): void {
  if (hostedPending.value.has(session.sessionId)) return
  limitBlocked.value = false
  confirmingKind.value = "super-agent"
  confirmingAction.value = action
  confirmingId.value = session.sessionId
}

async function confirmHostedAction(): Promise<void> {
  const item = confirming.value
  if (!item || item.kind !== "super-agent" || item.pending || !account?.teamId.value) return
  const teamId = account.teamId.value
  const session = item.session
  const action = confirmingAction.value
  const current = beginIntent()
  confirmingId.value = undefined
  hostedPending.value = new Set(hostedPending.value).add(session.sessionId)
  try {
    const user = withCentralRequestTrigger(account.central, "user")
    if (action === "restore") await user.restoreSuperAgentSession(teamId, session.sessionId)
    else await user.deleteSuperAgentSession(teamId, session.sessionId)
    if (!current()) return
    if (action === "delete") {
      hostedArchived.value = hostedArchived.value.filter(row => row.sessionId !== session.sessionId)
      removeSharedSuperAgentSession(sharedScope.value, superAgentSessionKey(session))
      return
    }
    const restored = { ...session, archived: false }
    hostedArchived.value = hostedArchived.value.filter(row => row.sessionId !== session.sessionId)
    upsertSharedSuperAgentSession(sharedScope.value, restored)
    await router.push({ name: "super-agent", query: { session: superAgentSessionKey(restored) } })
  } catch (reason) {
    if (current()) hostedError.value = reason
  } finally {
    const next = new Set(hostedPending.value)
    next.delete(session.sessionId)
    hostedPending.value = next
  }
}
</script>

<template>
  <PaneHeader>{{ t('archivedSessions.title') }}</PaneHeader>
  <UiScrollArea ref="area" class="min-h-0 flex-1" viewport-class="px-5 pb-10 pt-6 lg:px-8">
    <div v-navigation-motion="motion" class="mx-auto flex max-w-4xl flex-col gap-5">
      <div class="flex flex-wrap items-end justify-between gap-4">
        <div class="min-w-0">
          <h1 class="ui-page-title">{{ t('archivedSessions.title') }}</h1>
          <p class="m-0 mt-1 text-sm text-ui-text-muted">{{ t('archivedSessions.description') }}</p>
        </div>
        <UiButton type="button" class="px-2" :aria-label="t('catalog.refresh')" :title="t('catalog.refresh')" :disabled="isLoading" @click="refresh()"><RefreshCw :size="14" aria-hidden="true" /></UiButton>
      </div>
      <MachineTabs :label="t('archivedSessions.machine')" />
      <ErrorNotice v-if="loadError" :error="loadError">
        <UiButton type="button" :disabled="isLoading" @click="refresh()">{{ t('folderPicker.retry') }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-else-if="hostedError" :error="hostedError" :title="t('superAgent.listError')">
        <UiButton type="button" :disabled="isLoading" @click="refresh()">{{ t('folderPicker.retry') }}</UiButton>
      </ErrorNotice>
      <p v-if="isLoading && empty" role="status" class="m-0 py-6 text-sm text-ui-text-muted">{{ t('archivedSessions.loading') }}</p>
      <div v-else-if="empty && !loadError && !hostedError" class="ui-empty">
        <Archive :size="25" class="mb-2 text-ui-text-muted" aria-hidden="true" />
        <p class="m-0 text-sm font-medium">{{ t('archivedSessions.empty') }}</p>
        <p class="m-0 max-w-sm text-[13px] leading-5 text-ui-text-muted">{{ t('archivedSessions.emptyDescription') }}</p>
      </div>
      <template v-else>
        <section v-if="hostedArchived.length" class="flex flex-col gap-2" :aria-label="t('superAgent.title')">
          <h2 class="m-0 text-sm font-medium text-ui-text-muted">{{ t('superAgent.title') }}</h2>
          <ul class="ui-card m-0 list-none p-0">
            <li
              v-for="(session, index) in hostedArchived"
              :key="superAgentSessionKey(session)"
              class="px-4 py-3 ui-motion hover:bg-ui-hover"
              :class="index > 0 && 'border-t border-ui-border'"
              :aria-busy="hostedPending.has(session.sessionId)"
              :data-archived-session="superAgentSessionKey(session)"
              data-archived-kind="super-agent"
            >
              <div class="flex items-center gap-3">
                <RouterLink
                  :to="{ name: 'super-agent', query: { session: superAgentSessionKey(session) } }"
                  class="min-w-0 flex-1 rounded-md text-inherit no-underline ui-motion"
                  :aria-label="t('archivedSessions.openLabel', { title: session.title || t('superAgent.untitled') })"
                >
                  <span class="block truncate text-sm">{{ session.title || t('superAgent.untitled') }}</span>
                  <span class="flex items-center gap-1 truncate text-[13px] text-ui-text-muted">
                    <Cloud :size="12" aria-hidden="true" />{{ t('superAgent.cloudBadge') }}
                  </span>
                </RouterLink>
                <UiButton
                  variant="ghost"
                  size="icon"
                  :label="t('archivedSessions.restoreLabel', { title: session.title || t('superAgent.untitled') })"
                  :disabled="hostedPending.has(session.sessionId)"
                  :data-restore-session="superAgentSessionKey(session)"
                  @click="requestHostedAction(session, 'restore')"
                >
                  <ArchiveRestore :size="16" :stroke-width="1.75" aria-hidden="true" />
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="icon"
                  :label="t('archivedSessions.deleteLabel', { title: session.title || t('superAgent.untitled') })"
                  :disabled="hostedPending.has(session.sessionId)"
                  :data-delete-session="superAgentSessionKey(session)"
                  @click="requestHostedAction(session, 'delete')"
                >
                  <Trash2 :size="16" :stroke-width="1.75" aria-hidden="true" />
                </UiButton>
              </div>
            </li>
          </ul>
        </section>
        <ul v-if="archived.length" :style="visible.style" class="ui-card m-0 list-none p-0" :aria-label="t('archivedSessions.title')">
          <li v-for="item in visible.items" :ref="measure" :aria-busy="item.pending" :aria-setsize="archived.length" :aria-posinset="item.index + 1" :data-index="item.index" :key="item.session.id" class="px-4 py-3 ui-motion hover:bg-ui-hover" :class="item.index > 0 && 'border-t border-ui-border'" :data-archived-session="item.session.id">
            <SessionContextMenu :machine-id="item.machine?.id" :session-id="item.session.id" :title="item.session.title" :context="item.session.context" :archive-state="item.session.archiveState" :disabled="!item.online || item.pending">
              <div class="flex items-center gap-3">
                <RouterLink :to="{ name: 'session', params: { sessionId: item.session.id } }" class="min-w-0 flex-1 rounded-md text-inherit no-underline ui-motion" :aria-label="t('archivedSessions.openLabel', { title: item.title })">
                  <span class="block truncate text-sm">{{ item.title }}</span>
                  <span v-if="item.machine" class="block truncate text-[13px] text-ui-text-muted">{{ item.workspace ? t('archivedSessions.location', { machine: item.machine.name, workspace: item.workspace.name }) : item.machine.name }}</span>
                </RouterLink>
                <span v-if="!item.online" class="ui-badge shrink-0 rounded-full font-normal">{{ t('machine.offline') }}</span>
                <UiButton variant="ghost" size="icon" :label="t('archivedSessions.restoreLabel', { title: item.title })" :disabled="!item.online || item.pending" :data-restore-session="item.session.id" @click="requestAction(item.session.id, 'restore')"><ArchiveRestore :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
                <UiButton variant="ghost" size="icon" :label="t('archivedSessions.deleteLabel', { title: item.title })" :disabled="!item.online || item.pending" :data-delete-session="item.session.id" @click="requestAction(item.session.id, 'delete')"><Trash2 :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
              </div>
            </SessionContextMenu>
          </li>
        </ul>
      </template>
    </div>
  </UiScrollArea>
  <SessionLimitDialog v-if="confirming?.kind === 'machine' && limitBlocked" @close="confirmingId = undefined" />
  <UiDialog v-else-if="confirming?.kind === 'machine'" v-slot="{ close }" class="w-[24rem]" @close="confirmingId = undefined">
    <DialogTitle class="ui-dialog-title">{{ t(confirmingAction === 'delete' ? 'agent.delete' : 'agent.restore') }}</DialogTitle>
    <p class="m-0 text-sm leading-relaxed">{{ t(confirmingAction === 'delete' ? (confirming.session.context === 'directory' ? 'agent.deleteDirectoryQuestion' : 'agent.deleteQuestion') : (confirming.session.context === 'worktree' ? 'agent.restoreWorktreeQuestion' : 'agent.restoreQuestion')) }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <HoldButton v-if="confirmingAction === 'delete'" variant="danger" :text="t('agent.delete')" :hold-label="t('agent.holdToConfirm')" :disabled="confirming.pending || !confirming.online" data-confirm-delete @confirm="confirmAction" />
      <UiButton v-else variant="primary" type="button" :disabled="confirming.pending || !confirming.online" data-confirm-restore @click="confirmAction">{{ t('agent.restore') }}</UiButton>
    </div>
  </UiDialog>
  <UiDialog v-else-if="confirming?.kind === 'super-agent'" v-slot="{ close }" class="w-[24rem]" @close="confirmingId = undefined">
    <DialogTitle class="ui-dialog-title">{{ t(confirmingAction === 'delete' ? 'agent.delete' : 'agent.restore') }}</DialogTitle>
    <p class="m-0 text-sm leading-relaxed">{{ t(confirmingAction === 'delete' ? 'superAgent.deleteQuestion' : 'superAgent.restoreQuestion', { title: confirming.title }) }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <HoldButton v-if="confirmingAction === 'delete'" variant="danger" :text="t('agent.delete')" :hold-label="t('agent.holdToConfirm')" :disabled="confirming.pending" data-confirm-delete @confirm="confirmHostedAction" />
      <UiButton v-else variant="primary" type="button" :disabled="confirming.pending" data-confirm-restore @click="confirmHostedAction">{{ t('agent.restore') }}</UiButton>
    </div>
  </UiDialog>
</template>
