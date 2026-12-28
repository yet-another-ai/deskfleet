<script setup lang="ts">
import { usesWorkspaceNavigation } from "../../services/workspace-agent-navigation.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import type { Machine } from "@deskfleet/client/central"
import type { MachineSummary } from "../../stores/fleet-types.ts"

import { Crosshair, Plus, RefreshCw, SquarePen } from "@lucide/vue"
import { useEventListener } from "@vueuse/core"
import { storeToRefs } from "pinia"
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui"
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute } from "vue-router"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useMachineRuntimes } from "../../composables/useMachineRuntimes.ts"
import { useSidebarFilter, type SidebarSessionFilter } from "../../composables/useSidebarFilter.ts"
import { machineOrderGroup, useSidebarOrder } from "../../composables/useSidebarOrder.ts"
import { useSidebarPanel } from "../../composables/useSidebarPanel.ts"
import { getSharedSuperAgentSessions, superAgentSessionKey } from "../../composables/useSuperAgentSessionsList.ts"
import { scrollSpring } from "../../services/spring-scroll.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import WindowToolbar from "../chrome/WindowToolbar.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"
import AccountNotices from "./AccountNotices.vue"
import ActiveRemoteDesktops from "./ActiveRemoteDesktops.vue"
import AppUpdateNotice from "./AppUpdateNotice.vue"
import MachineSection from "./MachineSection.vue"
import MachineSidebarSurface from "./MachineSidebarSurface.vue"
import PinnedSessions from "./PinnedSessions.vue"
import ProviderUpdateNotice from "./ProviderUpdateNotice.vue"
import SidebarDesktopsPanel from "./SidebarDesktopsPanel.vue"
import SidebarFooter from "./SidebarFooter.vue"
import SidebarLink from "./SidebarLink.vue"
import SidebarNavigation from "./SidebarNavigation.vue"
import SidebarSchedulesPanel from "./SidebarSchedulesPanel.vue"
import SidebarSearchPanel from "./SidebarSearchPanel.vue"
import { provideSidebarLocate, type SidebarLocateTarget } from "./sidebar-locate.ts"
import SuperAgentSection from "./SuperAgentSection.vue"
import WindowsDesktopServiceNotice from "./WindowsDesktopServiceNotice.vue"

const { t } = useI18n()
const route = useRoute()
const platformClient = usePlatformClient()
const fleet = useFleetStore()
const pins = usePinnedSessionsStore()
const account = useAccountSession()
const runtimes = useMachineRuntimes()
const sidebarFilter = useSidebarFilter()
const sidebarPanel = useSidebarPanel()
const sidebarLocate = provideSidebarLocate()
const superAgentScope = computed(() => JSON.stringify([
  account?.account.value.serverUrl,
  account?.account.value.user?.id,
  account?.teamId.value,
]))
const activePanel = computed(() => shellScope.value.showGlobalNavigation ? sidebarPanel.panel.value : "conversations")
const activeLocateTarget = computed<SidebarLocateTarget | null>(() => {
  if (route.name === "session" && typeof route.params.sessionId === "string") {
    const sessionId = route.params.sessionId
    const isPinned = pins.items.some(item =>
      item.sessionId === sessionId
      && item.archiveState !== "archived"
      && (!account || item.machineId === account.machineId.value),
    )
    if (isPinned) return { kind: "session", sessionId }
    const found = fleet.findSession(sessionId)
    if (found && (found.session.archiveState === "active" || found.session.archiveState === "archiving")) {
      return { kind: "session", sessionId }
    }
    return null
  }
  if (route.name === "super-agent" && account?.superAgentEnabled.value && typeof route.query.session === "string") {
    const sessionKey = route.query.session
    const list = getSharedSuperAgentSessions(superAgentScope.value)?.filter(item => !item.archived) ?? []
    if (list.some(item => superAgentSessionKey(item) === sessionKey)) {
      return { kind: "super-agent", sessionKey }
    }
  }
  return null
})
const hasActiveSession = computed(() => activeLocateTarget.value !== null)
const filterOptions = computed<{ id: SidebarSessionFilter; label: string; count?: number }[]>(() => [
  { id: "all", label: t("sidebar.filterAll") },
  { id: "unread", label: t("sidebar.filterUnread"), count: sidebarFilter.totalUnread.value },
  { id: "working", label: t("sidebar.filterWorking"), count: sidebarFilter.totalWorking.value },
])
const filterEmpty = computed(() => {
  if (sidebarFilter.hasUnknown.value) return false
  return sidebarFilter.filter.value === "unread" && sidebarFilter.totalUnread.value === 0
    || sidebarFilter.filter.value === "working" && sidebarFilter.totalWorking.value === 0
})
const { compact, sidebarOpen, sidebarWidth, shellScope } = storeToRefs(useLayoutStore())
const scrollArea = useTemplateRef<InstanceType<typeof UiScrollArea>>("scrollArea")
let savedScrollTop = runtimes?.sidebarScrollTop ?? 0
function saveScrollTop(): void {
  const el = scrollArea.value?.viewportElement
  if (!el) return
  savedScrollTop = el.scrollTop
  if (runtimes) runtimes.sidebarScrollTop = savedScrollTop
}
function restoreScrollTop(): void {
  const el = scrollArea.value?.viewportElement
  const target = runtimes?.sidebarScrollTop ?? savedScrollTop
  if (target && el) el.scrollTop = target
}
onMounted(restoreScrollTop)
watch(sidebarOpen, open => {
  if (open) return
  resizing.value = null
  clearLocateHighlight()
  saveScrollTop()
}, { flush: "sync" })
watch(sidebarOpen, open => {
  if (open) restoreScrollTop()
}, { flush: "post" })
let locateSequence = 0
let locateHighlightTimer: ReturnType<typeof setTimeout> | undefined
let locatedElement: HTMLElement | null = null

function clearLocateHighlight(): void {
  if (locateHighlightTimer !== undefined) {
    clearTimeout(locateHighlightTimer)
    locateHighlightTimer = undefined
  }
  if (locatedElement) {
    delete locatedElement.dataset.sidebarLocated
    locatedElement = null
  }
}

onBeforeUnmount(() => {
  clearLocateHighlight()
  if (sidebarOpen.value) saveScrollTop()
  else if (runtimes) runtimes.sidebarScrollTop = savedScrollTop
})
const { machines, catalogError, catalogLoading } = storeToRefs(fleet)
const sidebarOrder = useSidebarOrder()
const accountMachines = computed(() =>
  shellScope.value.filterMachines(sidebarOrder.ordered(machineOrderGroup, account?.machines.value ?? [])),
)
const localMachines = computed(() =>
  shellScope.value.filterMachines(sidebarOrder.ordered(machineOrderGroup, machines.value)),
)
const platform = platformClient.platform
const projectHome = computed(() => usesWorkspaceNavigation(platformClient, !!account))
// Each opened machine retains its own catalog and action scope.
const loaded = (id: string) => machines.value.find(machine => machine.id === id)
const unopened = (machine: Machine): MachineSummary => ({
  id: machine.id,
  name: machine.name,
  local: machine.id === account?.localMachineId.value,
  online: machine.online,
  lastSeen: machine.lastSeenAt ?? undefined,
  desktop: machine.capabilities?.desktop === true,
  terminals: [],
  sessions: [],
  workspaces: [],
})
const minimum = 200
const maximum = 480
const clamp = (width: number) => Math.round(Math.min(Math.max(width, minimum), maximum))
const width = computed(() => clamp(sidebarWidth.value))
const resizing = ref<{ startX: number; startWidth: number } | null>(null)

function startResize(event: PointerEvent): void {
  resizing.value = { startX: event.clientX, startWidth: width.value }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
useEventListener("pointermove", (event: PointerEvent) => {
  if (resizing.value) sidebarWidth.value = clamp(resizing.value.startWidth + event.clientX - resizing.value.startX)
})
useEventListener(["pointerup", "pointercancel"], () => { resizing.value = null })
function keyResize(event: KeyboardEvent): void {
  const step = event.shiftKey ? 64 : 16
  if (event.key === "ArrowRight") sidebarWidth.value = clamp(width.value + step)
  else if (event.key === "ArrowLeft") sidebarWidth.value = clamp(width.value - step)
  else return
  event.preventDefault()
}

const manualRefreshing = ref(false)
let refreshToken = 0
const catalogRefreshing = computed(() => projectHome.value ? (catalogLoading.value || manualRefreshing.value) : catalogLoading.value)

function stickyTopInset(target: HTMLElement): number {
  const parsed = Number.parseFloat(getComputedStyle(target).scrollMarginTop)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  if (target.classList.contains("sidebar-session-row")) return 100
  if (target.classList.contains("sidebar-super-agent-row")) return 40
  if (target.classList.contains("sidebar-pinned-row")) return 36
  return 8
}

function stickyBottomInset(target: HTMLElement): number {
  const parsed = Number.parseFloat(getComputedStyle(target).scrollMarginBottom)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 12
}

async function waitForActiveSessionElement(viewport: HTMLElement, sequence: number): Promise<HTMLElement | null> {
  // Nested Reka CollapsibleContent nodes (machine -> folder) can mount across consecutive ticks.
  for (let attempt = 0; attempt < 6; attempt++) {
    const found = viewport.querySelector<HTMLElement>('[data-sidebar-session-active="true"]')
    if (found) return found
    await nextTick()
    if (sequence !== locateSequence) return null
  }
  return viewport.querySelector<HTMLElement>('[data-sidebar-session-active="true"]')
}

async function locateActiveSession(event?: MouseEvent): Promise<void> {
  const locateTarget = activeLocateTarget.value
  const viewport = scrollArea.value?.viewportElement
  if (!locateTarget || !viewport) return
  const sequence = ++locateSequence
  clearLocateHighlight()

  sidebarLocate.reveal(locateTarget)
  let targetEl = await waitForActiveSessionElement(viewport, sequence)
  if (sequence !== locateSequence) return

  if (!targetEl && sidebarFilter.filter.value !== "all") {
    sidebarFilter.filter.value = "all"
    await nextTick()
    if (sequence !== locateSequence) return
    sidebarLocate.reveal(locateTarget)
    targetEl = await waitForActiveSessionElement(viewport, sequence)
    if (sequence !== locateSequence) return
  }
  if (!targetEl) return

  const scroll = scrollSpring(viewport, () => {
    if (!viewport.contains(targetEl)) return undefined
    const viewportRect = viewport.getBoundingClientRect()
    const targetRect = targetEl.getBoundingClientRect()
    const targetTop = viewport.scrollTop + targetRect.top - viewportRect.top - viewport.clientTop
    const topInset = stickyTopInset(targetEl)
    const bottomInset = stickyBottomInset(targetEl)
    const usableHeight = Math.max(targetRect.height, viewport.clientHeight - topInset - bottomInset)
    const desiredOffset = topInset + Math.max(0, (usableHeight - targetRect.height) / 2)
    return targetTop - desiredOffset
  })
  const completed = await scroll.finished
  if (!completed || sequence !== locateSequence || !viewport.contains(targetEl)) return

  targetEl.dataset.sidebarLocated = "true"
  locatedElement = targetEl
  locateHighlightTimer = setTimeout(clearLocateHighlight, 1200)
  if (event?.detail === 0) {
    const focusable = targetEl.querySelector<HTMLElement>("a, button") ?? targetEl
    focusable.focus({ preventScroll: true })
  }
}

function refresh(): void {
  if (catalogRefreshing.value) return
  if (!projectHome.value) {
    if (runtimes) for (const runtime of runtimes.opened.values()) runtime.refreshCatalog()
    else void fleet.refreshLocal()
    void account?.refreshMachines()
    return
  }
  const token = ++refreshToken
  manualRefreshing.value = true
  const tasks: Promise<unknown>[] = []
  if (runtimes) {
    for (const runtime of runtimes.opened.values()) {
      const pending = runtime.refreshCatalog()
      if (pending) tasks.push(Promise.resolve(pending))
    }
  } else {
    tasks.push(Promise.resolve(fleet.refreshLocal()))
  }
  if (account) tasks.push(Promise.resolve(account.refreshMachines()))
  void Promise.allSettled(tasks).finally(() => {
    if (token === refreshToken) manualRefreshing.value = false
  })
}
</script>

<template>
  <aside
    class="relative flex min-h-0 flex-col overflow-y-clip bg-ui-sidebar"
    :class="compact ? 'flex-1' : 'shrink-0 border-r border-ui-border'"
    :style="{ width: compact ? '100%' : `${width}px` }"
  >
    <!-- On macOS the traffic lights sit at the start of this row. -->
    <div
      v-if="!compact"
      class="app-drag flex h-12 shrink-0 items-center justify-end pr-2"
      :class="platform === 'darwin' ? 'pl-20' : 'pl-2'"
    >
      <WindowToolbar :sidebar="compact" />
    </div>

    <SidebarNavigation v-if="shellScope.showGlobalNavigation" />

    <div
      v-if="activePanel === 'conversations'"
      role="tabpanel"
      aria-labelledby="sidebar-tab-conversations"
      data-sidebar-panel="conversations"
      class="flex min-h-0 flex-1 flex-col"
    >
      <div class="app-no-drag shrink-0 px-2 pb-1">
        <SidebarLink :to="{ name: 'new-session' }" :icon="SquarePen" :label="t('nav.newSession')" @click="shellScope.mode === 'workspace' && shellScope.workspaceId !== undefined && fleet.targetWorkspace(shellScope.workspaceId)" />
      </div>

      <div class="app-no-drag shrink-0 border-b border-ui-border px-4 pt-1.5">
        <ToggleGroupRoot :model-value="sidebarFilter.filter.value" type="single" :aria-label="t('sidebar.filterLabel')" class="flex items-center gap-4" @update:model-value="value => value && (sidebarFilter.filter.value = value as SidebarSessionFilter)">
          <ToggleGroupItem v-for="option in filterOptions" :key="option.id" :value="option.id" :data-sidebar-filter="option.id" class="ui-tab gap-1 pb-2 text-xs font-medium" :class="sidebarFilter.filter.value === option.id && 'ui-tab-active'">
            <span>{{ option.label }}</span>
            <span v-if="option.count && option.count > 0" class="tabular-nums text-[11px] opacity-70">{{ option.count }}<template v-if="sidebarFilter.hasUnknown.value">+</template></span>
            <span v-else-if="option.id !== 'all' && sidebarFilter.hasUnknown.value" data-filter-unknown class="text-[11px] opacity-70">…</span>
          </ToggleGroupItem>
        </ToggleGroupRoot>
      </div>

      <UiScrollArea
        ref="scrollArea"
        class="min-h-0 min-w-0 flex-1"
        fade="bottom"
        viewport-class="overscroll-contain"
        content-class="px-2 pt-3 pb-3"
        data-sidebar-scroll-area
        :viewport-attrs="{ 'data-sidebar-scroll-viewport': '' }"
      >
        <PinnedSessions />
        <SuperAgentSection v-if="shellScope.showGlobalNavigation" />
        <div class="sidebar-machines-section">
          <div class="sidebar-sticky-header sidebar-sticky-machines mb-1" data-sidebar-sticky="machines">
            <div class="flex h-7 items-center justify-between gap-2 pl-2.5 pr-1 text-xs text-ui-text-faint">
              <span>{{ catalogRefreshing ? t("catalog.loading") : t(shellScope.mode === "workspace" ? "catalog.workspaces" : (projectHome ? "superAgent.machineNav.machines" : "catalog.machines")) }}</span>
              <div class="flex shrink-0 items-center gap-0.5">
                <UiButton
                  variant="ghost"
                  size="icon"
                  class="!h-6 !w-6 rounded-md text-ui-text-faint [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
                  :label="t('sidebar.locateActiveSession')"
                  :disabled="!hasActiveSession"
                  data-sidebar-locate-active
                  @click="locateActiveSession"
                >
                  <Crosshair :size="14" :stroke-width="1.75" aria-hidden="true" />
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="icon"
                  class="!h-6 !w-6 rounded-md text-ui-text-faint [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
                  :label="t('catalog.refresh')"
                  :disabled="catalogRefreshing"
                  :data-catalog-refreshing="catalogRefreshing ? 'true' : undefined"
                  @click="refresh"
                >
                  <RefreshCw :size="14" :stroke-width="1.75" :class="catalogRefreshing && 'animate-spin'" aria-hidden="true" />
                </UiButton>
                <UiButton
                  v-if="account && shellScope.showGlobalNavigation"
                  variant="ghost"
                  size="icon"
                  class="!h-6 !w-6 rounded-md text-ui-text-faint [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
                  :label="t('account.addMachine')"
                  @click="account.dialog.value = 'add-machine'"
                >
                  <Plus :size="14" :stroke-width="1.75" aria-hidden="true" />
                </UiButton>
              </div>
            </div>
          </div>
          <div class="sidebar-sticky-fade sidebar-sticky-fade-machines" aria-hidden="true" />
          <p v-if="catalogError" role="alert" class="mx-2.5 mb-3 break-words text-xs text-ui-danger">
            {{ catalogError }}
            <button v-if="projectHome" type="button" data-catalog-retry class="ml-1 cursor-pointer text-ui-accent hover:underline" :disabled="catalogRefreshing" @click="refresh">{{ t("errors.retry") }}</button>
          </p>
          <div>
            <template v-if="account">
              <template v-for="machine in accountMachines" :key="machine.id">
                <MachineSection v-if="loaded(machine.id)" :machine="loaded(machine.id)!" />
                <MachineSidebarSurface v-else-if="runtimes?.opened.has(machine.id)" :runtime="runtimes.opened.get(machine.id)!" />
                <MachineSection v-else :machine="unopened(machine)" />
              </template>
            </template>
            <MachineSection v-for="machine in localMachines" v-else :key="machine.id" :machine="machine" />
          </div>
        </div>
        <div v-if="filterEmpty" class="mx-2.5 mt-4 flex flex-col items-start gap-1.5 text-xs text-ui-text-faint">
          <p class="m-0">{{ t(sidebarFilter.filter.value === 'unread' ? 'sidebar.filterEmptyUnread' : 'sidebar.filterEmptyWorking') }}</p>
          <button type="button" class="cursor-pointer rounded text-ui-accent hover:underline" @click="sidebarFilter.filter.value = 'all'">{{ t('sidebar.showAllSessions') }}</button>
        </div>
      </UiScrollArea>
    </div>

    <SidebarSchedulesPanel v-else-if="activePanel === 'schedules'" />
    <SidebarDesktopsPanel v-else-if="activePanel === 'desktops'" />
    <SidebarSearchPanel v-else-if="activePanel === 'search'" />

    <AccountNotices />
    <ProviderUpdateNotice />
    <WindowsDesktopServiceNotice />
    <AppUpdateNotice />
    <ActiveRemoteDesktops />
    <SidebarFooter />

    <div
      v-if="!compact"
      role="separator"
      aria-orientation="vertical"
      tabindex="0"
      :aria-label="t('toolbar.resizeSidebar')"
      :aria-valuenow="width"
      :aria-valuemin="minimum"
      :aria-valuemax="maximum"
      class="ui-sash app-no-drag absolute inset-y-0 -right-1 z-30 w-2 cursor-col-resize outline-none"
      :class="resizing && 'ui-sash-active'"
      @pointerdown="startResize"
      @keydown="keyResize"
    />
  </aside>
</template>
