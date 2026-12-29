<script setup lang="ts">
import { vNavigationMotion } from "../directives/navigation-motion.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import UiButton from "../components/common/UiButton.vue"
import UiDropdownMenu from "../components/common/UiDropdownMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "../components/common/ui-menu.ts"
import ErrorNotice from "../components/common/ErrorNotice.vue"
import { Archive, ArchiveRestore, ArrowLeft, Bot, Ellipsis, ExternalLink, GitFork, Laptop, LoaderCircle, Monitor, Pencil, Search, Square, SquareTerminal, Unplug } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { watchImmediate } from "@vueuse/core"
import { computed, inject, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import type { AgentInput, AgentSessionContext, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { GitPreparationSnapshot } from "@deskfleet/protocol/git"
import SessionHeader from "../components/session/SessionHeader.vue"
import McpActorBadge from "../components/session/McpActorBadge.vue"
import SessionConversationPane from "../components/session/SessionConversationPane.vue"
import FirstTaskGuide from "../components/session/FirstTaskGuide.vue"
import ResourcePath from "../components/chrome/ResourcePath.vue"
import { newTerminalWindowKey } from "../components/chrome/windowHeaderActions.ts"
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
import SessionLimitDialog from "../components/session/SessionLimitDialog.vue"
import SessionUnreadIndicator from "../components/sidebar/SessionUnreadIndicator.vue"
import SessionWorkingIndicator from "../components/sidebar/SessionWorkingIndicator.vue"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useCatalogEditsStore } from "../stores/catalog-edits.ts"
import { useProvidersStore } from "../stores/providers.ts"
import { useAgentSessionRecovery } from "../composables/useAgentSessionRecovery.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { isActiveSessionLimitError, useActiveSessionLimit } from "../composables/useActiveSessionLimit.ts"
import { useFileTarget } from "../composables/useFileTarget.ts"
import { useOpenInNewWindow } from "../composables/useOpenInNewWindow.ts"
import { useSessionDraft } from "../composables/useSessionDraft.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import { useSessionRead } from "../composables/useSessionRead.ts"
import { useSessionReference } from "../composables/useSessionReference.ts"
import { useSessionFaces } from "../composables/useSessionFaces.ts"
import UserAvatarStack from "../components/common/UserAvatarStack.vue"
import { liveTurnStates, promotedPendingInputs } from "../services/agent-conversation.ts"
import { useConversationProjection } from "../composables/useConversationProjection.ts"
import { createConversationProjector } from "../services/conversation-projector.ts"
import { createAgentUsageSelector } from "../services/agent-usage.ts"
import { hasPendingSentMessageOrigin } from "../services/message-sent-transition.ts"
import { useWorkspaceAgentMode, isPrivateAgentWorkspace, workspaceAgentRoute, workspaceSessionRoute } from "../services/workspace-agent-navigation.ts"
import { useWorkspaceAgentSummary } from "../composables/useWorkspaceAgentSummary.ts"
import { incomingShareApiKey, useOptionalPluginService } from "../sdk/index.ts"
import { pendingSessionShare, setPendingSessionShare, takePendingSessionShare, type PendingSessionShare } from "../services/incoming-share.ts"

const client = usePlatformClient()
const props = defineProps<{ sessionId?: string }>()
const { t } = useI18n()
const motion = useNavigationMotion()
const route = useRoute()
const router = useRouter()
const newTerminalWindow = inject(newTerminalWindowKey, undefined)
let disposed = false
onScopeDispose(() => { disposed = true })
const sessionLabel = useSessionLabel()
const account = useAccountSession()
const sessionLimit = useActiveSessionLimit(account)
const fleet = useFleetStore()
const agents = useAgentSessionsStore()
const edits = useCatalogEditsStore()
const providers = useProvidersStore()
const newWindow = useOpenInNewWindow()
const { compact, sessionContext, shellScope } = storeToRefs(useLayoutStore())
const canOpenInNewWindow = computed(() =>
  Boolean(props.sessionId && !shellScope.value.chromeless && newWindow.canOpen({
    mode: "chromeless",
    path: `/sessions/${encodeURIComponent(props.sessionId)}`,
  })),
)
const location = computed(() => props.sessionId ? fleet.findSession(props.sessionId) : fleet.newSessionTarget)
watchImmediate(
  () => [!props.sessionId ? location.value?.machine.id : undefined, location.value?.machine.online] as const,
  ([machineId, online]) => { if (machineId && online) void agents.loadSessionDefaults() },
)
const resourceTarget = useFileTarget(() => location.value?.machine.id)
const view = computed(() => props.sessionId ? agents.views[props.sessionId] : undefined)
const snapshot = computed(() => view.value?.snapshot)
const sessionOrigin = computed(() => snapshot.value?.session.origin)
const { state: originState, open: openOrigin } = useSessionReference(() => {
  const origin = sessionOrigin.value
  return origin ? { kind: origin.ownerAgent ? "owner_agent" : "session", sessionId: origin.sessionId, machineId: origin.machineId } : undefined
})
const originHasStatus = computed(() => Boolean(originState.value.working || originState.value.unread || originState.value.archiveState === "archived" || originState.value.offline))
const workspaceMode = useWorkspaceAgentMode()
const saSummaryStore = useWorkspaceAgentSummary()
const summaryMachineId = computed(() => location.value?.machine.id ?? fleet.targetId)
const isOwnerAgentWorker = computed(() => {
  if (!props.sessionId || !workspaceMode.value || !summaryMachineId.value) return false
  return saSummaryStore.isWorkerSession(summaryMachineId.value, props.sessionId)
})
watchImmediate(
  () => [shellScope.value.chromeless, workspaceMode.value, summaryMachineId.value, !!client.superAgent] as const,
  ([standalone, enabled, machineId, hasSummary]) => {
    if (!standalone || !enabled || !machineId || !hasSummary) return
    if (saSummaryStore.machineState(machineId)?.status === "ready") return
    void saSummaryStore.refreshMachine(machineId, { online: true, unopened: false, api: client.superAgent })
  },
)
const returnToWorkspace = computed(() => {
  if (!props.sessionId || !workspaceMode.value) return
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
  const current = router.currentRoute.value
  return !!props.sessionId && current.name === "session" && current.params.sessionId === props.sessionId && current.query.firstTask === "1"
    && snapshot.value?.turns.some(turn => turn.state === "completed")
})
function dismissFirstTaskHandoff(): void {
  const current = router.currentRoute.value
  if (showFirstTaskHandoff.value) void router.replace({ query: { ...current.query, firstTask: undefined } })
}
const project = createConversationProjector()
const projection = useConversationProjection(() => view.value?.events ?? [], snapshot, project)
const selectUsage = createAgentUsageSelector()
const liveEvents = computed(() => props.sessionId ? agents.liveEvents(props.sessionId) : [])
const usage = computed(() => selectUsage(liveEvents.value))
const run = computed(() => snapshot.value?.runs.at(-1))
const activeTurn = computed(() => snapshot.value?.turns.find(turn => liveTurnStates.includes(turn.state)))
const archiveState = computed(() => snapshot.value?.session.archiveState ?? location.value?.session?.archiveState)
const active = computed(() => !archiveState.value || archiveState.value === "active")
const connected = computed(() => agents.state === "connected")
const machineOnline = computed(() => {
  // The machine target can recover before the account roster catches up.
  if (fleet.localDesktopTarget.online) return true
  return account?.machines.value.find(machine => machine.id === fleet.targetId)?.online ?? location.value?.machine.online
})
useAgentSessionRecovery(() => props.sessionId, () => machineOnline.value)
const connectionStatus = computed<"connected" | "connecting" | "offline" | "error">(() => {
  if (machineOnline.value === false) return "offline"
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
const canResume = computed(() => !snapshot.value?.session.providerSessionId || !!snapshot.value.session.capabilities?.resume)
const canSteer = computed(() => !!snapshot.value?.session.capabilities?.steering && activeTurn.value?.state === "running")
const runActive = computed(() => !!run.value && ["starting", "running"].includes(run.value.state))
const canStop = computed(() => active.value && (runActive.value || snapshot.value?.session.lifecycle === "provisioning"))
const promotedInputIds = computed(() => promotedPendingInputs(snapshot.value, liveEvents.value).map(input => input.id))
const forkWorkspaceId = computed(() => snapshot.value?.session.workspaceId ?? location.value?.workspace?.id)
const canFork = computed(() => active.value && snapshot.value?.session.lifecycle === "ready" && !!snapshot.value.session.capabilities?.fork && !activeTurn.value
  && !snapshot.value.permissions.some(permission => permission.state === "pending")
  && !snapshot.value.elicitations.some(elicitation => elicitation.state === "pending"))
const pendingFork = computed(() => props.sessionId ? Object.values(agents.operations).find(operation => operation.sessionId === props.sessionId && operation.method === "_deskfleet/session/fork") : undefined)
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
const draftKey = computed(() => {
  if (props.sessionId) return props.sessionId
  const target = location.value
  if (!target) return "draft"
  return target.workspace ? `workspace:${target.workspace.id}` : `machine:${target.machine.id}`
})
const { draft, attachments, mentions, canSubmitDraft, canSubmitToSession, submitToSession, createAndSubmit } = useSessionDraft(draftKey, resourceTarget)
const baseBranch = ref<string>()
const baseRevisions = ref<GitPreparationSnapshot["baseRevisions"]>()
const workingDirectory = ref<string>()
const composer = useTemplateRef<InstanceType<typeof SessionComposer>>("composer")
const firstTaskGuide = useTemplateRef<InstanceType<typeof FirstTaskGuide>>("firstTaskGuide")
const pending = computed(() => props.sessionId ? Object.values(agents.operations).filter(operation => operation.sessionId === props.sessionId && operation.error) : [])
const applicationTarget = computed(() => props.sessionId && client.platform !== "web" && location.value?.machine.local && client.applications && snapshot.value?.session.lifecycle === "ready" && (active.value || snapshot.value.session.context === "directory") && location.value.worktree && location.value.worktree.directories.length > 0
  ? { api: client.applications, machineId: location.value.machine.id, worktreeId: location.value.worktree.id } : undefined)
const openWithMenu = ref<InstanceType<typeof OpenWithMenu> | null>(null)
const sessionMenu = useTemplateRef<InstanceType<typeof UiDropdownMenu>>("sessionMenu")
const conversationPane = useTemplateRef<InstanceType<typeof SessionConversationPane>>("conversationPane")
let skipSessionMenuCloseFocus = false
const empty = computed(() => !!props.sessionId && !view.value?.loading && !agents.optimisticInputs[props.sessionId] && !snapshot.value?.inputs.length && !snapshot.value?.elicitations.length && !view.value?.events.some(event => event.kind === "acp" || event.kind === "input") && snapshot.value?.session.lifecycle !== "provisioning" && run.value?.state !== "starting")
// Bind work to the original route instance. A late A → B → A reply
// cannot unlock the replacement view or open its confirmation dialog.
const running = ref(new Set<string>())
const busy = computed(() => running.value.has("lifecycle"))
const sending = computed(() => running.value.has("send") || !!agents.preparingDrafts[draftKey.value])
const forkOpen = ref(false)
const expectedForkTurn = ref<string>()
const renameOpen = ref(false)
const confirmingAction = ref<"stop" | "archive" | "restore" | null>(null)
const sessionLimitOpen = ref(false)
const actionError = shallowRef<unknown>(null)
const draftError = computed(() => actionError.value ?? openWithMenu.value?.launchError ?? (props.sessionId ? agents.draftErrors[props.sessionId] : undefined))
const draftErrorMessage = computed(() => draftError.value instanceof Error ? draftError.value.message : draftError.value ? String(draftError.value) : undefined)
const history = computed(() => view.value ? { view: view.value, store: agents, prepare: project.prepare } : undefined)
const scrollRevision = computed(() => [view.value?.events[0]?.seq, view.value?.events.length, view.value?.syncing])
const faces = useSessionFaces(() => props.sessionId)
const composerDisabled = computed(() => props.sessionId
  ? !canSubmitToSession(props.sessionId)
  : !location.value?.machine.online || !providers.ready || !providers.selectedId)
const paneMotion = computed(() => {
  const current = motion.value
  if (!current || (compact.value && props.sessionId)) return undefined
  return hasPendingSentMessageOrigin() ? { key: current.key, motion: "none" as const } : current
})
watchImmediate([() => props.sessionId, () => fleet.targetId, () => account?.teamId.value], ([id, machineId, teamId], _, onCleanup) => {
  running.value = new Set()
  forkOpen.value = false
  expectedForkTurn.value = undefined
  renameOpen.value = false
  confirmingAction.value = null
  sessionLimitOpen.value = false
  actionError.value = null
  connectionErrorOpen.value = false
  onCleanup(() => {
    if (id) agents.releaseHistory(id)
    const failed = failedIncomingShare.value
    if (!failed || failed.target.sessionId !== id || failed.target.machineId !== machineId || failed.target.teamId !== teamId) return
    failedIncomingShare.value = undefined
    requeueOrDiscardShare(failed.target)
  })
  if (id) {
    baseRevisions.value = undefined
    void agents.open(id)
  }
})
watchImmediate([() => props.sessionId, () => agents.state], ([id, connection], _, onCleanup) => {
  // A dropped channel already clears attendance. Attend again when this view is still mounted.
  if (!id || connection !== "connected") return
  let left = false
  onCleanup(() => { left = true; void agents.leave(id) })
  void agents.attend(id).then(present => { if (left && present) void agents.leave(id) })
})
useSessionRead(() => props.sessionId)
async function action(operation: () => Promise<unknown>, key = "lifecycle"): Promise<void> {
  const owner = running.value
  if (owner.has(key)) return
  owner.add(key)
  actionError.value = null
  try { await operation() } catch (reason) {
    if (!disposed && owner === running.value) {
      if (isActiveSessionLimitError(reason)) sessionLimitOpen.value = true
      else actionError.value = reason
    }
  } finally { owner.delete(key) }
}
function requestRestore(confirm: boolean): void {
  const id = props.sessionId, owner = running.value
  if (!id) return
  void action(async () => {
    const reached = await sessionLimit.isReached()
    if (disposed || running.value !== owner || props.sessionId !== id || archiveState.value !== "archived") return
    if (reached) sessionLimitOpen.value = true
    else if (confirm) confirmingAction.value = "restore"
    else await agents.restore(id)
  })
}
function submit(delivery: "backlog" | "steer"): void {
  if (props.sessionId) {
    if (composerDisabled.value || sending.value || busy.value) return
    const id = props.sessionId
    void action(() => submitToSession(id, delivery, activeTurn.value?.id), "send")
    return
  }
  const target = fleet.newSessionTarget
  if (!target || sending.value || !canSubmitDraft() || !providers.ready || !providers.selectedId) return
  const providerId = providers.selectedId
  const guided = !!firstTaskGuide.value?.guided
  const context = target.workspace ? sessionContext.value : "directory"
  const cwd = context === "directory" ? workingDirectory.value : undefined
  const branch = context === "worktree" && !baseRevisions.value ? baseBranch.value : undefined
  const revisions = context === "worktree" ? baseRevisions.value : undefined
  void action(() => createAndSubmit({
    machineId: target.machine.id,
    async create(title) {
      const created = await agents.create(target.workspace?.id, title, context, providerId, branch, revisions, undefined, { deferStartup: true, ...(cwd ? { cwd } : {}) })
      return { id: created.session.id, provider: created.session.provider, lifecycle: created.session.lifecycle }
    },
    async onTransition(id) {
      void fleet.refreshLocalCatalog().catch(() => undefined)
      const sameTarget = fleet.newSessionTarget?.workspace?.id === target.workspace?.id && fleet.newSessionTarget?.machine.id === target.machine.id
      if (!disposed && router.currentRoute.value.name === "new-session" && sameTarget) {
        await router.push({ name: "session", params: { sessionId: id }, query: guided ? { firstTask: "1" } : undefined })
      }
    },
  }), "send")
}
// A project reply links to the original dialog. Wait for the live subscription so a
// cached reply cannot select an obsolete turn or an identically numbered remote Session.
watchImmediate(() => {
  const turn = route.query.forkTurn
  if (!props.sessionId || route.name !== "session" || route.params.sessionId !== props.sessionId || typeof turn !== "string" || !turn) return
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
  if (origin && props.sessionId && route.name === "session" && route.params.sessionId === props.sessionId) void router.replace(origin)
}
async function showFork(forked: AgentSnapshot, sourceId: string): Promise<void> {
  // Open the child before refreshing the catalog: the fork already exists, and a
  // refresh failure must not reject the dialog into allocating another child.
  if (!disposed && router.currentRoute.value.name === "session" && router.currentRoute.value.params.sessionId === sourceId && props.sessionId === sourceId) {
    const project = returnToWorkspace.value
    const destination = project
      ? workspaceSessionRoute(fleet.targetId, project.params?.workspaceId ?? null, forked.session.id, account?.teamId.value)
      : { name: "session", params: { sessionId: forked.session.id } }
    await router.push(destination)
  }
  void fleet.refreshLocalCatalog().catch(() => undefined)
}
async function fork(context: AgentSessionContext): Promise<void> {
  const sourceId = props.sessionId
  if (!sourceId || busy.value) return
  const owner = running.value
  owner.add("lifecycle")
  try {
    if (expectedForkTurn.value && (pendingFork.value && pendingFork.value.params.expectedTurnId !== expectedForkTurn.value || snapshot.value?.turns.at(-1)?.id !== expectedForkTurn.value)) {
      throw new Error(t("agent.forkStale"))
    }
    const forked = await agents.fork(sourceId, context, expectedForkTurn.value)
    if (owner === running.value) await showFork(forked, sourceId)
  }
  finally { owner.delete("lifecycle") }
}
async function checkOperation(operationId: string): Promise<void> {
  const owner = running.value
  const operation = agents.operations[operationId]
  const result = await agents.checkOperation(operationId)
  if (owner === running.value && operation?.method === "_deskfleet/session/fork" && result) await showFork(result as AgentSnapshot, operation.sessionId!)
}
function openInNewWindow(): void {
  if (!props.sessionId) return
  const machineId = location.value?.machine.id ?? account?.machineId.value ?? fleet.targetId
  newWindow.openRoute(
    { name: "session", params: { sessionId: props.sessionId } },
    { mode: "chromeless", ...(machineId ? { machineId } : {}) },
  )
}
const incomingShare = useOptionalPluginService(incomingShareApiKey)
const consumingIncomingShare = ref(false)
/** Staging retained after a failed attach so the person can retry or discard explicitly. */
const failedIncomingShare = shallowRef<{ target: PendingSessionShare; error: unknown } | undefined>(undefined)
const visibleFailedShare = computed(() => {
  const failed = failedIncomingShare.value
  if (!failed) return undefined
  if (failed.target.teamId !== account?.teamId.value || failed.target.machineId !== fleet.targetId || failed.target.sessionId !== props.sessionId) return undefined
  return failed
})
function discardShareStaging(shareId: string): void {
  void incomingShare?.discard(shareId).catch(() => {})
}
/** Prefer keeping a newer pending share; otherwise re-queue so Retry remains possible. */
function requeueOrDiscardShare(target: PendingSessionShare): void {
  const pending = pendingSessionShare.value
  if (!pending) {
    setPendingSessionShare(target)
    return
  }
  if (pending.shareId !== target.shareId) discardShareStaging(target.shareId)
}
async function consumeIncomingShare(): Promise<void> {
  if (consumingIncomingShare.value || busy.value || !props.sessionId) return
  const target = takePendingSessionShare(account?.teamId.value, fleet.targetId, props.sessionId)
  if (!target) return
  consumingIncomingShare.value = true
  const owner = running.value
  const previousFailed = failedIncomingShare.value
  if (previousFailed && previousFailed.target.shareId !== target.shareId) discardShareStaging(previousFailed.target.shareId)
  failedIncomingShare.value = undefined
  try {
    const files = client.files
    if (!incomingShare || !files?.uploadAttachment) throw new Error(t("share.unavailable"))
    const machineTarget = { kind: "machine" as const, machineId: target.machineId, teamId: target.teamId }
    const blocks: AgentInput["content"] = []
    for (const file of target.files) {
      const uploaded = await files.uploadAttachment({
        target: machineTarget,
        sessionId: target.sessionId,
        name: file.name,
        source: { target: { kind: "local" }, path: file.path },
      })
      blocks.push({
        type: "resource_link",
        uri: uploaded.uri,
        name: uploaded.name,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        size: uploaded.size,
      })
    }
    if (target.message.trim()) blocks.push({ type: "text", text: target.message.trim() })
    if (!blocks.length) throw new Error(t("share.unavailable"))
    await agents.submit(target.sessionId, blocks, "backlog", undefined, null)
    discardShareStaging(target.shareId)
  } catch (reason) {
    if (!disposed && running.value === owner) failedIncomingShare.value = { target, error: reason }
    else requeueOrDiscardShare(target)
  } finally {
    consumingIncomingShare.value = false
  }
}
function retryIncomingShare(): void {
  const failed = visibleFailedShare.value
  if (!failed || consumingIncomingShare.value || busy.value) return
  failedIncomingShare.value = undefined
  setPendingSessionShare(failed.target)
}
function discardFailedIncomingShare(): void {
  const failed = visibleFailedShare.value
  if (!failed) return
  failedIncomingShare.value = undefined
  discardShareStaging(failed.target.shareId)
}
watch([pendingSessionShare, () => props.sessionId, () => fleet.targetId, () => account?.teamId.value, busy, consumingIncomingShare], () => {
  if (pendingSessionShare.value && !consumingIncomingShare.value && !busy.value) void consumeIncomingShare()
}, { immediate: true })
const sessionActionsDisabled = computed(() => !location.value?.machine.online || busy.value || !!pendingFork.value)
/** Offline Machines cannot RPC archive; central force-archive frees Team capacity instead. */
const archiveDisabled = computed(() => busy.value || !!pendingFork.value
  || (!location.value?.machine.online && (!account?.teamId.value || !location.value)))
async function archiveSession(sessionId: string): Promise<void> {
  const target = location.value
  const teamId = account?.teamId.value
  if (target && !target.machine.online && teamId && account) {
    await account.central.forceArchiveSession(teamId, target.machine.id, sessionId)
    const current = agents.sessions[sessionId] ?? snapshot.value?.session ?? target.session
    if (current) agents.applyArchiveState(sessionId, "archived", current.lastEventSeq)
    return
  }
  await agents.archive(sessionId)
}
function confirmSessionAction(): void {
  const kind = confirmingAction.value
  const id = props.sessionId
  confirmingAction.value = null
  if (!kind || !id) return
  void action(() => kind === "archive" ? archiveSession(id) : agents[kind](id))
}
function openSearch(): void {
  skipSessionMenuCloseFocus = true
  conversationPane.value?.openSearch()
}
function onSessionMenuCloseAutoFocus(event: Event): void {
  if (!skipSessionMenuCloseFocus) return
  skipSessionMenuCloseFocus = false
  event.preventDefault()
}
function restoreSessionMenuFocus(event: Event): void { event.preventDefault(); sessionMenu.value?.focusTrigger() }
</script>

<template>
  <SessionHeader :has-actions="!!sessionId && (!!returnToWorkspace || isOwnerAgentWorker || !!snapshot || faces.length > 0)">
    <template v-if="sessionId && location?.session">{{ edits.pendingTitle(sessionId) || snapshot?.session.title || sessionLabel(location.session) }}<ResourcePath :segments="[location.machine.name, ...(location.workspace ? [location.workspace.name] : [])]" /></template>
    <template #actions>
      <div v-if="sessionId && (returnToWorkspace || isOwnerAgentWorker || snapshot || faces.length)" data-session-window-actions class="app-no-drag flex items-center gap-1">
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
          <div class="app-no-drag">
            <UiDropdownMenu ref="sessionMenu" :label="t('agent.sessionActions')" trigger-variant="icon" align="end" :menu-class="sessionOrigin ? 'w-56' : 'w-44'" :prevent-outside-dismiss="!!confirmingAction" :close-auto-focus="onSessionMenuCloseAutoFocus">
              <template #trigger><Ellipsis :size="16" :stroke-width="1.75" aria-hidden="true" /></template>
              <UiMenuItem :icon="Search" data-session-action="search" @select="openSearch">{{ t("agent.contextMenu.search") }}</UiMenuItem>
              <UiMenuItem v-if="canOpenInNewWindow" :icon="ExternalLink" data-session-action="open-in-new-window" @select="openInNewWindow">{{ t("agent.openInNewWindow") }}</UiMenuItem>
              <UiMenuSeparator />
              <UiMenuItem :icon="Pencil" :disabled="sessionActionsDisabled" opens-dialog @select="renameOpen = true">{{ t("agent.rename") }}</UiMenuItem>
              <UiMenuItem v-if="canFork" :icon="GitFork" :disabled="sessionActionsDisabled || forkDisabled" opens-dialog @select="forkOpen = true">{{ t("agent.fork") }}</UiMenuItem>
              <UiMenuItem v-if="canStop" :icon="Square" :disabled="sessionActionsDisabled" @select="confirmingAction = 'stop'">{{ t("agent.stop") }}</UiMenuItem>
              <UiMenuItem v-if="snapshot.session.archiveState === 'archived'" :icon="ArchiveRestore" :disabled="sessionActionsDisabled" @select="requestRestore(true)">{{ t("agent.restore") }}</UiMenuItem>
              <UiMenuItem v-else :icon="Archive" :disabled="archiveDisabled" @select="confirmingAction = 'archive'">{{ t(snapshot.session.archiveState === "archiving" ? "agent.retryArchive" : location?.machine.online === false ? "agent.forceArchive" : "agent.archive") }}</UiMenuItem>
              <template v-if="sessionOrigin">
                <UiMenuSeparator />
                <UiMenuItem :disabled="!originState.canOpen" data-session-action="open-origin" @select="openOrigin()">
                  <span class="min-w-0 flex-1 text-left">
                    <span class="block truncate">{{ t(sessionOrigin.kind === "fork" ? "agent.origin.openForkSource" : "agent.origin.openParent") }}</span>
                    <span class="mt-0.5 block truncate text-xs text-ui-text-muted" :title="originState.title">{{ originState.title }}</span>
                    <span v-if="originState.machineName || originHasStatus" class="mt-1 flex items-center justify-between gap-2 text-[11px] text-ui-text-muted/80">
                      <span v-if="originState.machineName" class="inline-flex min-w-0 items-center gap-1" :title="originState.machineName">
                        <component :is="originState.machineLocal ? Laptop : Monitor" :size="11" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
                        <span class="truncate">{{ originState.machineName }}</span>
                      </span>
                      <span v-if="originHasStatus" class="inline-flex shrink-0 items-center gap-1">
                        <SessionWorkingIndicator v-if="originState.working" :state="originState.working" />
                        <SessionUnreadIndicator v-else-if="originState.unread" :kind="originState.unreadKind || 'completed'" />
                        <Archive v-else-if="originState.archiveState === 'archived'" :size="12" :stroke-width="1.9" class="shrink-0 text-ui-text-muted" :aria-label="t('agent.archivedBadge')" />
                        <Unplug v-if="originState.offline" :size="12" :stroke-width="1.9" class="shrink-0 text-ui-warning" :aria-label="t('machine.offline')" />
                      </span>
                    </span>
                  </span>
                </UiMenuItem>
              </template>
            </UiDropdownMenu>
            <SessionConfirmDialog :action="confirmingAction" :context="snapshot.session.context" @close="confirmingAction = null" @confirm="confirmSessionAction" @close-auto-focus="restoreSessionMenuFocus" />
          </div>
        </template>
        <UserAvatarStack v-if="faces.length" :people="faces" :size="22" :limit="5" :class="snapshot && 'ml-1'" />
      </div>
    </template>
  </SessionHeader>
  <SessionConversationPane
    ref="conversationPane"
    v-navigation-motion="paneMotion"
    :session-id="sessionId"
    :reading-id="sessionId ?? `draft:${draftKey}`"
    :loading="!!sessionId && view?.loading"
    :ready="!sessionId || !!snapshot"
    :revision="scrollRevision"
    :history="history"
    :show-composer="!sessionId || !!location"
    :composer-active="active"
  >
    <template #default="{ focusedEntry }">
      <FirstTaskGuide v-if="!sessionId" ref="firstTaskGuide" :draft-key="draftKey" :creating="sending" @suggest="composer?.focus()" />
      <template v-else>
        <ErrorNotice v-if="draftError && !location" :error="draftError" />
        <ErrorNotice v-if="visibleFailedShare && !location" data-share-failed :error="visibleFailedShare.error">
          <UiButton type="button" size="sm" :disabled="busy || consumingIncomingShare" data-share-retry @click="retryIncomingShare">{{ t("share.retryAttach") }}</UiButton>
          <UiButton type="button" size="sm" variant="ghost" :disabled="consumingIncomingShare" data-share-discard @click="discardFailedIncomingShare">{{ t("share.discardAttach") }}</UiButton>
        </ErrorNotice>
        <p v-if="view?.loading" class="m-auto flex items-center gap-2 text-sm text-ui-text-muted" role="status"><LoaderCircle :size="16" :stroke-width="2" class="animate-spin" aria-hidden="true" />{{ t('agent.loading') }}</p>
        <template v-else-if="snapshot">
          <AgentConversation :events="view!.events" :snapshot="snapshot" :projection="projection" :optimistic-input="agents.optimisticInputs[sessionId]" :resource-target="resourceTarget" :notices="agents.notices[sessionId]" :disabled="!active || !connected || busy || !!view?.syncing || !!view?.error" :can-fork="canFork && !view?.hasLater" :fork-disabled="forkDisabled || !location?.machine.online || busy || !!pendingFork" :locate-entry="focusedEntry" @fork="forkOpen = true" @dismiss-notice="agents.dismissNotice(sessionId!, $event)">
            <template #live><AgentAuthStatus v-if="agents.authStatuses[sessionId]" :status="agents.authStatuses[sessionId]!" /></template>
          </AgentConversation>
          <p v-if="empty" class="m-auto text-sm text-ui-text-muted">{{ t('agent.empty') }}</p>
        </template>
      </template>
    </template>
    <template #outline="{ activeEntry, locateEntry }">
      <AgentOutline v-if="sessionId && snapshot" :paged="view?.hasEarlier || view?.hasLater" :events="view!.events" :snapshot="snapshot" :projection="projection" :active="activeEntry" class="absolute left-1 top-1/2 z-20 max-h-[calc(100%-2rem)] -translate-y-1/2" @select="locateEntry" />
    </template>
    <template #notices>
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
        <UiButton type="button" :disabled="agents.state === 'connecting'" @click="agents.open(sessionId!)">{{ t('agent.reconnect') }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-for="operation in pending" :key="operation.operationId" :title="t('agent.operationPending')" description="" :error="operation.error">
        <UiButton type="button" :disabled="running.has(operation.operationId)" @click="action(() => checkOperation(operation.operationId), operation.operationId)">{{ t('agent.checkResult') }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-if="draftError && (!sessionId || !!location) && !pending.some(operation => operation.error === draftErrorMessage)" :error="draftError" />
      <ErrorNotice v-if="visibleFailedShare && location" data-share-failed :error="visibleFailedShare.error">
        <UiButton type="button" size="sm" :disabled="busy || consumingIncomingShare" data-share-retry @click="retryIncomingShare">{{ t("share.retryAttach") }}</UiButton>
        <UiButton type="button" size="sm" variant="ghost" :disabled="consumingIncomingShare" data-share-discard @click="discardFailedIncomingShare">{{ t("share.discardAttach") }}</UiButton>
      </ErrorNotice>
      <ErrorNotice v-if="!sessionId && location?.machine.online && providers.error" :error="providers.error" />
      <template v-if="sessionId && snapshot">
        <AgentNotice v-if="showFirstTaskHandoff" :text="t('firstTask.handoff.title')" :detail="t('firstTask.handoff.description')">
          <UiButton type="button" size="sm" class="shrink-0" @click="dismissFirstTaskHandoff">{{ t('firstTask.handoff.dismiss') }}</UiButton>
        </AgentNotice>
        <AgentNotice v-if="!active" :text="t(archiveState === 'archived' ? 'agent.archived' : 'agent.archiving')">
          <UiButton v-if="archiveState === 'archived'" size="sm" type="button" class="shrink-0" :disabled="!location?.machine.online || busy" @click="requestRestore(false)">{{ t('agent.restore') }}</UiButton>
        </AgentNotice>
        <ErrorNotice v-if="snapshot.session.lifecycle === 'provision_failed'" :title="t('agent.lifecycle.provision_failed')" :error="snapshot.session.error" />
        <AgentNotice v-else-if="snapshot.session.lifecycle === 'deleting'" tone="progress" :text="t(`agent.lifecycle.${snapshot.session.lifecycle}`)" :detail="snapshot.session.error" />
        <ErrorNotice v-else-if="snapshot.session.error" :error="snapshot.session.error" />
        <AgentNotice v-if="additionalDirectoriesUnavailable" tone="warning" :text="t('agent.additionalDirectoriesUnavailable')" :detail="location?.worktree?.directories[0]?.path" />
        <AgentNotice v-if="run?.state === 'stopping'" tone="progress" :text="t(`agent.runState.${run.state}`)" />
        <AgentNotice v-else-if="resumeUnavailable && !runActive && snapshot.session.lifecycle === 'ready'" :text="t('agent.resumeUnavailable')" />
        <AgentPermissions :permissions="snapshot.permissions" :disabled="!active || !connected || busy || running.has('permission') || !!view?.syncing || !!view?.error" @respond="(id, option) => action(() => agents.respond(sessionId!, id, option), 'permission')" />
        <SessionAllowance :snapshot="snapshot" />
        <AgentBacklog :inputs="snapshot.inputs" :pending-actions="running" :exclude-input-ids="promotedInputIds" :can-steer="canSteer" :disabled="!active || !connected || busy || !!view?.syncing || !!view?.error" @steer="id => action(() => agents.steer(sessionId!, id, activeTurn!.id), `input:${id}`)" @withdraw="id => action(() => agents.withdraw(sessionId!, id), `input:${id}`)" @retry="id => action(() => agents.retry(sessionId!, id), `input:${id}`)" />
      </template>
    </template>
    <template #composer>
      <SessionComposer v-if="active" ref="composer" v-model="draft" v-model:attachments="attachments" v-model:mentions="mentions" v-model:context="sessionContext" v-model:base-branch="baseBranch" v-model:base-revisions="baseRevisions" v-model:cwd="workingDirectory" :location="location" :connection-status="connectionStatus" :connection-error-open="connectionErrorOpen" :usage="sessionId ? usage : undefined" :disabled="composerDisabled" :backlog-only="view?.loading || view?.syncing" :submitting="busy || sending" :show-target="!sessionId" :active-turn="!!activeTurn" :can-steer="canSteer" :can-cancel="!!sessionId && !!activeTurn && activeTurn.state !== 'cancelling' && connected && !busy && !running.has('cancel') && !view?.syncing && !view?.error" @submit="submit" @cancel="sessionId && activeTurn && action(() => agents.cancel(sessionId!, activeTurn!.id), 'cancel')" @toggle-connection-error="connectionErrorOpen = !connectionErrorOpen" />
    </template>
  </SessionConversationPane>
  <RenameSessionDialog v-if="sessionId && renameOpen && snapshot" :key="sessionId" :session-id="sessionId" :title="snapshot.session.title" :disabled="!location?.machine.online" :confirm="title => agents.rename(sessionId!, title)" @close="renameOpen = false" />
  <ForkSessionDialog v-if="sessionId && forkOpen && snapshot" :key="sessionId" :context="forkContext" :allow-worktree="!!forkWorkspaceId" :retrying="!!pendingFork" :disabled="(!pendingFork && !canFork) || forkDisabled || !location?.machine.online || busy" :confirm="fork" @close="closeFork" />
  <SessionLimitDialog v-if="sessionLimitOpen" @close="sessionLimitOpen = false" />
</template>
