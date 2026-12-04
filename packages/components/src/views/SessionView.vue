<script setup lang="ts">
import { vNavigationMotion } from "../directives/navigation-motion.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import UiButton from "../components/common/UiButton.vue"
import UiDropdownMenu from "../components/common/UiDropdownMenu.vue"
import { UiMenuItem } from "../components/common/ui-menu.ts"
import ErrorNotice from "../components/common/ErrorNotice.vue"
import { Archive, ArchiveRestore, ArrowLeft, Bot, Ellipsis, ExternalLink, GitFork, LoaderCircle, Pencil, Square, SquareTerminal } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { watchImmediate } from "@vueuse/core"
import { computed, defineAsyncComponent, inject, onScopeDispose, ref, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import type { AgentSessionContext, AgentSnapshot } from "@deskfleet/protocol/agent"
import SessionHeader from "../components/session/SessionHeader.vue"
import McpActorBadge from "../components/session/McpActorBadge.vue"
import SessionConversationPane from "../components/session/SessionConversationPane.vue"
import ResourcePath from "../components/chrome/ResourcePath.vue"
import { newTerminalWindowKey, windowHeaderActionsTargetKey } from "../components/chrome/windowHeaderActions.ts"
import OpenWithMenu from "../components/catalog/OpenWithMenu.vue"
import SessionComposer from "../components/composer/SessionComposer.vue"
import SessionAllowance from "../components/session/SessionAllowance.vue"
import AgentBacklog from "../components/session/AgentBacklog.vue"
import AgentConversation from "../components/session/AgentConversation.vue"
import AgentAuthStatus from "../components/session/AgentAuthStatus.vue"
import AgentNotice from "../components/session/AgentNotice.vue"
import AgentOutline from "../components/session/AgentOutline.vue"
import AgentPermissions from "../components/session/AgentPermissions.vue"
import RenameSessionDialog from "../components/session/RenameSessionDialog.vue"
import ForkSessionDialog from "../components/session/ForkSessionDialog.vue"
import SessionConfirmDialog from "../components/session/SessionConfirmDialog.vue"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useTerminalsStore } from "../stores/terminals.ts"
import { openSessionInNewWindow } from "@deskfleet/client/session-window"
import { useAgentSessionRecovery } from "../composables/useAgentSessionRecovery.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { useFileTarget } from "../composables/useFileTarget.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import { useSessionRead } from "../composables/useSessionRead.ts"
import { useSessionFaces } from "../composables/useSessionFaces.ts"
import UserAvatarStack from "../components/common/UserAvatarStack.vue"
import { liveTurnStates, promotedPendingInputs } from "../services/agent-conversation.ts"
import { useConversationProjection } from "../composables/useConversationProjection.ts"
import { createAgentUsageSelector } from "../services/agent-usage.ts"
import { hasIncompleteAttachmentUploads } from "../services/composer-attachments.ts"
import { buildComposerPrompt } from "../services/composer-prompt.ts"
import { commandDraft } from "../services/composer-mentions.ts"
import { useWorkspaceAgentMode, isPrivateAgentWorkspace, workspaceAgentRoute, workspaceSessionRoute } from "../services/workspace-agent-navigation.ts"
import { useWorkspaceAgentSummary } from "../composables/useWorkspaceAgentSummary.ts"

const client = usePlatformClient()

// xterm stays out of the session bundle until the panel is opened.
const SessionTerminalPanel = defineAsyncComponent(() => import("../components/terminal/SessionTerminalPanel.vue"))
const props = defineProps<{ sessionId: string }>()
const { t } = useI18n()
const motion = useNavigationMotion()
const route = useRoute()
const router = useRouter()
const newTerminalWindow = inject(newTerminalWindowKey, undefined)
const windowedMainWindow = !!inject(windowHeaderActionsTargetKey)
let disposed = false
onScopeDispose(() => { disposed = true })
const sessionLabel = useSessionLabel()
const account = useAccountSession()
const fleet = useFleetStore()
const agents = useAgentSessionsStore()
const terminals = useTerminalsStore()
const { compact, standaloneSession, terminalPanelOpen } = storeToRefs(useLayoutStore())
const canOpenInNewWindow = computed(() => client.platform !== "web" && !client.mobile && !standaloneSession.value)
const location = computed(() => fleet.findSession(props.sessionId))
const resourceTarget = useFileTarget(() => location.value?.machine.id)
const view = computed(() => agents.views[props.sessionId])
const snapshot = computed(() => view.value?.snapshot)
const workspaceMode = useWorkspaceAgentMode()
const saSummaryStore = useWorkspaceAgentSummary()
const summaryMachineId = computed(() => location.value?.machine.id ?? fleet.targetId)
const isOwnerAgentWorker = computed(() => {
  if (!workspaceMode.value || !summaryMachineId.value) return false
  return saSummaryStore.isWorkerSession(summaryMachineId.value, props.sessionId)
})
watchImmediate(
  () => [standaloneSession.value, workspaceMode.value, summaryMachineId.value, !!client.superAgent?.summary] as const,
  ([standalone, enabled, machineId, hasSummary]) => {
    if (!standalone || !enabled || !machineId || !hasSummary) return
    if (saSummaryStore.machineState(machineId)?.status === "ready") return
    void saSummaryStore.refreshMachine(machineId, { online: true, unopened: false, api: client.superAgent })
  },
)
const returnToWorkspace = computed(() => {
  if (!workspaceMode.value) return
  const machineId = fleet.targetId
  const teamId = account?.teamId.value
  const sameTeam = route.query.team === undefined || route.query.team === teamId
  const source = sameTeam && route.query.superMachine === machineId ? route.query.superFrom : undefined
  if (!machineId || (!client.superAgent && !((client.localChannels || client.remoteWorkspaceAgent) && typeof source === "string"))) return
  if (typeof source === "string") return workspaceAgentRoute(machineId, source || null, teamId)
  const workspace = location.value?.workspace
  return workspaceAgentRoute(machineId, workspace && !isPrivateAgentWorkspace(workspace) ? workspace.id : null, teamId)
})
const showFirstTaskHandoff = computed(() => {
  const route = router.currentRoute.value
  return route.name === "session" && route.params.sessionId === props.sessionId && route.query.firstTask === "1"
    && snapshot.value?.turns.some(turn => turn.state === "completed")
})
function dismissFirstTaskHandoff(): void {
  const route = router.currentRoute.value
  if (showFirstTaskHandoff.value) void router.replace({ query: { ...route.query, firstTask: undefined } })
}
const projection = useConversationProjection(() => view.value?.events ?? [], snapshot)
const selectUsage = createAgentUsageSelector()
const usage = computed(() => selectUsage(view.value?.events ?? []))
const run = computed(() => snapshot.value?.runs.at(-1))
const activeTurn = computed(() => snapshot.value?.turns.find(turn => liveTurnStates.includes(turn.state)))
const archiveState = computed(() => snapshot.value?.session.archiveState ?? location.value?.session.archiveState)
const active = computed(() => !archiveState.value || archiveState.value === "active")
const connected = computed(() => agents.state === "connected")
useAgentSessionRecovery(() => props.sessionId, () => {
  // The machine target can recover before the account roster catches up.
  if (fleet.localDesktopTarget.online) return true
  return account?.machines.value.find(machine => machine.id === fleet.targetId)?.online ?? location.value?.machine.online
})
const canResume = computed(() => !snapshot.value?.session.providerSessionId || !!snapshot.value.session.capabilities?.resume)
const canSteer = computed(() => !!snapshot.value?.session.capabilities?.steering && activeTurn.value?.state === "running")
const runActive = computed(() => !!run.value && ["starting", "running"].includes(run.value.state))
const canStop = computed(() => active.value && (runActive.value || snapshot.value?.session.lifecycle === "provisioning"))
const promotedInputIds = computed(() => promotedPendingInputs(snapshot.value, view.value?.events).map(input => input.id))
const forkWorkspaceId = computed(() => snapshot.value?.session.workspaceId ?? location.value?.workspace?.id)
const canFork = computed(() => active.value && snapshot.value?.session.lifecycle === "ready" && !!snapshot.value.session.capabilities?.fork && !activeTurn.value
  && !snapshot.value.permissions.some(permission => permission.state === "pending")
  && !snapshot.value.elicitations.some(elicitation => elicitation.state === "pending"))
const pendingFork = computed(() => Object.values(agents.operations).find(operation => operation.sessionId === props.sessionId && operation.method === "_deskfleet/session/fork"))
const forkContext = computed(() => {
  const pending = pendingFork.value?.params.context as AgentSessionContext | undefined
  if (pending) return pending
  if (!forkWorkspaceId.value) return "directory"
  return snapshot.value?.session.context ?? "worktree"
})
const forkDisabled = computed(() => !connected.value || !!view.value?.syncing || !!view.value?.error)
// A stopped or interrupted agent resumes on the next message; only a dead end is shown.
const resumeUnavailable = computed(() => snapshot.value?.session.lifecycle === "ready" && run.value?.state !== "running" && !canResume.value)
const additionalDirectoriesUnavailable = computed(() => snapshot.value?.session.capabilities?.additionalDirectories === false && (location.value?.worktree?.directories.length ?? 0) > 1)
const draft = computed({ get: () => agents.drafts[props.sessionId] ?? "", set: value => { agents.drafts[props.sessionId] = value } })
const attachments = computed({ get: () => agents.draftAttachments[props.sessionId] ?? [], set: value => { agents.draftAttachments[props.sessionId] = value } })
const mentions = computed({ get: () => agents.draftMentions[props.sessionId] ?? [], set: value => { agents.draftMentions[props.sessionId] = value } })
const unresolvedSubmission = computed(() => Object.values(agents.operations).some(operation => operation.sessionId === props.sessionId && operation.text === draft.value))
const pending = computed(() => Object.values(agents.operations).filter(operation => operation.sessionId === props.sessionId && operation.error))
// Shells need the Session's own Worktree on this machine.
const terminalWorktree = computed(() => (location.value?.machine.online || terminals.state === "connected") && snapshot.value?.session.lifecycle === "ready" ? location.value?.worktree : undefined)
const applicationTarget = computed(() => client.platform !== "web" && location.value?.machine.local && client.applications && snapshot.value?.session.lifecycle === "ready" && (active.value || snapshot.value.session.context === "directory") && location.value.worktree && location.value.worktree.directories.length > 0
  ? { api: client.applications, machineId: location.value.machine.id, worktreeId: location.value.worktree.id } : undefined)
const openWithMenu = ref<InstanceType<typeof OpenWithMenu> | null>(null)
const sessionMenu = useTemplateRef<InstanceType<typeof UiDropdownMenu>>("sessionMenu")
const empty = computed(() => !view.value?.loading && !agents.optimisticInputs[props.sessionId] && !snapshot.value?.inputs.length && !snapshot.value?.elicitations.length && !view.value?.events.some(event => event.kind === "acp" || event.kind === "input") && snapshot.value?.session.lifecycle !== "provisioning" && run.value?.state !== "starting")
const busy = ref(false)
const forkOpen = ref(false)
const expectedForkTurn = ref<string>()
const renameOpen = ref(false)
const confirmingAction = ref<"stop" | "archive" | "restore" | null>(null)
const actionError = ref<string | null>(null)
const draftError = computed(() => actionError.value ?? openWithMenu.value?.launchError ?? agents.draftErrors[props.sessionId])
const scrollRevision = computed(() => [view.value?.events.length, view.value?.syncing])
const faces = useSessionFaces(() => props.sessionId)
watchImmediate(() => props.sessionId, id => {
  busy.value = false
  forkOpen.value = false
  expectedForkTurn.value = undefined
  renameOpen.value = false
  confirmingAction.value = null
  actionError.value = null
  void agents.open(id)
})
watchImmediate([() => props.sessionId, () => agents.state], ([id, connection], _, onCleanup) => {
  // A dropped channel already clears attendance. Attend again when this view is still mounted.
  if (connection !== "connected") return
  let left = false
  onCleanup(() => { left = true; void agents.leave(id) })
  void agents.attend(id).then(present => { if (left && present) void agents.leave(id) })
})
useSessionRead(() => props.sessionId)
async function action(operation: () => Promise<unknown>): Promise<void> {
  if (busy.value) return
  const sessionId = props.sessionId
  busy.value = true
  actionError.value = null
  try { await operation() } catch (reason) { if (props.sessionId === sessionId) actionError.value = reason instanceof Error ? reason.message : String(reason) }
  finally { if (props.sessionId === sessionId) busy.value = false }
}
function submit(delivery: "backlog" | "steer"): void {
  if (agents.preparingDrafts[props.sessionId] || hasIncompleteAttachmentUploads(attachments.value, resourceTarget.value)) return
  void action(async () => {
    const sessionId = props.sessionId
    delete agents.draftErrors[sessionId]
    const currentDraft = draft.value
    const currentAttachments = attachments.value
    const currentMentions = mentions.value
    const submittedDraft = { mentions: currentMentions, attachmentIds: currentAttachments.map(item => item.id) }
    const turnId = activeTurn.value?.id
    const content = currentAttachments.length || currentMentions.length
      ? await buildComposerPrompt({ draft: currentDraft, attachments: currentAttachments, mentions: currentMentions,
        providerId: snapshot.value!.session.provider, sessionId, target: resourceTarget.value, filesApi: client.files, resolveReferences: agents.resolveComposerReferences })
      : currentDraft
    const command = commandDraft(typeof content === "string" ? content : content.find(block => block.type === "text")?.text ?? "")
    const intent = command ? "backlog" : delivery
    await agents.submit(sessionId, content, intent, intent === "steer" ? turnId : undefined, currentDraft, submittedDraft)
  })
}
// A project reply links to the original dialog. Wait for the live subscription so a
// cached reply cannot select an obsolete turn or an identically numbered remote Session.
watchImmediate(() => {
  const turn = route.query.forkTurn
  if (route.name !== "session" || route.params.sessionId !== props.sessionId || typeof turn !== "string" || !turn) return
  if (route.query.superMachine !== fleet.targetId || typeof route.query.superFrom !== "string"
    || (route.query.team !== undefined && route.query.team !== account?.teamId.value)) return { error: "agent.forkScope" }
  if (!snapshot.value || view.value?.loading || view.value?.syncing || forkDisabled.value) return
  if (route.query.superFrom && route.query.superFrom !== forkWorkspaceId.value) return { error: "agent.forkScope" }
  if (snapshot.value.turns.at(-1)?.id !== turn) return { error: "agent.forkStale" }
  if (!snapshot.value.session.capabilities?.fork) return { error: "agent.forkUnsupported" }
  if (!canFork.value || pendingFork.value) return { error: "agent.forkUnavailable" }
  return { turn }
}, request => {
  if (!request) return
  actionError.value = request.error ? t(request.error) : null
  expectedForkTurn.value = request.turn
  forkOpen.value = !!request.turn
  void router.replace({ query: { ...route.query, forkTurn: undefined } })
})

function closeFork(): void {
  const origin = expectedForkTurn.value && returnToWorkspace.value
  forkOpen.value = false
  expectedForkTurn.value = undefined
  if (origin && route.name === "session" && route.params.sessionId === props.sessionId) void router.replace(origin)
}
async function showFork(snapshot: AgentSnapshot, sourceId: string): Promise<void> {
  // Open the child before refreshing the catalog: the fork already exists, and a
  // refresh failure must not reject the dialog into allocating another child.
  if (!disposed && router.currentRoute.value.name === "session" && router.currentRoute.value.params.sessionId === sourceId && props.sessionId === sourceId) {
    const project = returnToWorkspace.value
    const destination = project
      ? workspaceSessionRoute(fleet.targetId, project.params?.workspaceId ?? null, snapshot.session.id, account?.teamId.value)
      : { name: "session", params: { sessionId: snapshot.session.id } }
    await router.push(destination)
  }
  await fleet.refreshLocalCatalog().catch(() => undefined)
}
async function fork(context: AgentSessionContext): Promise<void> {
  if (busy.value) return
  const sourceId = props.sessionId
  busy.value = true
  try {
    if (expectedForkTurn.value && (pendingFork.value && pendingFork.value.params.expectedTurnId !== expectedForkTurn.value || snapshot.value?.turns.at(-1)?.id !== expectedForkTurn.value)) {
      throw new Error(t("agent.forkStale"))
    }
    await showFork(await agents.fork(sourceId, context, expectedForkTurn.value), sourceId)
  }
  finally { if (props.sessionId === sourceId) busy.value = false }
}
async function checkOperation(operationId: string): Promise<void> {
  const operation = agents.operations[operationId]
  const result = await agents.checkOperation(operationId)
  if (operation?.method === "_deskfleet/session/fork" && result) await showFork(result as AgentSnapshot, operation.sessionId!)
}
function openInNewWindow(): void {
  const machineId = location.value?.machine.id ?? account?.machineId.value ?? fleet.targetId
  openSessionInNewWindow({
    sessionId: props.sessionId,
    ...(account?.teamId.value ? { teamId: account.teamId.value } : {}),
    ...(machineId ? { machineId } : {}),
  })
}
const sessionActionsDisabled = computed(() => !location.value?.machine.online || busy.value || !!pendingFork.value)
function confirmSessionAction(): void {
  const kind = confirmingAction.value
  confirmingAction.value = null
  if (kind) void action(() => agents[kind](props.sessionId))
}
function restoreSessionMenuFocus(event: Event): void { event.preventDefault(); sessionMenu.value?.focusTrigger() }
</script>

<template>
  <SessionHeader :has-actions="!!returnToWorkspace || isOwnerAgentWorker || !!snapshot || faces.length > 0">
    <template v-if="location">{{ snapshot?.session.title || sessionLabel(location.session) }}<ResourcePath :segments="[location.machine.name, ...(location.workspace ? [location.workspace.name] : [])]" /></template>
    <template #actions>
      <div v-if="returnToWorkspace || isOwnerAgentWorker || snapshot || faces.length" data-session-window-actions class="app-no-drag flex items-center gap-1">
        <UiButton v-if="returnToWorkspace" size="sm" variant="ghost" @click="router.push(returnToWorkspace)"><ArrowLeft :size="14" aria-hidden="true" />{{ t("superAgent.back") }}</UiButton>
        <span
          v-if="isOwnerAgentWorker && !snapshot?.session.createdBy?.via"
          data-owner-agent-worker-badge
          :title="t('superAgent.workerBadgeTitle')"
          :aria-label="t('superAgent.workerBadgeTitle')"
          class="inline-flex shrink-0 items-center gap-1 rounded-full bg-ui-accent/10 px-2 py-0.5 text-[11px] font-medium text-ui-accent"
        ><Bot :size="12" :stroke-width="1.9" aria-hidden="true" /><span>{{ t("superAgent.workerBadge") }}</span></span>
        <template v-if="snapshot">
          <McpActorBadge v-if="snapshot.session.createdBy?.via" :actor="snapshot.session.createdBy" creator class="mr-1" />
          <OpenWithMenu v-if="applicationTarget" ref="openWithMenu" :key="applicationTarget.worktreeId" v-bind="applicationTarget" :disabled="!location?.machine.online" split hide-error />
          <UiButton v-if="newTerminalWindow && !compact" variant="ghost" size="icon" :label="t('terminal.new')" :disabled="!location?.worktree" :class="applicationTarget && 'ml-0.5'" data-new-terminal-window @click="newTerminalWindow"><SquareTerminal :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <UiButton v-if="compact && !windowedMainWindow && terminalWorktree" variant="ghost" size="icon" :label="t(terminalPanelOpen ? 'terminal.hidePanel' : 'terminal.showPanel')" @click="terminalPanelOpen = !terminalPanelOpen"><SquareTerminal :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
          <div class="app-no-drag">
            <UiDropdownMenu ref="sessionMenu" :label="t('agent.sessionActions')" trigger-variant="icon" align="end" menu-class="w-44" :disabled="sessionActionsDisabled" :prevent-outside-dismiss="!!confirmingAction">
              <template #trigger><Ellipsis :size="16" :stroke-width="1.75" aria-hidden="true" /></template>
              <UiMenuItem v-if="canOpenInNewWindow" :icon="ExternalLink" data-session-action="open-in-new-window" @select="openInNewWindow">{{ t("agent.openInNewWindow") }}</UiMenuItem>
              <UiMenuItem :icon="Pencil" opens-dialog @select="renameOpen = true">{{ t("agent.rename") }}</UiMenuItem>
              <UiMenuItem v-if="canFork" :icon="GitFork" :disabled="sessionActionsDisabled || forkDisabled" opens-dialog @select="forkOpen = true">{{ t("agent.fork") }}</UiMenuItem>
              <UiMenuItem v-if="canStop" :icon="Square" @select="confirmingAction = 'stop'">{{ t("agent.stop") }}</UiMenuItem>
              <UiMenuItem v-if="snapshot.session.archiveState === 'archived'" :icon="ArchiveRestore" @select="confirmingAction = 'restore'">{{ t("agent.restore") }}</UiMenuItem>
              <UiMenuItem v-else :icon="Archive" @select="confirmingAction = 'archive'">{{ t(snapshot.session.archiveState === "archiving" ? "agent.retryArchive" : "agent.archive") }}</UiMenuItem>
            </UiDropdownMenu>
            <SessionConfirmDialog :action="confirmingAction" :context="snapshot.session.context" @close="confirmingAction = null" @confirm="confirmSessionAction" @close-auto-focus="restoreSessionMenuFocus" />
          </div>
        </template>
        <UserAvatarStack v-if="faces.length" :people="faces" :size="22" :limit="5" :class="snapshot && 'ml-1'" />
      </div>
    </template>
  </SessionHeader>
  <SessionConversationPane
    v-navigation-motion="compact ? undefined : motion"
    :session-id="sessionId"
    :reading-id="sessionId"
    :loading="view?.loading"
    :ready="!!snapshot"
    :revision="scrollRevision"
    :show-composer="!!location"
    :composer-active="active"
  >
    <template #default="{ focusedEntry }">
      <ErrorNotice v-if="draftError && !location" :error="draftError" />
      <p v-if="view?.loading" class="m-auto flex items-center gap-2 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="16" :stroke-width="2" class="animate-spin" aria-hidden="true" />{{ t('agent.loading') }}</p>
      <template v-else-if="snapshot">
        <AgentConversation :events="view!.events" :snapshot="snapshot" :projection="projection" :optimistic-input="agents.optimisticInputs[sessionId]" :resource-target="resourceTarget" :notices="agents.notices[sessionId]" :disabled="!active || !connected || busy || !!view?.syncing || !!view?.error" :can-fork="canFork" :fork-disabled="forkDisabled || !location?.machine.online || busy || !!pendingFork" :locate-entry="focusedEntry" @fork="forkOpen = true" @dismiss-notice="agents.dismissNotice(sessionId, $event)">
          <template #live><AgentAuthStatus v-if="agents.authStatuses[sessionId]" :status="agents.authStatuses[sessionId]!" /></template>
        </AgentConversation>
        <p v-if="empty" class="m-auto text-sm text-ui-text-muted">{{ t('agent.empty') }}</p>
      </template>
    </template>
    <template #outline="{ activeEntry, locateEntry }">
      <AgentOutline v-if="snapshot" :events="view!.events" :snapshot="snapshot" :projection="projection" :active="activeEntry" class="absolute left-1 top-1/2 z-20 max-h-[calc(100%-2rem)] -translate-y-1/2" @select="locateEntry" />
    </template>
    <template #notices>
      <ErrorNotice v-if="!view?.syncing && !view?.loading && (!connected || view?.error)" :title="t('agent.disconnected')" :description="view?.error || agents.error ? undefined : ''" :error="view?.error || agents.error" :relay-denied-reason="view?.error ? view.relayDeniedReason : agents.error ? agents.relayDeniedReason : undefined">
        <UiButton type="button" :disabled="agents.state === 'connecting'" @click="action(() => agents.open(sessionId))">{{ t('agent.reconnect') }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-for="operation in pending" :key="operation.operationId" :title="t('agent.operationPending')" description="" :error="operation.error">
        <UiButton type="button" :disabled="busy" @click="action(() => checkOperation(operation.operationId))">{{ t('agent.checkResult') }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-if="draftError && !pending.some(operation => operation.error === draftError)" :error="draftError" />
      <template v-if="snapshot">
        <AgentNotice v-if="showFirstTaskHandoff" :text="t('firstTask.handoff.title')" :detail="t('firstTask.handoff.description')">
          <UiButton type="button" size="sm" class="shrink-0" @click="dismissFirstTaskHandoff">{{ t('firstTask.handoff.dismiss') }}</UiButton>
        </AgentNotice>
        <AgentNotice v-if="!active" :text="t(archiveState === 'archived' ? 'agent.archived' : 'agent.archiving')">
          <UiButton v-if="archiveState === 'archived'" size="sm" type="button" class="shrink-0" :disabled="!location?.machine.online || busy" @click="action(() => agents.restore(sessionId))">{{ t('agent.restore') }}</UiButton>
        </AgentNotice>
        <ErrorNotice v-if="snapshot.session.lifecycle === 'provision_failed'" :title="t('agent.lifecycle.provision_failed')" :error="snapshot.session.error" />
        <AgentNotice v-else-if="snapshot.session.lifecycle === 'deleting'" tone="progress" :text="t(`agent.lifecycle.${snapshot.session.lifecycle}`)" :detail="snapshot.session.error" />
        <ErrorNotice v-else-if="snapshot.session.error" :error="snapshot.session.error" />
        <AgentNotice v-if="additionalDirectoriesUnavailable" tone="warning" :text="t('agent.additionalDirectoriesUnavailable')" :detail="location?.worktree?.directories[0]?.path" />
        <AgentNotice v-if="run?.state === 'stopping'" tone="progress" :text="t(`agent.runState.${run.state}`)" />
        <AgentNotice v-else-if="resumeUnavailable && !runActive && snapshot.session.lifecycle === 'ready'" :text="t('agent.resumeUnavailable')" />
        <AgentPermissions :permissions="snapshot.permissions" :disabled="!active || !connected || busy || !!view?.syncing || !!view?.error" @respond="(id, option) => action(() => agents.respond(sessionId, id, option))" />
        <SessionAllowance :snapshot="snapshot" />
        <AgentBacklog :inputs="snapshot.inputs" :exclude-input-ids="promotedInputIds" :can-steer="canSteer" :disabled="!active || !connected || busy || !!view?.syncing || !!view?.error" @steer="id => action(() => agents.steer(sessionId, id, activeTurn!.id))" @withdraw="id => action(() => agents.withdraw(sessionId, id))" @retry="id => action(() => agents.retry(sessionId, id))" />
      </template>
    </template>
    <template #composer>
      <SessionComposer v-if="active" v-model="draft" v-model:attachments="attachments" v-model:mentions="mentions" :location="location" :usage="usage" :disabled="!connected || !!view?.syncing || !!view?.error || snapshot?.session.lifecycle !== 'ready' || unresolvedSubmission || (run?.state !== 'running' && !canResume)" :submitting="busy || agents.preparingDrafts[sessionId]" :active-turn="!!activeTurn" :can-steer="canSteer" :can-cancel="!!activeTurn && activeTurn.state !== 'cancelling' && connected && !busy && !view?.syncing && !view?.error" @submit="submit" @cancel="action(() => agents.cancel(sessionId, activeTurn!.id))" />
    </template>
  </SessionConversationPane>
  <SessionTerminalPanel v-if="compact && !windowedMainWindow && terminalPanelOpen && terminalWorktree" :key="terminalWorktree.id" :worktree="terminalWorktree" :read-only="!active" />
  <RenameSessionDialog v-if="renameOpen && snapshot" :key="sessionId" :title="snapshot.session.title" :disabled="!location?.machine.online" :confirm="title => agents.rename(sessionId, title)" @close="renameOpen = false" />
  <ForkSessionDialog v-if="forkOpen && snapshot" :key="sessionId" :context="forkContext" :allow-worktree="!!forkWorkspaceId" :retrying="!!pendingFork" :disabled="(!pendingFork && !canFork) || forkDisabled || !location?.machine.online || busy" :confirm="fork" @close="closeFork" />
</template>
