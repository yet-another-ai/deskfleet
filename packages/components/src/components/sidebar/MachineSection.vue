<script setup lang="ts">
import {
  Activity,
  ChevronRight,
  Copy,
  EllipsisVertical,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  LocateFixed,
  MessageCircle,
  MonitorPlay,
  SquarePen,
  SquareTerminal,
  Trash2,
  Unplug,
} from "@lucide/vue"
import { computedAsync } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, watch, watchEffect } from "vue"
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from "reka-ui"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import type { AgentSessionSummary, MachineSummary, WorkspaceSummary } from "../../stores/fleet-types.ts"
import { useMachineClient } from "../../composables/usePlatformClient.ts"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useHiddenWorkspaces } from "../../composables/useHiddenWorkspaces.ts"
import { useMachineRuntimes } from "../../composables/useMachineRuntimes.ts"
import { useOpenInNewWindow } from "../../composables/useOpenInNewWindow.ts"
import { useSidebarFilter } from "../../composables/useSidebarFilter.ts"
import { useSidebarFolders } from "../../composables/useSidebarFolders.ts"
import { machineOrderGroup, sessionOrderGroup, useSidebarOrder, workspaceOrderGroup } from "../../composables/useSidebarOrder.ts"
import { useWorkspaceAgentSummary } from "../../composables/useWorkspaceAgentSummary.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import WorkspaceCreateDialog from "../catalog/WorkspaceCreateDialog.vue"
import WorkspaceContextMenu from "../catalog/WorkspaceContextMenu.vue"
import type { SessionActivity } from "../../services/agent-conversation.ts"
import { compareSessionsByRecency } from "../../services/session-preview.ts"
import { isPrivateAgentWorkspace, pushMachineRoute, usesWorkspaceNavigation, workspaceAgentRoute, workspaceSessionRoute } from "../../services/workspace-agent-navigation.ts"
import { computeMachineSidebarSummary, resolveSessionIndicator } from "../../services/workspace-agent-sidebar.ts"
import SessionUnreadIndicator from "./SessionUnreadIndicator.vue"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"
import MachineBatteryIndicator from "./MachineBatteryIndicator.vue"
import { useSidebarReveal } from "./sidebar-locate.ts"
import SidebarReorderRow from "./SidebarReorderRow.vue"
import SidebarSessionRow from "./SidebarSessionRow.vue"
import TreeLink from "./TreeLink.vue"

type SessionIndicatorState = SessionActivity | "archiving"
const MAX_VISIBLE_SESSIONS = 10
const DEFAULT_GROUP = "__default__"
const ICON_BTN = "!h-6 !w-6 rounded-md text-current [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
const CHEVRON_BTN = "flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ui-text-faint ui-motion hover:bg-ui-text/8 hover:text-ui-text"

const props = defineProps<{ machine: MachineSummary }>()
const { t, locale } = useI18n()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const edits = useCatalogEditsStore()
const creation = computed(() => edits.creation.get(props.machine.id))
const layout = useLayoutStore()
const pins = usePinnedSessionsStore()
const terminals = useTerminalsStore()
const route = useRoute()
const router = useRouter()
const account = useAccountSession()
const client = useMachineClient()
const runtimes = useMachineRuntimes()
const sidebarFilter = useSidebarFilter()
const sidebarFolders = useSidebarFolders()
const sidebarOrder = useSidebarOrder()
const hiddenWorkspaces = useHiddenWorkspaces()
const saSummaryStore = useWorkspaceAgentSummary()

const projectHome = computed(() => usesWorkspaceNavigation(client, !!account))
const newWindow = useOpenInNewWindow()
const scope = computed(() => layout.shellScope)
const workspaceScoped = computed(() => scope.value.mode === "workspace" && scope.value.machineId === props.machine.id)
const collapsedScopedFolders = ref(new Set<string>())
const canOpenMachineWindow = computed(() => newWindow.canOpen({ mode: "machine", machineId: props.machine.id }))
const canOpenControlWindow = computed(() => newWindow.canOpen({ mode: "chromeless", path: `/machines/${encodeURIComponent(props.machine.id)}/control` }))
const canOpenDefaultWsWindow = computed(() => newWindow.canOpen({ mode: "workspace", machineId: props.machine.id, workspaceId: null }))
const duplicateMachine = computed(() => Boolean(account?.machines?.value.some(other => other.id !== props.machine.id && other.name === props.machine.name)))
const selectedMachine = computed(() => !account || account.machineId.value === props.machine.id)
const showingHidden = computed(() => hiddenWorkspaces.isShowingHidden(props.machine.id))
const machineItems = computed(() => account?.machines?.value ?? fleet.machines)
const workspaceGroup = computed(() => workspaceOrderGroup(props.machine.id))
const sessionGroup = (workspaceId?: string) => sessionOrderGroup(props.machine.id, workspaceId)
const unopened = computed(() => Boolean(runtimes && !runtimes.opened.has(props.machine.id)))

const addingWorkspace = ref(false)
const openingTerminal = ref(false)
const terminalError = ref<{ workspaceId: string; message: string } | null>(null)

const visibleSession = (s: AgentSessionSummary) => s.archiveState === "active" || s.archiveState === "archiving"
const activeOnly = (items: readonly AgentSessionSummary[], workspaceId?: string) =>
  sidebarOrder.ordered(sessionGroup(workspaceId), items.filter(visibleSession).sort(compareSessionsByRecency))

// Catalog-only entries can belong to archived Sessions; wait for their metadata.
const activeMachineSessions = computed(() => scope.value.allowsUnassignedSessions(props.machine.id) ? activeOnly(props.machine.sessions) : [])
const defaultOwner = computedAsync(async () => {
  const userId = account?.account?.value.user?.id
  if (!projectHome.value || !userId) return
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
})
const defaultSessions = computed(() => {
  if (!scope.value.allowsWorkspace(props.machine.id, null) || !defaultOwner.value) return []
  const workspace = props.machine.workspaces.find(item => isPrivateAgentWorkspace(item)
    && item.directories[0]?.path.split(/[\\/]/u).filter(Boolean).at(-1) === defaultOwner.value)
  return workspace?.sessions.filter(visibleSession).sort(compareSessionsByRecency) ?? []
})
const newProject = computed(() => {
  const currentProject = route.name === "workspace-agent" && selectedMachine.value ? route.params.workspaceId : undefined
  return { name: "new-project", query: { machine: props.machine.id, ...(account?.teamId.value && { team: account.teamId.value }), ...(typeof currentProject === "string" && { fromProject: currentProject }) } }
})
const workspaceItems = computed(() => sidebarOrder.ordered(
  workspaceGroup.value,
  props.machine.workspaces.filter(workspace =>
    (!projectHome.value || !isPrivateAgentWorkspace(workspace))
    && scope.value.allowsWorkspace(props.machine.id, workspace.id),
  ),
))
const activeWorkspaces = computed(() => workspaceItems.value.map(workspace => ({
  ...workspace,
  allSessions: activeOnly(workspace.sessions, workspace.id),
})))
const visibleActiveWorkspaces = computed(() => workspaceScoped.value
  ? activeWorkspaces.value
  : activeWorkspaces.value.filter(workspace => !hiddenWorkspaces.isHidden(props.machine.id, workspace.id)))
const hiddenActiveWorkspaces = computed(() => workspaceScoped.value
  ? []
  : activeWorkspaces.value.filter(workspace => hiddenWorkspaces.isHidden(props.machine.id, workspace.id)))
const sidebarActiveWorkspaces = computed(() => showingHidden.value
  ? [...visibleActiveWorkspaces.value, ...hiddenActiveWorkspaces.value]
  : visibleActiveWorkspaces.value)
const repeatedNames = computed(() => {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { name } of workspaceItems.value) {
    if (seen.has(name)) duplicates.add(name)
    seen.add(name)
  }
  return duplicates
})

const sessionIndicator = (session: { id: string; archiveState?: string }): SessionIndicatorState | false =>
  resolveSessionIndicator(session, agents.isWorking)
const filtering = computed(() => sidebarFilter.filter.value !== "all")
const isPinned = (sessionId: string) => pins.isPinned(props.machine.id, sessionId)
const notPinned = (session: AgentSessionSummary) => !isPinned(session.id)

const stopSaObserver = saSummaryStore.observeMachine(
  () => props.machine.id,
  () => ({
    online: props.machine.online,
    unopened: unopened.value,
    api: unopened.value ? undefined : (runtimes?.opened.get(props.machine.id)?.api?.superAgent ?? client.superAgent),
    machine: account?.machines.value.find(item => item.id === props.machine.id),
    catalogOnChanged: unopened.value ? undefined : client.catalog.onChanged,
  }),
)
onBeforeUnmount(() => { stopSaObserver(); sidebarFilter.counts.delete(props.machine.id) })

watch(
  () => (!unopened.value && fleet.targetId === props.machine.id
    ? saSummaryStore.machineState(props.machine.id)?.sessionArchiveStates
    : undefined),
  states => { if (states) agents.reconcileArchiveStates(states) },
  { immediate: true },
)

const hiddenWorkspaceIds = computed(() => new Set(
  showingHidden.value ? [] : hiddenActiveWorkspaces.value.map(workspace => workspace.id),
))
const sidebarSummary = computed(() => computeMachineSidebarSummary({
  online: props.machine.online,
  unopened: unopened.value,
  filter: sidebarFilter.filter.value,
  hiddenWorkspaceIds: hiddenWorkspaceIds.value,
  defaultSessions: projectHome.value ? defaultSessions.value : [],
  workspaces: sidebarActiveWorkspaces.value,
  unassignedSessions: activeMachineSessions.value,
  sessionIndicator,
  isPinned,
  saSummary: saSummaryStore.machineState(props.machine.id),
}))

watchEffect(() => {
  sidebarFilter.counts.set(props.machine.id, sidebarSummary.value.counts)
})

// Pinned sessions appear solely in PinnedSessions above the tree to avoid duplicate rows.
const unpinnedMachineSessions = computed(() => activeMachineSessions.value.filter(notPinned))
const filterWorkspaces = (items: typeof activeWorkspaces.value) => {
  const summaryMap = sidebarSummary.value.workspaces
  const mapped = items.map(workspace => {
    const unpinned = workspace.allSessions.filter(notPinned)
    const sessions = (summaryMap.get(workspace.id)?.matchedWorkers ?? []).filter(notPinned)
    return { ...workspace, unpinnedSessions: unpinned, sessions }
  })
  return filtering.value
    ? mapped.filter(workspace => Boolean(summaryMap.get(workspace.id)?.matchedSa || workspace.sessions.length > 0))
    : mapped
}
const sessions = computed(() => sidebarSummary.value.unassigned.matched.filter(notPinned))
const workspaces = computed(() => filterWorkspaces(visibleActiveWorkspaces.value))
const revealedHiddenWorkspaces = computed(() => showingHidden.value ? filterWorkspaces(hiddenActiveWorkspaces.value) : [])
const workspaceGroups = computed(() => [
  { hidden: false, items: workspaces.value },
  { hidden: true, items: revealedHiddenWorkspaces.value },
])
const hasHiddenWorkspaces = computed(() => workspaceScoped.value
  ? false
  : (unopened.value ? hiddenWorkspaces.hasHidden(props.machine.id) : hiddenActiveWorkspaces.value.length > 0))
const defaultWorkspaceSessions = computed(() => sidebarSummary.value.defaultWorkspace.matchedWorkers.filter(notPinned))
const defaultWorkspaceVisible = computed(() => workspaceScoped.value
  ? scope.value.allowsWorkspace(props.machine.id, null)
  : (!filtering.value || Boolean(sidebarSummary.value.defaultWorkspace.matchedSa || defaultWorkspaceSessions.value.length > 0)))
const showMachine = computed(() => {
  if (!filtering.value) return true
  const summary = sidebarSummary.value
  if (unopened.value) return summary.unknown || (sidebarFilter.filter.value === "unread" ? summary.counts.unread > 0 : summary.counts.working > 0)
  return (projectHome.value && defaultWorkspaceVisible.value) || sessions.value.length > 0 || workspaces.value.length > 0 || revealedHiddenWorkspaces.value.length > 0
})

const folderKey = (key: string) => `${props.machine.id}:${key}`
const isFolderOpen = (key: string, items: readonly AgentSessionSummary[], hidden = false) =>
  (filtering.value && items.length > 0)
  || (workspaceScoped.value
    ? !collapsedScopedFolders.value.has(key)
    : (hidden ? fleet.expandedHiddenFolders.has(folderKey(key)) : sidebarFolders.isOpen(props.machine.id, key)))
function setFolderOpen(key: string, open: boolean, hidden = false): void {
  if (workspaceScoped.value) {
    if (open) collapsedScopedFolders.value.delete(key)
    else collapsedScopedFolders.value.add(key)
    return
  }
  if (!hidden) { sidebarFolders.setOpen(props.machine.id, key, open); return }
  if (open) fleet.expandedHiddenFolders.add(folderKey(key))
  else fleet.expandedHiddenFolders.delete(folderKey(key))
}
const defaultWorkspaceExpanded = computed(() => isFolderOpen(DEFAULT_GROUP, defaultWorkspaceSessions.value))
const defaultWorkspaceIndicator = computed(() => {
  const row = sidebarSummary.value.defaultWorkspace
  return defaultWorkspaceExpanded.value ? row.saWorking : row.working
})
const defaultWorkspaceUnread = computed(() => {
  const row = sidebarSummary.value.defaultWorkspace
  return defaultWorkspaceExpanded.value ? (row.saUnread ? "completed" as const : false) : row.unread
})
function workspaceIndicator(workspaceId: string, open: boolean): SessionIndicatorState | false {
  const row = sidebarSummary.value.workspaces.get(workspaceId)
  return row ? (open ? row.saWorking : row.working) : false
}
function workspaceUnread(workspaceId: string, open: boolean) {
  const row = sidebarSummary.value.workspaces.get(workspaceId)
  return row ? (open ? (row.saUnread ? "completed" as const : false) : row.unread) : false
}
const workspaceActive = (workspaceId: string) => projectHome.value && route.name === "workspace-agent" && route.params.workspaceId === workspaceId && selectedMachine.value
const workspaceDisplayName = (workspace: { id: string; name: string }) => repeatedNames.value.has(workspace.name) ? `${workspace.name} #${workspace.id}` : workspace.name

watch(showingHidden, visible => {
  if (visible) return
  const prefix = `${props.machine.id}:`
  for (const key of fleet.expandedHiddenFolders) if (key.startsWith(prefix)) fleet.expandedHiddenFolders.delete(key)
})
watch(() => hiddenActiveWorkspaces.value.length, (count, previous) => {
  if (count === 0 && previous > 0 && showingHidden.value) hiddenWorkspaces.setShowingHidden(props.machine.id, false)
})

const activeSessionId = computed(() =>
  route.name === "session" && selectedMachine.value && typeof route.params.sessionId === "string"
    ? route.params.sessionId : undefined,
)
watch([activeSessionId, defaultWorkspaceSessions, sessions, workspaces, revealedHiddenWorkspaces], ([id]) => {
  if (!id) return
  for (const [key, list] of [
    [DEFAULT_GROUP, defaultWorkspaceSessions.value],
    ["", sessions.value],
    ...[...workspaces.value, ...revealedHiddenWorkspaces.value].map(w => [w.id, w.sessions] as const),
  ] as const) {
    if (list.findIndex(s => s.id === id) >= MAX_VISIBLE_SESSIONS) fleet.expandedGroups.add(folderKey(key))
  }
}, { immediate: true })

const isGroupExpanded = (key: string) => fleet.expandedGroups.has(folderKey(key))
const visibleOf = (key: string, items: AgentSessionSummary[]) => isGroupExpanded(key) ? items : items.slice(0, MAX_VISIBLE_SESSIONS)
const toggleGroup = (key: string) => {
  const k = folderKey(key)
  if (!fleet.expandedGroups.delete(k)) fleet.expandedGroups.add(k)
}

useSidebarReveal(target => {
  if (target.kind !== "session" || !selectedMachine.value) return
  const reveal = (key: string, list: readonly AgentSessionSummary[], hidden = false) => {
    const index = list.filter(notPinned).findIndex(s => s.id === target.sessionId)
    if (index < 0) return false
    fleet.collapsedMachineIds.delete(props.machine.id)
    if (hidden) hiddenWorkspaces.setShowingHidden(props.machine.id, true)
    setFolderOpen(key, true, hidden)
    if (index >= MAX_VISIBLE_SESSIONS) fleet.expandedGroups.add(folderKey(key))
    return true
  }
  if (projectHome.value && reveal(DEFAULT_GROUP, defaultSessions.value)) return
  if (reveal("", activeMachineSessions.value)) return
  for (const w of activeWorkspaces.value) if (reveal(w.id, w.allSessions, hiddenWorkspaces.isHidden(props.machine.id, w.id))) return
})

function sessionRoute(sessionId: string, workspaceId: string | null) {
  return projectHome.value ? workspaceSessionRoute(props.machine.id, workspaceId, sessionId, account?.teamId.value) : { name: "session", params: { sessionId } }
}
function openRoute(destination: RouteLocationRaw): void {
  pushMachineRoute(router, account, props.machine.id, destination)
}
const openWorkspace = (workspaceId: string) => openRoute(workspaceAgentRoute(props.machine.id, workspaceId, account?.teamId.value))
function workspaceCreated(id: string): void {
  addingWorkspace.value = false
  if (projectHome.value) openWorkspace(id)
  else startSession(id)
}
function startSession(workspaceId: string | null): void {
  fleet.targetWorkspace(workspaceId)
  openRoute({ name: "new-session" })
}
function availableTerminalDirectory(workspace: WorkspaceSummary): string | undefined {
  // A failed refresh leaves the machine online but its cached directory may be stale.
  if (!props.machine.online || fleet.catalogError !== null || openingTerminal.value) return
  return workspace.directories[0]?.path
}
async function openTerminal(workspace: WorkspaceSummary): Promise<void> {
  const cwd = availableTerminalDirectory(workspace)
  if (!cwd) return
  openingTerminal.value = true
  terminalError.value = null
  try {
    const terminal = await terminals.create({ cwd })
    openRoute({ name: "terminal", params: { terminalId: terminal.id } })
  } catch (reason) {
    terminalError.value = { workspaceId: workspace.id, message: reason instanceof Error ? reason.message : String(reason) }
  } finally {
    openingTerminal.value = false
  }
}

const collapsed = computed(() => unopened.value || (scope.value.showGlobalNavigation && !filtering.value && fleet.isCollapsed(props.machine.id)))
function openMachineInNewWindow(): void {
  const to = projectHome.value
    ? workspaceAgentRoute(props.machine.id, null, account?.teamId?.value)
    : { name: "new-session" }
  newWindow.openRoute(to, { mode: "machine", machineId: props.machine.id })
}
function openControl(tab?: "desktop" | "terminal" | "files" | "system"): void {
  openRoute({
    name: "machine-control",
    params: { machineId: props.machine.id },
    ...(tab ? { query: { tab } } : {}),
  })
}
function openControlInNewWindow(): void {
  newWindow.openRoute(
    { name: "machine-control", params: { machineId: props.machine.id } },
    { mode: "chromeless", machineId: props.machine.id },
  )
}
function openDefaultWorkspaceInNewWindow(): void {
  newWindow.openRoute(
    workspaceAgentRoute(props.machine.id, null, account?.teamId?.value),
    { mode: "workspace", machineId: props.machine.id, workspaceId: null },
  )
}
function toggleMachine(): void {
  const target = unopened.value ? account?.machines.value.find(item => item.id === props.machine.id) : undefined
  if (target && runtimes) runtimes.open(target)
  else fleet.toggleMachine(props.machine.id)
}
function toggleHiddenWorkspaces(): void {
  const next = !showingHidden.value
  hiddenWorkspaces.setShowingHidden(props.machine.id, next)
  if (!next) return
  if (unopened.value) {
    const target = account?.machines.value.find(item => item.id === props.machine.id)
    if (target && runtimes) runtimes.open(target)
  } else if (fleet.isCollapsed(props.machine.id)) {
    fleet.toggleMachine(props.machine.id)
  }
}
const lastSeen = computed(() => props.machine.lastSeen
  ? t("machine.lastSeen", { time: new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(props.machine.lastSeen)) })
  : undefined)
const terminalLink = (terminalId: string) => ({ name: "terminal", params: { terminalId } })
async function closeWorkspaceTerminal(terminalId: string): Promise<void> {
  if (!props.machine.online) return
  try { await terminals.hangup(terminalId) }
  catch (reason) { console.warn("[deskfleet] close terminal failed:", reason) }
}
const machineIndicator = computed(() => collapsed.value ? sidebarSummary.value.machineWorking : false)
const machineHeaderUnread = computed(() => collapsed.value ? sidebarSummary.value.machineUnread : false)
const machineSummaryUnknown = computed(() => sidebarSummary.value.unknown)
</script>

<template>
  <CollapsibleRoot
    v-if="showMachine"
    as="section"
    :data-machine-id="machine.id"
    :data-machine-summary="machineSummaryUnknown ? 'unknown' : undefined"
    :open="!collapsed"
    class="sidebar-machine-group mt-2 first:mt-0"
    @update:open="toggleMachine"
  >
    <div class="sidebar-sticky-header sidebar-sticky-machine" data-sidebar-sticky="machine">
      <UiContextMenu :label="machine.name" menu-class="min-w-48">
        <SidebarReorderRow
          v-slot="{ source }"
          :group="machineOrderGroup"
          :id="machine.id"
          :items="machineItems"
          class="group flex min-h-8 items-center rounded-lg py-1 pl-2.5 pr-1 ui-motion hover:bg-ui-hover"
        >
          <CollapsibleTrigger
            v-bind="source"
            type="button"
            class="flex min-h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1 text-left text-[13px] font-medium text-ui-text-muted ui-motion group-hover:text-ui-text"
          >
            <span class="min-w-0 flex-1 truncate" :title="duplicateMachine ? machine.name + ' #' + machine.id : undefined">{{ machine.name }}</span>
            <small v-if="duplicateMachine" class="shrink-0 text-xs text-ui-text-muted">#{{ machine.id }}</small>
            <span v-if="machine.local" class="inline-flex shrink-0 items-center text-ui-text-muted" :title="t('machine.local')">
              <LocateFixed :size="13" :stroke-width="1.75" aria-hidden="true" />
              <span class="sr-only">{{ t("machine.local") }}</span>
            </span>
            <span v-if="!machine.online" class="inline-flex shrink-0 items-center text-ui-warning" :title="lastSeen ?? t('machine.offline')">
              <Unplug :size="14" :stroke-width="1.75" aria-hidden="true" />
              <span class="sr-only">{{ t("machine.offline") }}</span>
            </span>
            <MachineBatteryIndicator :machine-id="machine.id" :online="machine.online" />
            <SessionWorkingIndicator v-if="machineIndicator" :state="machineIndicator" />
            <SessionUnreadIndicator v-if="machineHeaderUnread" :kind="machineHeaderUnread" />
          </CollapsibleTrigger>
          <div class="flex shrink-0 items-center gap-0.5">
            <UiButton
              v-if="client.mobile && (showingHidden || hasHiddenWorkspaces)"
              data-machine-toggle-hidden
              variant="ghost"
              size="icon"
              class="!h-6 !w-6 rounded-md text-ui-text-faint [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
              :label="t(showingHidden ? 'machine.hideHiddenWorkspaces' : 'machine.showHiddenWorkspaces')"
              :aria-pressed="showingHidden"
              @click="toggleHiddenWorkspaces"
            >
              <component :is="showingHidden ? EyeOff : Eye" :size="14" :stroke-width="1.75" aria-hidden="true" />
            </UiButton>
            <div
              v-if="!workspaceScoped && (projectHome || machine.online)"
              class="flex shrink-0 items-center text-ui-text-faint ui-motion can-hover:max-w-0 can-hover:overflow-hidden can-hover:op-0 can-hover:pointer-events-none group-hover:max-w-8 group-hover:op-100 group-hover:pointer-events-auto group-has-[:focus-visible]:max-w-8 group-has-[:focus-visible]:op-100 group-has-[:focus-visible]:pointer-events-auto"
            >
              <UiButton
                :data-new-project="projectHome ? '' : undefined"
                variant="ghost"
                size="icon"
                :class="ICON_BTN"
                :title="projectHome ? t('superAgent.newProject') : undefined"
                :label="projectHome ? t('superAgent.newProject') : t('machine.addWorkspace')"
                :placeholder="false"
                :disabled="projectHome ? !machine.online : (unopened || !fleet.canManageCatalog)"
                @click="projectHome ? openRoute(newProject) : (addingWorkspace = true)"
              >
                <FolderPlus :size="14" :stroke-width="1.75" aria-hidden="true" />
              </UiButton>
            </div>
            <UiContextMenu
              :label="t(machine.local ? 'machine.localControl' : 'machine.remoteControl')"
              trigger-class="flex"
              menu-class="w-48"
            >
              <TreeLink
                :machine-id="machine.id"
                :to="{ name: 'machine-control', params: { machineId: machine.id } }"
                :icon="machine.local ? SquareTerminal : MonitorPlay"
                :label="t(machine.local ? 'machine.localControl' : 'machine.remoteControl')"
                :depth="0"
                compact
                data-machine-control-trigger
              />
              <template #menu>
                <UiMenuItem
                  v-if="canOpenControlWindow"
                  :icon="ExternalLink"
                  data-machine-control-action="open-in-new-window"
                  @select="openControlInNewWindow"
                >{{ t("agent.openInNewWindow") }}</UiMenuItem>
                <UiMenuSeparator v-if="canOpenControlWindow" />
                <UiMenuItem
                  v-if="!machine.local && machine.desktop"
                  :icon="MonitorPlay"
                  data-machine-control-action="desktop"
                  @select="openControl('desktop')"
                >{{ t("remoteControl.desktop") }}</UiMenuItem>
                <UiMenuItem
                  :icon="SquareTerminal"
                  data-machine-control-action="terminal"
                  @select="openControl('terminal')"
                >{{ t("terminal.tabs") }}</UiMenuItem>
                <UiMenuItem
                  :icon="FolderSync"
                  data-machine-control-action="files"
                  @select="openControl('files')"
                >{{ t("files.title") }}</UiMenuItem>
                <UiMenuItem
                  :icon="Activity"
                  data-machine-control-action="system"
                  @select="openControl('system')"
                >{{ t("systemStatus.title") }}</UiMenuItem>
              </template>
            </UiContextMenu>
            <CollapsibleTrigger type="button" tabindex="-1" aria-hidden="true" :class="CHEVRON_BTN">
              <ChevronRight :size="14" :stroke-width="1.75" class="ui-motion" :class="!collapsed && 'rotate-90'" aria-hidden="true" />
            </CollapsibleTrigger>
          </div>
        </SidebarReorderRow>
        <template #menu>
          <UiMenuItem
            v-if="canOpenMachineWindow"
            :icon="ExternalLink"
            class="whitespace-nowrap"
            data-machine-action="open-in-new-window"
            @select="openMachineInNewWindow"
          >{{ t("agent.openInNewWindow") }}</UiMenuItem>
          <UiMenuSeparator v-if="canOpenMachineWindow" />
          <UiMenuItem
            v-if="!workspaceScoped && (projectHome || machine.online)"
            :icon="FolderPlus"
            class="whitespace-nowrap"
            :disabled="projectHome ? !machine.online : (unopened || !fleet.canManageCatalog)"
            data-machine-action="add-workspace"
            @select="projectHome ? openRoute(newProject) : (addingWorkspace = true)"
          >{{ t(projectHome ? "superAgent.newProject" : "machine.addWorkspace") }}</UiMenuItem>
          <UiMenuItem
            :icon="SquarePen"
            class="whitespace-nowrap"
            :disabled="!machine.online"
            data-machine-action="new-session"
            @select="startSession(workspaceScoped ? (scope.workspaceId ?? null) : null)"
          >{{ t("workspace.newSession") }}</UiMenuItem>
          <UiMenuItem
            :icon="machine.local ? SquareTerminal : MonitorPlay"
            class="whitespace-nowrap"
            data-machine-action="open-control"
            @select="openRoute({ name: 'machine-control', params: { machineId: machine.id } })"
          >{{ t(machine.local ? "machine.localControl" : "machine.remoteControl") }}</UiMenuItem>
          <template v-if="!workspaceScoped">
            <UiMenuSeparator />
            <UiMenuItem :icon="showingHidden ? EyeOff : Eye" class="whitespace-nowrap" :disabled="!showingHidden && !hasHiddenWorkspaces" data-machine-action="toggle-hidden-workspaces" :data-machine-id="machine.id" @select="(showingHidden || hasHiddenWorkspaces) && toggleHiddenWorkspaces()">{{ t(showingHidden ? "machine.hideHiddenWorkspaces" : "machine.showHiddenWorkspaces") }}</UiMenuItem>
          </template>
        </template>
      </UiContextMenu>
    </div>
    <div class="sidebar-sticky-fade sidebar-sticky-fade-machine" aria-hidden="true" />
    <WorkspaceCreateDialog v-if="addingWorkspace" @created="workspaceCreated" @cancel="addingWorkspace = false" />
    <p v-else-if="creation?.error" role="alert" class="mx-2.5 my-1 text-xs text-ui-danger">
      {{ creation.error }} <button type="button" :disabled="!fleet.canManageCatalog" @click="addingWorkspace = true">{{ t("folderPicker.retry") }}</button>
    </p>
    <p v-else-if="creation?.pending" role="status" class="mx-2.5 my-1 truncate text-xs text-ui-text-muted">{{ creation.draft.name }} · {{ t("catalog.saving") }}</p>

    <CollapsibleContent as="ul" class="m-0 mt-1 flex list-none flex-col gap-1 p-0">
      <CollapsibleRoot
        v-if="projectHome && defaultWorkspaceVisible"
        :open="defaultWorkspaceExpanded"
        as="li"
        data-default-workspace
        class="sidebar-folder-group flex flex-col"
        @update:open="setFolderOpen(DEFAULT_GROUP, $event)"
      >
        <div class="sidebar-sticky-header sidebar-sticky-folder" data-sidebar-sticky="folder">
          <UiContextMenu :label="t('superAgent.defaultWorkspace')" menu-class="w-48">
            <div class="group/default flex min-h-8 items-center rounded-lg py-1 pl-4 pr-1 ui-motion" :class="route.name === 'workspace-agent' && !route.params.workspaceId && selectedMachine ? 'ui-nav-active hover:bg-ui-accent/20' : 'text-ui-text hover:bg-ui-hover'">
              <button type="button" data-open-default-workspace class="flex min-h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pr-1 text-left text-[13px] text-current ui-motion" @click="openRoute(workspaceAgentRoute(machine.id, null, account?.teamId.value))">
                <MessageCircle :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{{ t("superAgent.defaultWorkspace") }}</span>
                <SessionWorkingIndicator v-if="defaultWorkspaceIndicator" :state="defaultWorkspaceIndicator" />
                <SessionUnreadIndicator v-else-if="defaultWorkspaceUnread" :kind="defaultWorkspaceUnread" />
              </button>
              <CollapsibleTrigger v-if="defaultWorkspaceSessions.length" type="button" :aria-label="t('superAgent.toggleSessions', { name: t('superAgent.defaultWorkspace') })" :class="CHEVRON_BTN">
                <ChevronRight :size="14" :stroke-width="1.75" class="ui-motion" :class="defaultWorkspaceExpanded && 'rotate-90'" aria-hidden="true" />
              </CollapsibleTrigger>
            </div>
            <template #menu>
              <UiMenuItem v-if="canOpenDefaultWsWindow" :icon="ExternalLink" data-default-workspace-action="open-in-new-window" @select="openDefaultWorkspaceInNewWindow">{{ t("agent.openInNewWindow") }}</UiMenuItem>
              <UiMenuItem :icon="MessageCircle" data-default-workspace-action="open" @select="openRoute(workspaceAgentRoute(machine.id, null, account?.teamId.value))">{{ t("contextMenu.open") }}</UiMenuItem>
              <UiMenuItem :icon="SquarePen" :disabled="!machine.online" data-default-workspace-action="new-session" @select="startSession(null)">{{ t("workspace.newSession") }}</UiMenuItem>
            </template>
          </UiContextMenu>
        </div>
        <div class="sidebar-sticky-fade sidebar-sticky-fade-folder" aria-hidden="true" />
        <CollapsibleContent as="ul" class="m-0 mt-1 flex list-none flex-col gap-1 p-0 empty:hidden">
          <li v-for="session in visibleOf(DEFAULT_GROUP, defaultWorkspaceSessions)" :key="session.id" class="sidebar-session-row" :data-sidebar-session="session.id" :data-sidebar-session-active="activeSessionId === session.id ? 'true' : undefined">
            <SidebarSessionRow :machine-id="machine.id" :machine-name="machine.name" :session="session" :online="machine.online" project-worker :unread-override="sidebarSummary.workerUnreadById.get(session.id)" :working-override="sidebarSummary.workerWorkingById.get(session.id)" :to="sessionRoute(session.id, null)" />
          </li>
          <li v-if="defaultWorkspaceSessions.length > MAX_VISIBLE_SESSIONS">
            <button type="button" class="ui-nav-item w-full pl-[41px] pr-2.5 text-left text-xs text-ui-text-faint hover:text-ui-text" @click="toggleGroup(DEFAULT_GROUP)">
              {{ isGroupExpanded(DEFAULT_GROUP) ? t('sidebar.showFewerSessions') : t('sidebar.showMoreSessions', { count: defaultWorkspaceSessions.length - MAX_VISIBLE_SESSIONS }) }}
            </button>
          </li>
        </CollapsibleContent>
      </CollapsibleRoot>

      <CollapsibleRoot
        v-if="sessions.length > 0"
        v-slot="{ open }"
        as="li"
        :open="isFolderOpen('', sessions)"
        class="sidebar-folder-group flex flex-col"
        :class="projectHome && 'order-last'"
        @update:open="setFolderOpen('', $event)"
      >
        <div class="sidebar-sticky-header sidebar-sticky-folder" data-sidebar-sticky="folder">
          <UiContextMenu :label="t(projectHome ? 'superAgent.machineNav.unassigned' : 'sidebar.chat')" menu-class="w-44">
            <div class="group/chat flex min-h-8 items-center rounded-lg py-1 pl-4 pr-1 ui-motion hover:bg-ui-hover">
              <CollapsibleTrigger
                type="button"
                :data-unassigned-sessions="projectHome ? '' : undefined"
                :aria-label="t(projectHome ? 'superAgent.machineNav.unassigned' : 'sidebar.chat')"
                class="flex min-h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pr-1 text-left text-[13px] text-ui-text ui-motion"
              >
                <MessageCircle :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{{ t(projectHome ? "superAgent.machineNav.unassigned" : "sidebar.chat") }}</span>
                <SessionWorkingIndicator v-if="!open && sidebarSummary.unassigned.working" :state="sidebarSummary.unassigned.working" />
                <SessionUnreadIndicator v-else-if="!open && sidebarSummary.unassigned.unread" :kind="sidebarSummary.unassigned.unread" />
              </CollapsibleTrigger>
              <div class="flex shrink-0 items-center gap-0.5">
                <div class="flex shrink-0 items-center gap-0.5 text-ui-text-faint ui-motion can-hover:max-w-0 can-hover:overflow-hidden can-hover:op-0 can-hover:pointer-events-none group-hover/chat:max-w-7 group-hover/chat:op-100 group-hover/chat:pointer-events-auto group-has-[:focus-visible]/chat:max-w-7 group-has-[:focus-visible]/chat:op-100 group-has-[:focus-visible]/chat:pointer-events-auto">
                  <UiButton variant="ghost" size="icon" :label="t('workspace.newSession')" :class="ICON_BTN" :disabled="!machine.online" @click="startSession(null)">
                    <SquarePen :size="14" :stroke-width="1.75" aria-hidden="true" />
                  </UiButton>
                </div>
                <CollapsibleTrigger type="button" tabindex="-1" aria-hidden="true" :class="CHEVRON_BTN">
                  <ChevronRight :size="14" :stroke-width="1.75" class="ui-motion" :class="open && 'rotate-90'" aria-hidden="true" />
                </CollapsibleTrigger>
              </div>
            </div>
            <template #menu>
              <UiMenuItem :icon="SquarePen" :disabled="!machine.online" data-chat-group-action="new-session" @select="startSession(null)">{{ t("workspace.newSession") }}</UiMenuItem>
            </template>
          </UiContextMenu>
        </div>
        <div class="sidebar-sticky-fade sidebar-sticky-fade-folder" aria-hidden="true" />
        <CollapsibleContent as="ul" class="m-0 mt-1 flex list-none flex-col gap-1 p-0 empty:hidden">
          <SidebarReorderRow v-for="session in visibleOf('', sessions)" :key="session.id" v-slot="{ source }" as="li" :group="sessionGroup()" :id="session.id" :items="unpinnedMachineSessions" class="sidebar-session-row" :data-sidebar-session="session.id" :data-sidebar-session-active="activeSessionId === session.id ? 'true' : undefined">
            <SidebarSessionRow :machine-id="machine.id" :machine-name="machine.name" :session="session" :online="machine.online" :drag-source="source" :unread-override="sidebarSummary.workerUnreadById.get(session.id)" :working-override="sidebarSummary.workerWorkingById.get(session.id)" :to="sessionRoute(session.id, null)" />
          </SidebarReorderRow>
          <li v-if="sessions.length > MAX_VISIBLE_SESSIONS">
            <button type="button" class="ui-nav-item w-full pl-[41px] pr-2.5 text-left text-xs text-ui-text-faint hover:text-ui-text" @click="toggleGroup('')">
              {{ isGroupExpanded('') ? t('sidebar.showFewerSessions') : t('sidebar.showMoreSessions', { count: sessions.length - MAX_VISIBLE_SESSIONS }) }}
            </button>
          </li>
        </CollapsibleContent>
      </CollapsibleRoot>

      <li v-if="!projectHome && !filtering && activeWorkspaces.length === 0 && activeMachineSessions.length === 0" class="flex min-h-8 items-center py-1 pl-6 pr-2.5 text-ui-text-faint">
        {{ t("machine.noWorkspaces") }}
      </li>

      <template v-for="group in workspaceGroups" :key="String(group.hidden)">
        <li v-if="group.hidden && group.items.length" data-hidden-workspaces-header class="mt-1.5 flex items-center gap-1.5 pl-4 pr-2.5 pt-1 text-[11px] font-medium text-ui-text-faint">
          <EyeOff :size="12" aria-hidden="true" />
          <span>{{ t("workspace.hiddenSection") }}</span>
        </li>
        <CollapsibleRoot
          v-for="workspace in group.items"
          :key="workspace.id"
          v-slot="{ open }"
          as="li"
          :data-workspace-id="workspace.id"
          :data-project-workspace="projectHome ? workspace.id : undefined"
          :data-workspace-hidden="group.hidden ? 'true' : undefined"
          :open="isFolderOpen(workspace.id, workspace.sessions, group.hidden)"
          class="sidebar-folder-group flex flex-col"
          @update:open="setFolderOpen(workspace.id, $event, group.hidden)"
        >
          <div class="sidebar-sticky-header sidebar-sticky-folder" data-sidebar-sticky="folder">
            <WorkspaceContextMenu v-slot="{ openActions }" :workspace-id="workspace.id" :machine-id="machine.id" :name="workspace.name" :directories="workspace.directories" :trusted="workspace.trusted" :disabled="!machine.online || !fleet.canManageCatalog">
              <SidebarReorderRow
                v-slot="{ source }"
                :group="workspaceGroup"
                :id="workspace.id"
                :items="visibleActiveWorkspaces"
                :disabled="group.hidden"
                class="workspace-row group/ws flex min-h-8 items-center rounded-lg py-1 pl-4 pr-1 ui-motion"
                :class="[group.hidden && 'border border-dashed border-ui-border-strong/70 opacity-75 hover:opacity-100', workspaceActive(workspace.id) ? 'ui-nav-active opacity-100 hover:bg-ui-accent/20' : 'hover:bg-ui-hover']"
              >
                <component
                  :is="projectHome ? 'button' : CollapsibleTrigger"
                  v-bind="source"
                  type="button"
                  :data-open-project="projectHome ? '' : undefined"
                  :title="projectHome ? workspace.directories[0]?.path : undefined"
                  :aria-label="projectHome ? undefined : (edits.pendingWorkspaceName(workspace.id) || workspace.name)"
                  :aria-busy="edits.workspaces.get(workspace.id)?.pending"
                  class="flex min-h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pr-1 text-left text-[13px] ui-motion"
                  :class="workspaceActive(workspace.id) ? 'text-current' : (group.hidden ? 'text-ui-text-muted' : 'text-ui-text')"
                  @click="projectHome && openWorkspace(workspace.id)"
                >
                  <EyeOff v-if="group.hidden" :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
                  <component :is="open ? FolderOpen : Folder" v-else :size="15" :stroke-width="1.75" class="shrink-0" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate">{{ edits.pendingWorkspaceName(workspace.id) || workspace.name }}</span>
                  <span v-if="repeatedNames.has(workspace.name)" class="shrink-0 pr-1 text-xs text-ui-text-muted">#{{ workspace.id }}</span>
                  <span v-if="group.hidden" data-workspace-hidden-badge class="ui-badge shrink-0">{{ t("workspace.hiddenBadge") }}</span>
                  <SessionWorkingIndicator v-if="workspaceIndicator(workspace.id, open)" :state="workspaceIndicator(workspace.id, open)" />
                  <SessionUnreadIndicator v-else-if="workspaceUnread(workspace.id, open)" :kind="workspaceUnread(workspace.id, open) || 'completed'" />
                </component>
                <div class="flex shrink-0 items-center gap-0.5">
                  <div class="flex shrink-0 items-center gap-0.5 text-ui-text-faint ui-motion can-hover:max-w-0 can-hover:overflow-hidden can-hover:op-0 can-hover:pointer-events-none group-hover/ws:max-w-20 group-hover/ws:op-100 group-hover/ws:pointer-events-auto group-has-[:focus-visible]/ws:max-w-20 group-has-[:focus-visible]/ws:op-100 group-has-[:focus-visible]/ws:pointer-events-auto">
                    <UiButton variant="ghost" size="icon" :label="t('workspace.openDefaultTerminal')" :class="ICON_BTN" :disabled="!availableTerminalDirectory(workspace)" @click="openTerminal(workspace)">
                      <SquareTerminal :size="14" :stroke-width="1.75" aria-hidden="true" />
                    </UiButton>
                    <UiButton variant="ghost" size="icon" :label="t('workspace.newSession')" :class="ICON_BTN" :disabled="!machine.online" @click="startSession(workspace.id)">
                      <SquarePen :size="14" :stroke-width="1.75" aria-hidden="true" />
                    </UiButton>
                    <UiButton v-if="client.mobile" data-workspace-menu-trigger variant="ghost" size="icon" :label="t('workspace.actions')" :class="ICON_BTN" @click.stop="openActions($event)">
                      <EllipsisVertical :size="14" :stroke-width="1.75" aria-hidden="true" />
                    </UiButton>
                  </div>
                  <CollapsibleTrigger type="button" :tabindex="projectHome ? undefined : -1" :aria-hidden="projectHome ? undefined : 'true'" :aria-label="projectHome ? t('superAgent.toggleSessions', { name: workspaceDisplayName(workspace) }) : undefined" :class="CHEVRON_BTN">
                    <ChevronRight :size="14" :stroke-width="1.75" class="ui-motion" :class="open && 'rotate-90'" aria-hidden="true" />
                  </CollapsibleTrigger>
                </div>
              </SidebarReorderRow>
            </WorkspaceContextMenu>
          </div>
          <div class="sidebar-sticky-fade sidebar-sticky-fade-folder" aria-hidden="true" />
          <p v-if="terminalError?.workspaceId === workspace.id" role="alert" class="m-0 mt-1 break-words px-2.5 text-xs text-ui-danger">{{ terminalError.message }}</p>
          <CollapsibleContent as="ul" class="m-0 mt-1 flex list-none flex-col gap-1 p-0 empty:hidden">
            <template v-if="!filtering">
              <li v-for="terminal in workspace.terminals" :key="terminal.id" class="sidebar-session-row" :data-sidebar-terminal="terminal.id">
                <UiContextMenu :label="terminal.title" menu-class="w-48">
                  <TreeLink :machine-id="machine.id" :to="terminalLink(terminal.id)" :icon="SquareTerminal" :label="terminal.title" :depth="2" />
                  <template #menu>
                    <UiMenuItem :icon="SquareTerminal" data-sidebar-terminal-action="open" @select="openRoute(terminalLink(terminal.id))">{{ t("contextMenu.open") }}</UiMenuItem>
                    <UiMenuItem v-if="terminal.cwd" :icon="Copy" data-sidebar-terminal-action="copy-cwd" @select="copyClipboardText(terminal.cwd)">{{ t("contextMenu.copyDirectory") }}</UiMenuItem>
                    <UiMenuSeparator />
                    <UiMenuItem :icon="Trash2" danger :disabled="!machine.online" data-sidebar-terminal-action="close" @select="closeWorkspaceTerminal(terminal.id)">{{ t("contextMenu.closeTerminal") }}</UiMenuItem>
                  </template>
                </UiContextMenu>
              </li>
            </template>
            <SidebarReorderRow v-for="session in visibleOf(workspace.id, workspace.sessions)" :key="session.id" v-slot="{ source }" as="li" :group="sessionGroup(workspace.id)" :id="session.id" :items="workspace.unpinnedSessions" class="sidebar-session-row" :data-sidebar-session="session.id" :data-sidebar-session-active="activeSessionId === session.id ? 'true' : undefined">
              <SidebarSessionRow :machine-id="machine.id" :machine-name="machine.name" :session="session" :online="machine.online" :project-worker="projectHome" :drag-source="source" :unread-override="sidebarSummary.workerUnreadById.get(session.id)" :working-override="sidebarSummary.workerWorkingById.get(session.id)" :to="sessionRoute(session.id, workspace.id)" />
            </SidebarReorderRow>
            <li v-if="workspace.sessions.length > MAX_VISIBLE_SESSIONS">
              <button type="button" class="ui-nav-item w-full pl-[41px] pr-2.5 text-left text-xs text-ui-text-faint hover:text-ui-text" @click="toggleGroup(workspace.id)">
                {{ isGroupExpanded(workspace.id) ? t('sidebar.showFewerSessions') : t('sidebar.showMoreSessions', { count: workspace.sessions.length - MAX_VISIBLE_SESSIONS }) }}
              </button>
            </li>
          </CollapsibleContent>
        </CollapsibleRoot>
      </template>
    </CollapsibleContent>
  </CollapsibleRoot>
</template>
