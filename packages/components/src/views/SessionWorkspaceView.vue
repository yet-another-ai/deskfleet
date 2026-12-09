<script setup lang="ts">
import { MessageSquare, MonitorPlay } from "@lucide/vue"
import { StorageSerializers, useLocalStorage, type RemovableRef } from "@vueuse/core"
import type { SerializedDockview } from "dockview-vue"
import { computed, defineAsyncComponent, effectScope, nextTick, onScopeDispose, ref, toRaw, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import WindowManager from "../components/chrome/WindowManager.vue"
import type {
  WindowAction,
  WindowItem,
  WindowManagerHandle,
} from "../components/chrome/window-manager-types.ts"
import GithubIcon from "../components/common/GithubIcon.vue"
import SessionDesktopPanel from "../components/desktop/SessionDesktopPanel.vue"
import ChangesPanel from "../components/details/ChangesPanel.vue"
import GithubPanel from "../components/details/GithubPanel.vue"
import SessionPreviewWindow from "../components/session/SessionPreviewWindow.vue"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useSessionLabel } from "../composables/useSessionLabel.ts"
import type { WindowHostContext } from "../sdk/windows.ts"
import { previewDefaultTitle } from "../services/preview.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore, type SessionWindowRequest } from "../stores/layout.ts"
import { pendingPreviewLocate } from "../stores/previews.ts"
import { useTerminalsStore } from "../stores/terminals.ts"

interface PreviewEntry {
  id: string
  request: SessionWindowRequest
}

const props = withDefaults(defineProps<{
  sessionId?: string
  workspaceAgent?: boolean
  workspaceId?: string
  compact?: boolean
}>(), {
  compact: undefined,
})

const { t } = useI18n()
const platformClient = usePlatformClient()
const account = useAccountSession()
const fleet = useFleetStore()
const layout = useLayoutStore()
const terminals = useTerminalsStore()
const sessionLabel = useSessionLabel()
const SessionView = defineAsyncComponent(() => import("./SessionView.vue"))
const WorkspaceEntryView = defineAsyncComponent(() => import("./WorkspaceEntryView.vue"))

const manager = useTemplateRef<WindowManagerHandle>("manager")
const sessionLocation = computed(() => props.sessionId ? fleet.findSession(props.sessionId) : null)
const workspaceLocation = computed(() => props.workspaceAgent && props.workspaceId ? fleet.findWorkspace(props.workspaceId) : null)
const githubRepositories = computed(() =>
  props.sessionId
    ? sessionLocation.value?.workspace?.githubRepositories
    : workspaceLocation.value?.workspace.githubRepositories,
)
const surfaceStorageKey = computed(() =>
  props.sessionId
    ? props.sessionId
    : props.workspaceAgent
      ? `workspace-agent:${props.workspaceId ?? "__default__"}`
      : undefined,
)
const activeMachine = computed(() =>
  props.sessionId
    ? sessionLocation.value?.machine
    : workspaceLocation.value?.machine ?? (props.workspaceAgent ? fleet.findMachine(fleet.targetId) : undefined),
)
const activeTeamId = computed(() =>
  account?.machines.value.find(item => item.id === activeMachine.value?.id)?.teamId ?? fleet.catalog?.teamId,
)
const hostContext = computed<WindowHostContext | undefined>(() => {
  if (!surfaceStorageKey.value) return undefined
  const machine = activeMachine.value
  const resolvedWorkspaceId = props.sessionId ? sessionLocation.value?.workspace?.id : props.workspaceId
  const resolvedWorktreeId = props.sessionId ? sessionLocation.value?.worktree?.id : undefined
  return {
    surface: props.workspaceAgent ? "workspace-agent" : "session",
    scopeId: surfaceStorageKey.value,
    platform: platformClient.platform,
    mobile: Boolean(platformClient.mobile),
    machine: machine
      ? {
          id: machine.id,
          name: machine.name,
          local: Boolean(machine.local),
          online: machine.online,
          currentTarget: machine.id === fleet.targetId,
          teamId: activeTeamId.value ?? undefined,
        }
      : undefined,
    workspaceId: resolvedWorkspaceId,
    worktreeId: resolvedWorktreeId,
    sessionId: props.sessionId,
  }
})
const chatTitle = computed(() => {
  if (props.workspaceAgent) {
    return props.workspaceId
      ? (workspaceLocation.value?.workspace.name ?? t("superAgent.workspace"))
      : t("superAgent.defaultWorkspace")
  }
  return sessionLocation.value ? sessionLabel(sessionLocation.value.session) : t("panel.chat")
})
const chatTooltip = computed(() => {
  if (props.workspaceAgent) {
    const machineName = workspaceLocation.value?.machine.name ?? fleet.findMachine(fleet.targetId)?.name
    const label = props.workspaceId ? workspaceLocation.value?.workspace.name : t("superAgent.defaultWorkspace")
    return [machineName, label].filter(Boolean).join(" / ") || undefined
  }
  const location = sessionLocation.value ?? fleet.newSessionTarget
  return location ? [location.machine.name, location.workspace?.name].filter(Boolean).join(" / ") : undefined
})

const desktopStorageKey = (id: string) => `deskfleet.window-layout-v4:${id}`
const mobileGithubKey = (id: string) => `deskfleet.mobile-github-tab:${id}`
const surfaceKey = computed(() => surfaceStorageKey.value ?? "__draft__")

const githubOpen = ref(false)
const previews = ref<PreviewEntry[]>([])
let surfaceStorageScope = effectScope()
let mobileGithubStore: RemovableRef<boolean> | undefined
onScopeDispose(() => surfaceStorageScope.stop())

watch(surfaceStorageKey, key => {
  surfaceStorageScope.stop()
  surfaceStorageScope = effectScope()
  mobileGithubStore = undefined
  previews.value = []
  if (!key) {
    githubOpen.value = false
    return
  }
  const { mobileFlag, desktopLayout } = surfaceStorageScope.run(() => ({
    mobileFlag: useLocalStorage(mobileGithubKey(key), false, {
      writeDefaults: false,
      flush: "sync",
      listenToStorageChanges: false,
      onError: () => {},
    }),
    desktopLayout: useLocalStorage<SerializedDockview | null>(desktopStorageKey(key), null, {
      serializer: StorageSerializers.object,
      writeDefaults: false,
      listenToStorageChanges: false,
      shallow: true,
      onError: () => {},
    }),
  }))!
  mobileGithubStore = mobileFlag
  const panels = desktopLayout.value?.panels
  githubOpen.value = Boolean(mobileFlag.value || (panels && "github" in panels))
}, { immediate: true, flush: "sync" })

function setGithubOpen(open: boolean): void {
  githubOpen.value = open
  if (mobileGithubStore) mobileGithubStore.value = open ? true : null
}

const storageKey = computed(() => surfaceStorageKey.value ? desktopStorageKey(surfaceStorageKey.value) : undefined)
const hasGithub = computed(() => Boolean(githubRepositories.value?.length))

const sessionWorktreeId = computed(() => sessionLocation.value?.worktree?.id)
const sessionShells = computed(() => {
  const worktreeId = sessionWorktreeId.value
  return props.sessionId && worktreeId
    ? terminals.sessions.filter(terminal => terminal.worktreeId === worktreeId && terminal.kind !== "acp")
    : []
})
const createTerminal = computed(() => {
  if (!props.sessionId) return undefined
  const worktreeId = sessionWorktreeId.value
  return worktreeId ? () => terminals.create({ worktreeId }) : undefined
})

function resourceWindowTitle(request: Extract<SessionWindowRequest, { kind: "resource" }>): string {
  if (request.item.title) return request.item.title
  const rawName = request.item.request.uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1)
  if (rawName) {
    try { return decodeURIComponent(rawName) } catch { return rawName }
  }
  return request.item.request.uri
}

function formatPreviewTitle(request: SessionWindowRequest): string {
  return request.kind === "preview"
    ? request.item.title || previewDefaultTitle(request.item.kind, t)
    : resourceWindowTitle(request)
}

const windows = computed<WindowItem[]>(() => {
  const chat: WindowItem = {
    id: "chat",
    title: chatTitle.value,
    tooltip: chatTooltip.value ?? chatTitle.value,
    icon: MessageSquare,
  }
  const githubWindows = hasGithub.value && githubOpen.value ? [{
    id: "github",
    title: t("githubSettings.title"),
    icon: GithubIcon,
    kind: "removable" as const,
    group: "secondary" as const,
    initialWidth: 336,
  }] : []
  const previewWindows = previews.value.map<WindowItem>(entry => ({
    id: entry.id,
    slot: "preview",
    title: formatPreviewTitle(entry.request),
    kind: "removable",
    group: "secondary",
    params: { request: entry.request },
  }))
  if (props.workspaceAgent) {
    return [chat, ...githubWindows, ...previewWindows]
  }
  if (!props.sessionId) return [chat]
  return [
    chat,
    {
      id: "changes",
      title: t("panel.changes"),
      icon: "±",
      kind: "companion",
      initialWidth: 288,
      defaultActive: true,
    },
    ...githubWindows,
    {
      id: "desktops",
      title: t("desktopOverview.title"),
      icon: MonitorPlay,
      kind: "companion",
      initialWidth: 336,
      defaultActive: false,
      lazy: true,
    },
    ...previewWindows,
  ]
})

const actions = computed<WindowAction[]>(() => {
  const githubAction = hasGithub.value ? [{
    id: "github",
    label: t("githubSettings.title"),
    mobileLabel: t("githubPanel.addTab"),
    icon: GithubIcon,
    placement: "before-terminal" as const,
    disabled: githubOpen.value,
    mobileHidden: githubOpen.value,
    open: () => {
      setGithubOpen(true)
      return "github"
    },
  }] : []
  if (props.workspaceAgent) return githubAction
  if (!props.sessionId) return []
  return githubAction
})

function handleCloseWindow(panelId: string): void {
  if (panelId === "github") {
    setGithubOpen(false)
    return
  }
  if (panelId.startsWith("preview:")) {
    previews.value = previews.value.filter(entry => entry.id !== panelId)
  }
}

watch(() => layout.detailsOpenRequest, () => {
  if (props.sessionId) manager.value?.focus("changes")
})
watch(() => layout.detailsOpen, open => {
  if ((props.compact ?? layout.compact) && open && props.sessionId) {
    layout.closeCompactPanel()
    manager.value?.focus("changes")
  }
})
watch(() => layout.sessionWindowRequest, request => {
  if (!request || (!props.sessionId && !props.workspaceAgent)) return
  if (request.reuseExisting) {
    const keyOf = (r: SessionWindowRequest) =>
      r.kind === "resource"
        ? `${r.item.request.basePath ?? ""}\0${r.item.request.uri}`
        : r.item.resourceRequest
          ? `${r.item.resourceRequest.basePath ?? ""}\0${r.item.resourceRequest.uri}`
          : `${r.item.kind}\0${r.item.content ?? ""}\0${r.item.text ?? ""}`
    const targetKey = keyOf(request)
    const existing = previews.value.find(entry => keyOf(entry.request) === targetKey)
    if (existing) {
      void nextTick(() => manager.value?.focus(existing.id))
      return
    }
  }
  const contentRequest = structuredClone(toRaw(request))
  const panelId = `preview:${request.id}`
  previews.value = [...previews.value.filter(entry => entry.id !== panelId), { id: panelId, request: contentRequest }]
  void nextTick(() => manager.value?.focus(panelId))
})
watch(pendingPreviewLocate, request => {
  if ((props.compact ?? layout.compact) && request && (!request.sessionId || request.sessionId === props.sessionId)) {
    manager.value?.focus("chat")
  }
}, { flush: "sync" })
</script>

<template>
  <WindowManager
    ref="manager"
    :compact="compact"
    :scope-key="surfaceKey"
    :storage-key="storageKey"
    :host-context="hostContext"
    :windows="windows"
    :actions="actions"
    default-active-id="chat"
    :terminals="sessionShells"
    :create-terminal="createTerminal"
    :show-add-menu="Boolean(sessionId || (workspaceAgent && hasGithub))"
    mobile-header-actions-for="chat"
    @close="handleCloseWindow"
  >
    <template #panel-chat="{ compact: isMobile }">
      <component :is="isMobile ? 'div' : 'main'" class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-ui-canvas">
        <WorkspaceEntryView v-if="workspaceAgent" :workspace-id="workspaceId" />
        <SessionView v-else :session-id="sessionId" />
      </component>
    </template>
    <template #panel-changes="{ compact: isMobile }">
      <ChangesPanel windowed :standalone="isMobile" :class="!isMobile && 'h-full'" />
    </template>
    <template #panel-github>
      <GithubPanel
        v-if="sessionId || (workspaceAgent && workspaceId)"
        :session-id="sessionId"
        :workspace-id="workspaceId"
        @insert="manager?.focus('chat')"
      />
    </template>
    <template #panel-desktops="{ active }">
      <SessionDesktopPanel v-if="sessionId" :session-id="sessionId" :active="active" class="h-full" />
    </template>
    <template #panel-preview="{ params }">
      <SessionPreviewWindow v-if="params.request" :request="(params.request as SessionWindowRequest)" />
    </template>
  </WindowManager>
</template>
