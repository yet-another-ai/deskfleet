<script setup lang="ts">
import { Cpu, ExternalLink, Layers3, ListTree, LoaderCircle } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { inject, computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey } from "vue-router"
import type { Machine } from "@deskfleet/client/central"
import type { SuperAgentByoaTarget, SuperAgentSession } from "@deskfleet/client/super-agent"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { router as appRouter } from "../../router/index.ts"
import { pushMachineRoute } from "../../services/workspace-agent-navigation.ts"
import { useAgentSessionRecovery } from "../../composables/useAgentSessionRecovery.ts"
import { useConversationProjection } from "../../composables/useConversationProjection.ts"
import { useFileTarget } from "../../composables/useFileTarget.ts"
import { useSessionDraft } from "../../composables/useSessionDraft.ts"
import { liveTurnStates, promotedPendingInputs } from "../../services/agent-conversation.ts"
import { createAgentUsageSelector } from "../../services/agent-usage.ts"
import { sessionTitleFromDraft } from "../../services/composer-attachments.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore, type SessionTarget } from "../../stores/fleet.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import SessionComposer from "../composer/SessionComposer.vue"
import AgentAuthStatus from "../session/AgentAuthStatus.vue"
import AgentBacklog from "../session/AgentBacklog.vue"
import SuperAgentConclusions from "./SuperAgentConclusions.vue"
import SuperAgentWork from "./SuperAgentWork.vue"
import { useSuperAgentConclusions } from "../../composables/useSuperAgentConclusions.ts"
import AgentConversation from "../session/AgentConversation.vue"
import AgentNotice from "../session/AgentNotice.vue"
import AgentOutline from "../session/AgentOutline.vue"
import AgentPermissions from "../session/AgentPermissions.vue"
import SessionAllowance from "../session/SessionAllowance.vue"
import SessionConversationPane from "../session/SessionConversationPane.vue"
import SessionWelcome from "../session/SessionWelcome.vue"

const props = defineProps<{
  teamId: string
  machine: Machine
  sessionId?: string
  target: SuperAgentByoaTarget | null
  sessionMeta?: SuperAgentSession
  canConfigure: boolean
  hostedConfigured: boolean
  onSessionChange: (session: SuperAgentSession, selectIt?: boolean) => void
  onOpenConfig: () => void
  onSwitchToCloud: () => void
}>()

const { t } = useI18n()
const activeRouter = inject(routerKey, undefined) ?? appRouter
const account = useAccountSession()
const fleet = useFleetStore()
const agents = useAgentSessionsStore()
const providers = useProvidersStore()
const composer = useTemplateRef<InstanceType<typeof SessionComposer>>("composer")
const conversationPane = useTemplateRef<InstanceType<typeof SessionConversationPane>>("conversationPane")
const selectUsage = createAgentUsageSelector()

let disposed = false
onBeforeUnmount(() => { disposed = true })

onMounted(() => fleet.refreshViews())

const machineSummary = computed(() => fleet.machines[0] ?? {
  id: props.machine.id,
  name: props.machine.name,
  local: false,
  online: props.machine.online,
  desktop: false,
  workspaces: [],
  sessions: [],
  terminals: [],
})

const effectiveProviderId = computed(() => props.sessionMeta?.providerId ?? props.target?.providerId ?? "")
const effectiveProviderName = computed(() => {
  const id = effectiveProviderId.value
  const matched = providers.providers.find(item => item.id === id)?.name
  return matched ?? props.sessionMeta?.providerName ?? props.target?.providerName ?? id
})

const location = computed<SessionTarget | null>(() => {
  if (props.sessionId) {
    const found = fleet.findSession(props.sessionId)
    if (found) return found
  }
  return { machine: machineSummary.value }
})
const resourceTarget = useFileTarget(() => props.machine.id)

const view = computed(() => props.sessionId ? agents.views[props.sessionId] : undefined)
const snapshot = computed(() => view.value?.snapshot ?? null)
const projection = useConversationProjection(() => view.value?.events ?? [], snapshot)
const activity = computed(() => JSON.stringify([props.machine.online, snapshot.value?.session.lastCompletedSeq, snapshot.value?.turns.at(-1)?.state]))
const { conclusions, error: conclusionError, refresh: refreshConclusions } = useSuperAgentConclusions(
  () => props.teamId, () => props.sessionId, () => props.machine.id,
  () => activity.value,
)
const readingRevision = computed(() => [projection.value, conclusions.value])
const usage = computed(() => selectUsage(view.value?.events ?? []))
const run = computed(() => snapshot.value?.runs.at(-1))
const activeTurn = computed(() => snapshot.value?.turns.find(turn => liveTurnStates.includes(turn.state)))
const archiveState = computed(() => snapshot.value?.session.archiveState)
const active = computed(() => archiveState.value ? archiveState.value === "active" : !props.sessionMeta?.archived)
watch([archiveState, () => props.sessionMeta], ([state, session]) => {
  if (!session || snapshot.value?.session.id !== session.sessionId || (state !== "active" && state !== "archived")) return
  const archived = state === "archived"
  if (!!session.archived !== archived) props.onSessionChange({ ...session, archived }, false)
})
const connected = computed(() => agents.state === "connected")
const connectionStatus = computed<"connected" | "connecting" | "offline" | "error">(() => {
  if (!props.machine.online) return "offline"
  if (!props.sessionId) return "connected"
  if (view.value?.loading || view.value?.syncing || agents.state === "connecting") return "connecting"
  if (!connected.value || view.value?.error) return "error"
  return "connected"
})
const connectionErrorOpen = ref(false)
watch(connectionStatus, status => {
  if (status === "connected" || status === "offline") connectionErrorOpen.value = false
})
const hasConnectionErrorIcon = computed(() => active.value && !!location.value)
const showConnectionError = computed(() =>
  connectionStatus.value === "error" && (!hasConnectionErrorIcon.value || connectionErrorOpen.value),
)
function closeConnectionError(): void {
  connectionErrorOpen.value = false
  composer.value?.focusMachineStatus()
}
const canSteer = computed(() => !!snapshot.value?.session.capabilities?.steering && !!activeTurn.value && activeTurn.value.state !== "cancelling")
const promotedInputIds = computed(() => promotedPendingInputs(snapshot.value, view.value?.events).map(input => input.id))
const readingId = computed(() => JSON.stringify(["super-agent-byoa", props.teamId, props.machine.id, props.sessionId ?? "new"]))

const draftKey = computed(() => props.sessionId ?? `super-agent-new:${props.machine.id}`)
const { draft, attachments, mentions, canSubmitDraft, pendingSubmission, canSubmitToSession, submitToSession, createAndSubmit } = useSessionDraft(draftKey, resourceTarget)

interface PendingByoaSession {
  sessionId: string
  targetKey: string
}

const running = ref(new Set<string>())
const busy = computed(() => running.value.has("send"))
const actionError = shallowRef<unknown>()
const draftError = computed(() => actionError.value ?? (props.sessionId ? agents.draftErrors[props.sessionId] : undefined))
const pendingCreation = shallowRef<PendingByoaSession>()
const byoaDraftYolo = ref(!!props.target?.yolo)

watch(() => props.target?.yolo, value => {
  if (!props.sessionId && !pendingCreation.value) byoaDraftYolo.value = !!value
})

watchImmediate([() => props.sessionId, () => props.machine.id, () => props.teamId], ([id]) => {
  running.value = new Set()
  actionError.value = undefined
  connectionErrorOpen.value = false
  if (id) {
    pendingCreation.value = undefined
    byoaDraftYolo.value = !!props.target?.yolo
    void agents.open(id)
  }
})
useAgentSessionRecovery(() => props.sessionId, () => props.machine.online)

const suggestions = computed(() => [
  { label: t("superAgent.plan"), prompt: t("superAgent.planPrompt"), icon: Layers3 },
  { label: t("superAgent.breakdown"), prompt: t("superAgent.breakdownPrompt"), icon: ListTree },
])

function suggest(prompt: string): void {
  draft.value = prompt
  composer.value?.focus()
}

async function runAction(operation: () => Promise<unknown>, key = "send"): Promise<void> {
  const owner = running.value
  if (owner.has(key)) return
  owner.add(key)
  actionError.value = undefined
  try { await operation() }
  catch (reason) { if (!disposed && running.value === owner) actionError.value = reason }
  finally { owner.delete(key) }
}

// Last-active metadata is advisory. Keep one write and one replacement per
// registration and Session. Only initial registration gates first delivery.
type MetadataWrite = () => Promise<SuperAgentSession>
const metadata = new Map<string, { next?: MetadataWrite }>()
async function updateMetadata(key: string, write: MetadataWrite): Promise<void> {
  const active = metadata.get(key)
  if (active) { active.next = write; return }
  const queue: { next?: MetadataWrite } = { next: write }
  metadata.set(key, queue)
  try {
    while (queue.next && !disposed && readingId.value === key) {
      const send = queue.next, owner = running.value
      queue.next = undefined
      const updated = await send().catch(() => undefined)
      if (updated && !queue.next && !disposed && running.value === owner && readingId.value === key) {
        props.onSessionChange({ ...updated, archived: archiveState.value === "archived" }, false)
      }
    }
  } finally { metadata.delete(key) }
}

async function submit(delivery: "backlog" | "steer"): Promise<void> {
  if (busy.value || composerDisabled.value || !canSubmitDraft()) return
  const teamId = props.teamId, machineId = props.machine.id, machineName = props.machine.name
  const providerName = effectiveProviderName.value || null
  const owner = running.value
  if (!props.sessionId) {
    const providerId = props.target?.providerId
    if (!providerId || !props.machine.online) return
    const cwd = props.target?.cwd ?? undefined
    const enableYolo = byoaDraftYolo.value
    const targetKey = JSON.stringify([teamId, machineId, providerId, cwd ?? null])
    let registered: SuperAgentSession | undefined
    await runAction(() => createAndSubmit({
      machineId,
      async create(title) {
        const pending = pendingCreation.value
        const existing = pending?.targetKey === targetKey ? agents.sessions[pending.sessionId] : undefined
        const reusable = pending?.targetKey === targetKey
          && (!existing || (existing.lifecycle !== "provision_failed" && existing.lifecycle !== "deleting" && existing.archiveState === "active"))
        if (reusable) {
          if (existing && !!existing.yolo !== enableYolo) await agents.setYolo(pending.sessionId, enableYolo)
          return { id: pending.sessionId, provider: providerId, lifecycle: existing?.lifecycle ?? "provisioning" }
        }
        const snapshot = await agents.create(undefined, title, "directory", providerId, undefined, undefined, enableYolo, { deferStartup: true, superAgent: true, ...(cwd ? { cwd } : {}) })
        pendingCreation.value = { sessionId: snapshot.session.id, targetKey }
        return { id: snapshot.session.id, provider: providerId, lifecycle: snapshot.session.lifecycle }
      },
      async afterCreate(id, title) {
        registered = account
          ? await account.central.registerSuperAgentMachineSession(teamId, {
            machineId, sessionId: id, providerId, providerName, title, lastActiveAt: Date.now(),
          })
          : {
            sessionId: id, title, lastActiveAt: Date.now(), engine: "byoa",
            machineId, machineName, providerId, providerName,
          }
        if (pendingCreation.value?.sessionId === id) pendingCreation.value = undefined
      },
      onTransition() {
        if (!disposed && running.value === owner && registered) {
          byoaDraftYolo.value = !!props.target?.yolo
          props.onSessionChange(registered, true)
        }
      },
    }))
    return
  }
  const sessionId = props.sessionId
  await runAction(async () => {
    const key = readingId.value
    const title = snapshot.value?.session.title || props.sessionMeta?.title || sessionTitleFromDraft(draft.value, attachments.value)
    const providerId = snapshot.value?.session.provider ?? agents.sessions[sessionId]?.provider ?? effectiveProviderId.value
    if (!await submitToSession(sessionId, delivery, activeTurn.value?.id, providerId)) return
    if (account && providerId && running.value === owner) {
      const lastActiveAt = Date.now()
      void updateMetadata(key, () => account.central.registerSuperAgentMachineSession(teamId, {
        machineId, sessionId, providerId, providerName, title, lastActiveAt,
      }))
    }
  })
}

const contextLabel = computed(() => t("superAgent.byoaRunningOn", { machine: props.machine.name, provider: effectiveProviderName.value }))

const composerDisabled = computed(() => {
  if (!props.machine.online) return true
  if (props.sessionId) return !canSubmitToSession(props.sessionId, { allowProvisioning: true })
  return !props.target?.providerId
})

defineExpose({
  openSearch: (initialQuery?: string) => conversationPane.value?.openSearch(initialQuery),
})
</script>

<template>
  <SuperAgentWork
    @follow="prompt => suggest(prompt + draft)"
    v-if="sessionId"
    :team-id="teamId"
    :machine-id="machine.id"
    :session-id="sessionId"
    :activity="activity"
    :running="!!activeTurn"
    :archived="!active"
  />
  <SessionConversationPane
    ref="conversationPane"
    :reading-id="readingId"
    :session-id="sessionId"
    :loading="!!sessionId && !!view?.loading"
    :ready="!sessionId || !!snapshot"
    :revision="readingRevision"
    :sidebar="!!account?.machine.value"
    show-composer
    :composer-active="active"
  >
    <template #default="{ focusedEntry }">
      <p v-if="sessionId && view?.loading" class="m-auto flex items-center gap-2 text-sm text-ui-text-muted" role="status">
        <LoaderCircle :size="16" :stroke-width="2" class="animate-spin" aria-hidden="true" />{{ t("agent.loading") }}
      </p>
      <template v-else-if="sessionId && snapshot">
        <AgentConversation
          :events="view!.events"
          :snapshot="snapshot"
          :projection="projection"
          :optimistic-input="agents.optimisticInputs[sessionId]"
          :resource-target="resourceTarget"
          :notices="agents.notices[sessionId]"
          :disabled="!active || !connected || !!view?.syncing || !!view?.error"
          :locate-entry="focusedEntry"
          @dismiss-notice="agents.dismissNotice(sessionId, $event)"
        >
          <template #live><AgentAuthStatus v-if="agents.authStatuses[sessionId]" :status="agents.authStatuses[sessionId]!" /></template>
        </AgentConversation>
      </template>
      <SessionWelcome v-else-if="!sessionId" :heading="t('superAgent.heading')">
        <p class="m-0 text-center text-sm text-ui-text-muted">{{ contextLabel }}</p>
        <div v-if="!composerDisabled" class="mt-3 flex flex-wrap justify-center gap-2">
          <UiButton v-for="item in suggestions" :key="item.label" variant="ghost" @click="suggest(item.prompt)">
            <component :is="item.icon" :size="15" class="text-ui-accent" aria-hidden="true" />{{ item.label }}
          </UiButton>
        </div>
      </SessionWelcome>
      <SuperAgentConclusions :conclusions="conclusions" :projection="projection" />
    </template>

    <template #outline="{ activeEntry, locateEntry }">
      <AgentOutline v-if="sessionId && snapshot" :events="view!.events" :snapshot="snapshot" :projection="projection" :active="activeEntry" class="absolute left-1 top-1/2 z-20 max-h-[calc(100%-2rem)] -translate-y-1/2" @select="locateEntry" />
    </template>

    <template #notices>
      <ErrorNotice v-if="conclusionError" :error="conclusionError" :title="t('superAgent.conclusionsError')">
        <UiButton size="sm" @click="refreshConclusions">{{ t("errors.retry") }}</UiButton>
      </ErrorNotice>
      <AgentNotice v-if="!machine.online" tone="warning" :text="t('superAgent.byoaMachineOffline', { machine: machine.name })">
        <UiButton v-if="canConfigure" size="sm" @click="onOpenConfig">{{ t("superAgent.configure") }}</UiButton>
        <UiButton v-if="canConfigure && hostedConfigured" size="sm" @click="onSwitchToCloud">{{ t("superAgent.switchToCloud") }}</UiButton>
      </AgentNotice>
      <ErrorNotice v-if="pendingSubmission?.error" :title="t('agent.operationPending')" :error="pendingSubmission.error">
        <UiButton type="button" :disabled="running.has('check') || !connected" @click="runAction(() => agents.checkOperation(pendingSubmission!.operationId), 'check')">{{ t("agent.checkResult") }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-else-if="draftError" :error="draftError" />
      <ErrorNotice
        v-if="showConnectionError"
        :title="t('agent.disconnected')"
        :description="view?.error || agents.error ? undefined : ''"
        :error="view?.error || agents.error"
        :relay-denied-reason="view?.error ? view.relayDeniedReason : agents.error ? agents.relayDeniedReason : undefined"
        details-open
        :dismissible="hasConnectionErrorIcon"
        @close="closeConnectionError"
      >
        <UiButton type="button" size="sm" :disabled="agents.state === 'connecting'" @click="agents.open(sessionId!)">{{ t("agent.reconnect") }}</UiButton>
      </ErrorNotice>
      <template v-if="sessionId && snapshot">
        <AgentNotice v-if="!active" :text="t(archiveState === 'archiving' ? 'agent.archiving' : 'agent.archived')" />
        <ErrorNotice v-if="snapshot.session.lifecycle === 'provision_failed'" :title="t('agent.lifecycle.provision_failed')" :error="snapshot.session.error" />
        <ErrorNotice v-else-if="snapshot.session.error" :error="snapshot.session.error" />
        <AgentNotice v-if="run?.state === 'stopping'" tone="progress" :text="t(`agent.runState.${run.state}`)" />
        <AgentPermissions :permissions="snapshot.permissions" :disabled="!active || !connected || running.has('permission') || !!view?.syncing || !!view?.error" @respond="(id, option) => runAction(() => agents.respond(sessionId!, id, option), 'permission')" />
        <SessionAllowance :snapshot="snapshot" />
        <AgentBacklog :inputs="snapshot.inputs" :pending-actions="running" :exclude-input-ids="promotedInputIds" :can-steer="canSteer" :disabled="!active || !connected || !!view?.syncing || !!view?.error" @steer="id => runAction(() => agents.steer(sessionId!, id, activeTurn!.id), `input:${id}`)" @withdraw="id => runAction(() => agents.withdraw(sessionId!, id), `input:${id}`)" @retry="id => runAction(() => agents.retry(sessionId!, id), `input:${id}`)" />
      </template>
    </template>

    <template #composer>
      <SessionComposer
        v-if="active"
        ref="composer"
        v-model="draft"
        v-model:attachments="attachments"
        v-model:mentions="mentions"
        v-model:draft-yolo="byoaDraftYolo"
        :location="location"
        :connection-status="connectionStatus"
        :connection-error-open="connectionErrorOpen"
        :usage="sessionId ? usage : undefined"
        :disabled="composerDisabled"
        :backlog-only="view?.loading || view?.syncing"
        :submitting="busy || (!!sessionId && !!agents.preparingDrafts[sessionId])"
        :active-turn="!!activeTurn"
        :can-steer="canSteer"
        :can-cancel="!!sessionId && !!activeTurn && activeTurn.state !== 'cancelling' && connected && !running.has('cancel') && !view?.syncing && !view?.error"
        @submit="submit"
        @cancel="sessionId && activeTurn && runAction(() => agents.cancel(sessionId!, activeTurn!.id), 'cancel')"
        @toggle-connection-error="connectionErrorOpen = !connectionErrorOpen"
      >
        <template #context>
          <div class="flex min-w-0 items-center gap-2 text-xs text-ui-text-muted">
            <Cpu :size="14" class="shrink-0 text-ui-accent" aria-hidden="true" />
            <span class="truncate">{{ contextLabel }}</span>
            <button
              v-if="sessionId"
              type="button"
              class="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text"
              @click="pushMachineRoute(activeRouter, account, machine.id, { name: 'session', params: { sessionId } })"
            >
              <ExternalLink :size="12" aria-hidden="true" />{{ t("superAgent.openInSession") }}
            </button>
          </div>
        </template>
      </SessionComposer>
    </template>
  </SessionConversationPane>
</template>
