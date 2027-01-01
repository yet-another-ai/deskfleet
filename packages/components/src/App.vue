<script setup lang="ts">
import { routeMachineId, usesWorkspaceNavigation, useWorkspaceAgentMode } from "./services/workspace-agent-navigation.ts"
import { useMachineClient } from "./composables/usePlatformClient.ts"
import { provideNavigationMotion } from "./composables/useNavigationMotion.ts"
import { useAccountSession } from "./composables/useAccountSession.ts"
import { useSessionLabel } from "./composables/useSessionLabel.ts"

import { storeToRefs } from "pinia"
import { useEventListener, useTitle, whenever } from "@vueuse/core"
import { computed, onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { RouterView, useRoute, useRouter } from "vue-router"
import AppContextMenu from "./components/common/AppContextMenu.vue"
import BottomSheet from "./components/common/BottomSheet.vue"
import SeasonalAppIconPrompt from "./components/common/SeasonalAppIconPrompt.vue"
import ShellStatusStrip from "./components/chrome/ShellStatusStrip.vue"
import AppSidebar from "./components/sidebar/AppSidebar.vue"
import SessionWorkspaceView from "./views/SessionWorkspaceView.vue"
import { useLayoutStore } from "./stores/layout.ts"
import { useFleetStore } from "./stores/fleet.ts"
import { useTerminalsStore } from "./stores/terminals.ts"
import { useAgentSessionsStore } from "./stores/agent-sessions.ts"

const workspaceMode = useWorkspaceAgentMode()
const platformClient = useMachineClient()
const sidebarNoticeTarget = useTemplateRef<HTMLElement>("sidebarNoticeTarget")

const layout = useLayoutStore()
const { compact, sidebarOpen, shellScope } = storeToRefs(layout)
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
provideNavigationMotion()
const fleet = useFleetStore()
const terminals = useTerminalsStore()
const agents = useAgentSessionsStore()
const account = useAccountSession()
const routeOwnerMachineId = computed(() => routeMachineId(route))
const ownsCurrentRoute = computed(() =>
  !platformClient.target || !routeOwnerMachineId.value || routeOwnerMachineId.value === platformClient.target.id,
)
const workspaceAgentSurface = computed(() =>
  ownsCurrentRoute.value && route.name === "workspace-agent" && usesWorkspaceNavigation(platformClient, !!account),
)
const activeWorkspaceId = computed(() =>
  workspaceAgentSurface.value && typeof route.params.workspaceId === "string" && route.params.workspaceId
    ? route.params.workspaceId
    : undefined,
)
const sessionSurface = computed(() =>
  ownsCurrentRoute.value && (route.name === "session" || route.name === "new-session" || workspaceAgentSurface.value),
)
const activeSessionId = computed(() => ownsCurrentRoute.value && route.name === "session" ? String(route.params.sessionId) : undefined)
watch(() => route.name === "workspace-agent" && !usesWorkspaceNavigation(platformClient, !!account), invalid => {
  if (invalid) void router.replace({ name: "new-session" })
})
watch([shellScope, () => fleet.catalogReady] as const, ([scope]) => {
  if (scope.mode === "workspace" && typeof scope.workspaceId === "string" && fleet.targetWorkspaceId !== scope.workspaceId) {
    fleet.targetWorkspace(scope.workspaceId)
  }
}, { immediate: true })
const sessionLabel = useSessionLabel()
const defaultTitle = () => account?.site.value?.siteName ?? "DeskFleet"
useTitle(() => {
  if (workspaceMode.value && platformClient.superAgent && (!route.query.team || route.query.team === account?.teamId.value)
    && (!route.query.machine || route.query.machine === fleet.targetId)) {
    if (route.name === "workspace-agent") {
      return activeWorkspaceId.value
        ? (fleet.findWorkspace(activeWorkspaceId.value)?.workspace.name ?? defaultTitle())
        : t("superAgent.defaultWorkspace")
    }
  }
  if (route.name === "session") {
    const sessionId = String(route.params.sessionId)
    const title = agents.views[sessionId]?.snapshot?.session.title
      || agents.sessions[sessionId]?.title
      || fleet.findSession(sessionId)?.session.title
    return sessionLabel({ id: sessionId, title })
  }
  const scope = shellScope.value
  if (scope.chromeless && route.name === "machine-control") {
    const machine = fleet.findMachine(String(route.params.machineId || fleet.targetId))
    if (machine) return `${t(machine.local ? "machine.localControl" : "machine.remoteControl")} — ${machine.name}`
  } else if (scope.mode === "workspace") {
    if (scope.workspaceId === null) return t("superAgent.defaultWorkspace")
    return (scope.workspaceId ? fleet.findWorkspace(scope.workspaceId)?.workspace.name : undefined) ?? defaultTitle()
  } else if (scope.mode === "machine" && scope.machineId) {
    return fleet.findMachine(scope.machineId)?.name ?? defaultTitle()
  }
  return defaultTitle()
}, { restoreOnUnmount: defaultTitle })
whenever(() => fleet.localDesktopTarget.online, () => { void terminals.refresh() })
const refresh = () => fleet.refreshViews()
const unsubscribeSettings = platformClient.settings.onChanged(({ status }) => {
  if (status === "running" || status === "stopped" || status === "error") {
    refresh()
    void terminals.refresh()
  }
})
onMounted(refresh)
useEventListener(window, "focus", refresh)
onBeforeUnmount(() => {
  layout.closeCompactPanel()
  unsubscribeSettings()
})
</script>

<template>
  <AppContextMenu>
    <div class="flex h-full flex-col overflow-clip">
      <div class="flex min-h-0 flex-1 overflow-clip">
        <AppSidebar
          v-if="!compact && !route.meta.fullWindow && !shellScope.chromeless"
          v-show="sidebarOpen"
          :aria-hidden="!sidebarOpen || undefined"
          :inert="!sidebarOpen"
        >
          <template #notices>
            <slot v-if="sidebarOpen" name="sidebarNotices"><div ref="sidebarNoticeTarget" class="contents" /></slot>
          </template>
        </AppSidebar>
        <SessionWorkspaceView
          v-if="sessionSurface"
          :session-id="activeSessionId"
          :workspace-agent="workspaceAgentSurface"
          :workspace-id="activeWorkspaceId"
        />
        <main v-else class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-ui-canvas"><RouterView v-if="ownsCurrentRoute" /></main>
        <BottomSheet v-if="compact && !route.meta.fullWindow && !shellScope.chromeless" :open="sidebarOpen" :title="t(workspaceMode && platformClient.remoteWorkspaceAgent ? 'superAgent.machineNav.machines' : 'catalog.workspaces')" background="sidebar" keep-alive @close="layout.closeCompactPanel()">
          <AppSidebar />
        </BottomSheet>
        <SeasonalAppIconPrompt v-if="!platformClient.central" />
      </div>
      <ShellStatusStrip v-if="!platformClient.central" :target="sidebarNoticeTarget" />
    </div>
  </AppContextMenu>
</template>
