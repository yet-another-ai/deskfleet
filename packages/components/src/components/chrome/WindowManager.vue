<script setup lang="ts">
import "dockview-vue/dist/styles/dockview.css"
import { Globe, MonitorPlay, Plus, SquareTerminal } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import { computed, defineAsyncComponent, onScopeDispose, provide, shallowRef, toRaw, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  DockviewVue,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewPanelApi,
  type DockviewReadyEvent,
  type IDockviewPanelHeaderProps,
  type SerializedDockview,
  themeLight,
} from "dockview-vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useLayoutStore, type ContentSessionWindowRequest, type SessionWindowRequest } from "../../stores/layout.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import { previewDefaultTitle } from "../../services/preview.ts"
import {
  findReusableWebPreview,
  formatWebPreviewTabTitle,
  isWebPreviewSupported,
  normalizeWebPreviewUrl,
  parseWebPreviewInput,
} from "../../services/web-preview.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import GithubIcon from "../common/GithubIcon.vue"
import ChangesPanel from "../details/ChangesPanel.vue"
import GithubPanel from "../details/GithubPanel.vue"
import SessionPreviewWindow from "../session/SessionPreviewWindow.vue"
import SessionDesktopWindow from "./SessionDesktopWindow.vue"
import SessionWebPreviewWindow from "./SessionWebPreviewWindow.vue"
import WindowTab from "./WindowTab.vue"
import WindowToolbar from "./WindowToolbar.vue"
import { newTerminalWindowKey, windowHeaderActionsId, windowHeaderActionsTarget, windowHeaderActionsTargetKey } from "./windowHeaderActions.ts"
import { useWindowSurface, type WindowSurfaceProps } from "./useWindowSurface.ts"

type WorkspaceWindowId = "changes" | "desktops" | "terminal" | "github" | "webPreview"

const props = defineProps<WindowSurfaceProps>()
const { t } = useI18n()
const platformClient = usePlatformClient()
const platform = platformClient.platform
const webPreviewAvailable = isWebPreviewSupported(platformClient)
const layout = useLayoutStore()
const terminals = useTerminalsStore()
const { sessionLocation, githubRepositories: activeGithubRepositories, storageKey: layoutStorageKey, chatTitle, chatTooltip } = useWindowSurface(props)
function readStoredLayout(id: string): SerializedDockview | null {
  const raw = window.localStorage.getItem(`deskfleet.window-layout-v4:${id}`)
  if (!raw) return null
  try { return JSON.parse(raw) as SerializedDockview } catch { return null }
}
const api = shallowRef<DockviewApi>()
const topLeftGroupId = shallowRef<string>()
const topRightGroupId = shallowRef<string>()
const changesOpen = shallowRef(false)
const desktopsOpen = shallowRef(false)
const githubOpen = shallowRef(false)
const terminalError = shallowRef<unknown>(null)
const closingTerminals = new Set<string>()
let syncing = false
const disposables: { dispose(): void }[] = []
const SessionView = defineAsyncComponent(() => import("../../views/SessionView.vue"))
const WorkspaceEntryView = defineAsyncComponent(() => import("../../views/WorkspaceEntryView.vue"))
const TerminalShellWindow = defineAsyncComponent(() => import("../terminal/TerminalShellWindow.vue"))
const headerActionsTarget = computed(() => topLeftGroupId.value ? windowHeaderActionsTarget(topLeftGroupId.value) : undefined)
provide(windowHeaderActionsTargetKey, headerActionsTarget)
const toolbarNeedsTrafficLightInset = computed(() => platform === "darwin" && !layout.sidebarOpen)
const sessionWorktreeId = computed(() => sessionLocation.value?.worktree?.id)
const sessionShells = computed(() => {
  const worktreeId = sessionWorktreeId.value
  return worktreeId
    ? terminals.sessions.filter(terminal => terminal.worktreeId === worktreeId && terminal.kind !== "acp")
    : []
})
const sessionShellIds = computed(() => sessionShells.value.map(terminal => terminal.id))

provide(newTerminalWindowKey, () => {
  const group = api.value?.groups.find(group => group.id === topLeftGroupId.value)
  if (group) void openTerminalTab(group, "below")
})

function tabPresentation(params: IDockviewPanelHeaderProps): { title: string; tooltip: string; closable: boolean; overflow: boolean } {
  const overflow = params.tabLocation === "headerOverflow"
  if (params.api.id === "chat") {
    return {
      title: chatTitle.value,
      tooltip: chatTooltip.value ?? chatTitle.value,
      closable: false,
      overflow,
    }
  }

  const title = params.api.title ?? params.api.id
  return { title, tooltip: title, closable: true, overflow }
}

function updateTerminalTitle(panel: DockviewPanelApi, terminalId: string, title: string): void {
  const capped = truncateGeneratedTitle(title)
  terminals.titles[terminalId] = capped
  panel.setTitle(capped)
}

function addChangesPanel(group?: DockviewGroupPanel): void {
  const current = api.value
  if (!current || current.getPanel("changes")) return
  current.addPanel({
    id: "changes",
    component: "changes",
    title: t("panel.changes"),
    position: group
      ? { referenceGroup: group, direction: "within" }
      : { referencePanel: "chat", direction: "right" },
    initialWidth: group ? undefined : 288,
    minimumWidth: 220,
  })
  changesOpen.value = true
}

function addTerminalPanel(terminalId: string, title: string, group: DockviewGroupPanel, activate = false, direction: "within" | "below" = "within"): void {
  const current = api.value
  const panelId = `terminal:${terminalId}`
  if (!current || current.getPanel(panelId)) return
  current.addPanel({
    id: panelId,
    component: "terminal",
    title,
    params: { terminalId },
    position: { referenceGroup: group, direction },
    inactive: !activate,
    minimumHeight: 120,
  })
}

function addDesktopsPanel(group?: DockviewGroupPanel): void {
  const current = api.value
  if (!current || current.getPanel("desktops")) return
  const target = group ?? rightWindowGroup(current)
  const panel = current.addPanel({
    id: "desktops",
    component: "desktops",
    title: t("desktopOverview.title"),
    position: target ? { referenceGroup: target, direction: "within" } : { referencePanel: "chat", direction: "right" },
    inactive: true,
    initialWidth: target ? undefined : 336,
    minimumWidth: 220,
  })
  // A restored Chat-only layout has no selected neighboring tab. Keep the new
  // group hidden until the user explicitly opens desktop previews from +.
  if (!target) panel.api.group.api.setVisible(false)
  desktopsOpen.value = !!target?.api.isVisible
}

function isPreviewPanel(panelId: string): boolean {
  return panelId.startsWith("preview:")
}

function isWebPreviewPanel(panelId: string): boolean {
  return panelId.startsWith("web-preview:")
}

function rightWindowGroup(current: DockviewApi): DockviewGroupPanel | undefined {
  const openPreview = current.panels.find(panel => isPreviewPanel(panel.id) || isWebPreviewPanel(panel.id))
  const tools = [current.getPanel("changes"), current.getPanel("desktops")]
  return openPreview?.api.group ?? tools.find(panel => panel?.api.group.api.isVisible)?.api.group ?? tools.find(Boolean)?.api.group
}

function resourceWindowTitle(request: Extract<SessionWindowRequest, { kind: "resource" }>): string {
  if (request.item.title) return request.item.title
  const rawName = request.item.request.uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1)
  if (rawName) {
    try { return decodeURIComponent(rawName) } catch { return rawName }
  }
  return request.item.request.uri
}

function openSessionWindow(request: SessionWindowRequest): void {
  if (request.kind === "webPreview") {
    openWebPreviewForUrl(request.item.url, request.id)
    return
  }
  const current = api.value
  if (!current) return
  if (request.reuseExisting) {
    const keyOf = (r: ContentSessionWindowRequest) =>
      r.kind === "resource" ? `${r.item.request.basePath ?? ""}\0${r.item.request.uri}` : r.item.resourceRequest ? `${r.item.resourceRequest.basePath ?? ""}\0${r.item.resourceRequest.uri}` : `${r.item.kind}\0${r.item.content ?? ""}\0${r.item.text ?? ""}`
    const targetKey = keyOf(request)
    const existing = current.panels.find(p => isPreviewPanel(p.id) && p.params?.request && keyOf(p.params.request as ContentSessionWindowRequest) === targetKey)
    if (existing) { existing.api.group.api.setVisible(true); existing.api.setActive(); return }
  }
  const contentRequest = structuredClone(toRaw(request))
  const windowId = `preview:${crypto.randomUUID()}`
  const group = rightWindowGroup(current)

  current.addPanel({
    id: windowId,
    component: "sessionPreview",
    title: contentRequest.kind === "preview"
      ? contentRequest.item.title || previewDefaultTitle(contentRequest.item.kind, t)
      : resourceWindowTitle(contentRequest),
    params: { request: contentRequest },
    position: group
      ? { referenceGroup: group, direction: "within" }
      : { referencePanel: "chat", direction: "right" },
    minimumWidth: 220,
  })
  const panel = current.getPanel(windowId)
  panel?.api.group.api.setVisible(true)
  panel?.api.setActive()
  saveLayout()
}

function setToolVisible(id: "changes" | "desktops", visible: boolean): void {
  const current = api.value
  if (!current) return
  if (visible) { if (id === "changes") addChangesPanel(); else addDesktopsPanel() }
  const panel = current.getPanel(id)
  if (!panel) return
  if (visible) {
    panel.api.group.api.setVisible(true)
    panel.api.setActive()
  } else {
    // A hidden group must not hide neighbouring Chat or Shell tabs.
    if (panel.api.group.panels.length > 1) {
      const chat = current.getPanel("chat")
      if (chat) panel.api.moveTo({ group: chat.api.group, position: "right", skipSetActive: true })
    }
    panel.api.group.api.setVisible(false)
  }
  if (id === "changes") changesOpen.value = visible
  else desktopsOpen.value = visible
}

function saveLayout(): void {
  const current = api.value
  const key = layoutStorageKey.value
  if (syncing || !current || !key) return
  const serialized = current.toJSON()
  for (const [panelId, panel] of Object.entries(serialized.panels)) {
    if (isPreviewPanel(panelId)) delete panel.params
    else if (isWebPreviewPanel(panelId) && panel.params) delete panel.params.navigationId
  }
  window.localStorage.setItem(`deskfleet.window-layout-v4:${key}`, JSON.stringify(serialized))
}

function updateTitlebarGroups(): void {
  const current = api.value
  const gridGroups = current?.groups.filter(group => group.api.location.type === "grid" && group.api.isVisible) ?? []
  const groups = gridGroups.flatMap(group => {
    const box = group.api.boundingBox
    return box && box.width > 0 && box.height > 0 ? [{ group, box }] : []
  })
  groups.sort((first, second) => first.box.top - second.box.top || first.box.left - second.box.left)
  topLeftGroupId.value = groups[0]?.group.id ?? gridGroups[0]?.id
  groups.sort((first, second) => first.box.top - second.box.top || (second.box.left + second.box.width) - (first.box.left + first.box.width))
  topRightGroupId.value = groups[0]?.group.id ?? gridGroups.at(-1)?.id
}

function addChatPanel(current: DockviewApi): void {
  if (!current.getPanel("chat")) current.addPanel({ id: "chat", component: "chat", title: chatTitle.value })
}

function seed(current: DockviewApi): void {
  for (const panel of [...current.panels]) {
    if (panel.id !== "chat" && panel.id !== "changes" && panel.id !== "desktops") current.removePanel(panel)
  }
  addChatPanel(current)
  if (current.getPanel("changes")) setToolVisible("changes", true)
  else addChangesPanel()
  if (!current.getPanel("desktops")) addDesktopsPanel(current.getPanel("changes")?.api.group)
  else current.getPanel("changes")?.api.setActive()
}

function reconcileTerminalPanels(): void {
  const current = api.value
  if (!current || !terminals.loaded || !sessionWorktreeId.value) return

  syncing = true
  const shellIds = new Set(sessionShellIds.value)
  for (const panel of [...current.panels]) {
    const terminalId = terminalIdFromPanel(panel.id)
    if (terminalId && !shellIds.has(terminalId)) panel.api.close()
  }
  const defaultGroup = current.getPanel("chat")?.api.group
  if (defaultGroup) {
    for (const shell of sessionShells.value) addTerminalPanel(shell.id, shellTitle(shell.id), defaultGroup)
  }
  syncing = false
  saveLayout()
}

function scheduleTerminalReconcile(): void {
  if (!terminalReconcilePending.value) startTerminalReconcile()
}

const { isPending: terminalReconcilePending, start: startTerminalReconcile } = useTimeoutFn(reconcileTerminalPanels, 0, { immediate: false })

function applySurfaceLayout(current: DockviewApi): void {
  syncing = true
  terminalError.value = null
  let updatedStoredPanels = false
  const key = layoutStorageKey.value
  let restored = false
  if (key) {
    const saved = readStoredLayout(key)
    if (saved) {
      try { current.fromJSON(saved); restored = true }
      catch { window.localStorage.removeItem(`deskfleet.window-layout-v4:${key}`) }
    }
  }
  if (restored) {
    for (const panel of [...current.panels]) {
      if (isPreviewPanel(panel.id) || (!props.sessionId && panel.id !== "chat" && !(panel.id === "github" && activeGithubRepositories.value?.length))) {
        current.removePanel(panel)
        updatedStoredPanels = true
      } else if (isWebPreviewPanel(panel.id)) {
        if (!webPreviewAvailable) { current.removePanel(panel); updatedStoredPanels = true }
        else {
          const url = normalizeWebPreviewUrl(panel.params?.url)
          if (panel.params?.url !== url || panel.params?.navigationId !== undefined) {
            panel.api.updateParameters({ url, navigationId: undefined })
            updatedStoredPanels = true
          }
          panel.api.setTitle(formatWebPreviewTabTitle(url, t("webPreview.title")))
          panel.api.setRenderer("always")
        }
      }
    }
  }
  if (props.sessionId) {
    if (!restored || !current.getPanel("chat")) seed(current)
    // Existing Session layouts gain the tab without activating capture. A closed
    // desktop tab persists as a hidden panel, so it stays closed on later visits.
    if (!current.getPanel("desktops")) addDesktopsPanel()
  } else if (!restored || !current.getPanel("chat")) {
    for (const panel of [...current.panels]) if (panel.id !== "chat") current.removePanel(panel)
    addChatPanel(current)
  }
  current.getPanel("chat")?.api.setTitle(chatTitle.value)
  changesOpen.value = !!current.getPanel("changes")?.api.group.api.isVisible
  desktopsOpen.value = !!current.getPanel("desktops")?.api.group.api.isVisible
  githubOpen.value = !!current.getPanel("github")
  updateTitlebarGroups()
  syncing = false
  if (updatedStoredPanels) saveLayout()
  if (props.sessionId) scheduleTerminalReconcile()
}

function onReady(event: DockviewReadyEvent): void {
  api.value = event.api
  applySurfaceLayout(event.api)
  disposables.push(
    // Only individual tabs move between groups; header space moves the app window.
    event.api.onWillDragGroup(event => event.nativeEvent.preventDefault()),
    event.api.onDidLayoutChange(() => {
      updateTitlebarGroups()
      saveLayout()
    }),
    event.api.onDidRemovePanel(panel => {
      if (panel.id === "chat") queueMicrotask(() => {
        addChatPanel(event.api)
        saveLayout()
      })
      if (panel.id === "changes") changesOpen.value = false
      if (panel.id === "desktops") desktopsOpen.value = false
      if (panel.id === "github") githubOpen.value = false
    }),
  )
  if (!terminals.loaded) void terminals.refresh().then(scheduleTerminalReconcile)
}

function terminalIdFromPanel(panelId: string): string | undefined {
  return panelId.startsWith("terminal:") ? panelId.slice("terminal:".length) : undefined
}

function closeTab(params: IDockviewPanelHeaderProps): void {
  if (params.api.id === "chat") return
  const terminalId = terminalIdFromPanel(params.api.id)
  if (terminalId) {
    if (closingTerminals.has(terminalId)) return
    closingTerminals.add(terminalId)
    terminalError.value = null
    void terminals.hangup(terminalId).then(() => {
      api.value?.getPanel(params.api.id)?.api.close()
      saveLayout()
    }).catch(reason => {
      terminalError.value = reason
    }).finally(() => { closingTerminals.delete(terminalId) })
    return
  }

  if (params.api.id === "changes" || params.api.id === "desktops") {
    const id = params.api.id
    queueMicrotask(() => {
      syncing = true
      setToolVisible(id, false)
      syncing = false
      saveLayout()
    })
    return
  }

  const panelId = params.api.id
  queueMicrotask(() => {
    const current = api.value
    const panel = current?.getPanel(panelId)
    if (!current || !panel) return
    panel.api.close()
    saveLayout()
  })
}

function shellTitle(terminalId: string): string {
  const number = Math.max(1, sessionShells.value.findIndex(terminal => terminal.id === terminalId) + 1)
  return terminals.titles[terminalId]?.trim() || t("terminal.tab", { number })
}

async function openTerminalTab(group: DockviewGroupPanel, direction: "within" | "below" = "within"): Promise<void> {
  const worktreeId = sessionWorktreeId.value
  if (!worktreeId) return
  terminalError.value = null
  try {
    const terminal = await terminals.create({ worktreeId })
    addTerminalPanel(terminal.id, shellTitle(terminal.id), group, true, direction)
    const panel = api.value?.getPanel(`terminal:${terminal.id}`)
    if (direction === "within" && panel && panel.api.group.id !== group.id) panel.api.moveTo({ group, index: group.panels.length })
    panel?.api.setActive()
    saveLayout()
  } catch (reason) {
    terminalError.value = reason
  }
}

function openWebPreviewForUrl(rawUrl: string, navigationId: number): void {
  const current = api.value
  const normalized = normalizeWebPreviewUrl(rawUrl)
  const target = normalized ? parseWebPreviewInput(normalized) : null
  if (!current || !webPreviewAvailable || !normalized || !target) return
  const reusable = findReusableWebPreview(current.panels.filter(p => isWebPreviewPanel(p.id)), p => p.params?.url, target)?.api
  if (reusable) {
    reusable.updateParameters({ url: normalized, navigationId })
    reusable.setTitle(formatWebPreviewTabTitle(target, t("webPreview.title")))
    reusable.group.api.setVisible(true)
    reusable.setActive()
    saveLayout()
    return
  }
  openWebPreviewTab(undefined, normalized, navigationId)
}

function openWebPreviewTab(group?: DockviewGroupPanel, initialUrl: string | null = null, navigationId?: number): void {
  const current = api.value
  if (!current || !webPreviewAvailable) return
  const url = normalizeWebPreviewUrl(initialUrl)
  const targetGroup = group ?? rightWindowGroup(current)
  const windowId = `web-preview:${crypto.randomUUID()}`
  current.addPanel({
    id: windowId,
    component: "webPreview",
    title: formatWebPreviewTabTitle(url, t("webPreview.title")),
    params: { url, ...(navigationId !== undefined ? { navigationId } : {}) },
    renderer: "always",
    position: targetGroup
      ? { referenceGroup: targetGroup, direction: "within" }
      : { referencePanel: "chat", direction: "right" },
    initialWidth: targetGroup ? undefined : 380,
    minimumWidth: 220,
  })
  const panel = current.getPanel(windowId)
  panel?.api.group.api.setVisible(true)
  panel?.api.setActive()
  saveLayout()
}

function updateWebPreviewParams(panelApi: DockviewPanelApi, url: string): void {
  panelApi.updateParameters({ url })
  panelApi.setTitle(formatWebPreviewTabTitle(url, t("webPreview.title")))
  saveLayout()
}

function openWindowTab(id: WorkspaceWindowId, group: DockviewGroupPanel): void {
  if (id === "github") {
    const current = api.value
    if (githubOpen.value || !activeGithubRepositories.value?.length || !current) return
    const chat = current.getPanel("chat")
    const target = group === chat?.api.group
      ? current.groups.find(candidate => candidate !== group && candidate.api.isVisible)
      : group
    current.addPanel({
      id, component: id, title: t("githubSettings.title"), minimumWidth: 220,
      position: target ? { referenceGroup: target, direction: "within" } : { referenceGroup: group, direction: "right" },
      initialWidth: target ? undefined : 336,
    })
    chat?.api.setActive()
    current.getPanel("github")?.api.setActive()
    githubOpen.value = true
    saveLayout()
    return
  }
  if (id === "terminal") {
    void openTerminalTab(group)
    return
  }
  if (id === "webPreview") {
    openWebPreviewTab(group)
    return
  }
  openToolPanel(id, group)
}

function openToolPanel(id: "changes" | "desktops", group?: DockviewGroupPanel): void {
  const current = api.value
  if (!current) return
  syncing = true
  const existing = current.getPanel(id)
  if (existing) {
    if (id === "desktops" && group && existing.api.group !== group) existing.api.moveTo({ group, index: group.panels.length })
    setToolVisible(id, true)
  }
  else {
    if (id === "changes") addChangesPanel(group)
    else addDesktopsPanel(group)
    current.getPanel(id)?.api.setActive()
  }
  if (id === "changes") changesOpen.value = true
  else desktopsOpen.value = true
  queueMicrotask(() => { syncing = false; saveLayout() })
}

watch(layoutStorageKey, () => {
  if (api.value) applySurfaceLayout(api.value)
}, { flush: "sync" })
watch(chatTitle, title => {
  syncing = true
  api.value?.getPanel("chat")?.api.setTitle(title)
  syncing = false
})
watch([sessionShellIds, () => terminals.loaded, sessionWorktreeId], scheduleTerminalReconcile)
watch(() => layout.detailsOpenRequest, () => { if (props.sessionId) openToolPanel("changes") })
watch(() => layout.sessionWindowRequest?.id, () => {
  const request = layout.sessionWindowRequest
  if (!request) return
  if (props.sessionId || (props.workspaceAgent && request.kind !== "webPreview")) openSessionWindow(request)
})

onScopeDispose(() => {
  api.value = undefined
  disposables.splice(0).forEach(disposable => disposable.dispose())
})
</script>

<template>
  <section class="deskfleet-windows flex min-h-0 min-w-0 flex-1 flex-col overflow-clip" :aria-label="t('toolbar.windows')">
    <DockviewVue
      class="min-h-0 w-full flex-1"
      :theme="themeLight"
      :get-tab-context-menu-items="() => []"
      @ready="onReady"
    >
      <template #panel-chat>
        <main class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-ui-canvas">
          <WorkspaceEntryView v-if="workspaceAgent" :workspace-id="workspaceId" />
          <SessionView v-else :session-id="sessionId" />
        </main>
      </template>
      <template #panel-changes>
        <ChangesPanel windowed class="h-full" />
      </template>
      <template #panel-github>
        <GithubPanel v-if="sessionId || (workspaceAgent && workspaceId)" :session-id="sessionId" :workspace-id="workspaceId" @insert="api?.getPanel('chat')?.api.setActive()" />
      </template>
      <template #panel-desktops="{ api: panelApi }">
        <SessionDesktopWindow v-if="sessionId" :session-id="sessionId" :panel-api="panelApi" />
      </template>
      <template #panel-terminal="{ api: panelApi, params }">
        <TerminalShellWindow
          :terminal-id="params.terminalId"
          @title="updateTerminalTitle(panelApi, params.terminalId, $event)"
        />
      </template>
      <template #panel-sessionPreview="{ params }">
        <SessionPreviewWindow v-if="params.request" :request="params.request" />
      </template>
      <template #panel-webPreview="{ api: panelApi, params }">
        <SessionWebPreviewWindow
          v-if="sessionId"
          :session-id="sessionId"
          :panel-api="panelApi"
          :initial-url="typeof params?.url === 'string' ? params.url : null"
          :navigation-id="typeof params?.navigationId === 'number' ? params.navigationId : undefined"
          @change="updateWebPreviewParams(panelApi, $event)"
        />
      </template>
      <template #defaultTab="params">
        <WindowTab
          :tab-id="params.api.id"
          v-bind="tabPresentation(params)"
          :close-label="t('toolbar.closeWindow', { title: params.api.title })"
          @close="closeTab(params)"
        />
      </template>
      <template #prefixHeaderActions="{ group }">
        <div
          v-if="group.id === topLeftGroupId && (!layout.standaloneSession || toolbarNeedsTrafficLightInset)"
          class="ml-1 flex h-full items-center pr-[3px]"
          :class="{ 'pl-20': toolbarNeedsTrafficLightInset }"
          :data-window-toolbar-group="group.id"
        >
          <WindowToolbar :history="false" />
        </div>
      </template>
      <template #leftHeaderActions="{ group }">
        <UiDropdownMenu v-if="sessionId || (workspaceAgent && activeGithubRepositories?.length)" :label="t('toolbar.addWindow')" trigger-variant="icon" trigger-class="app-no-drag mx-[3px]" menu-class="app-no-drag w-44">
          <template #trigger><Plus :size="16" :stroke-width="1.75" aria-hidden="true" /></template>
          <UiMenuItem v-if="sessionId" :disabled="changesOpen" data-window-type="changes" @select="openWindowTab('changes', group)"><template #icon><span class="text-xs font-semibold" aria-hidden="true">±</span></template>{{ t("panel.changes") }}</UiMenuItem>
          <UiMenuItem v-if="activeGithubRepositories?.length" :icon="GithubIcon" :disabled="githubOpen" data-window-type="github" @select="openWindowTab('github', group)">{{ t("githubSettings.title") }}</UiMenuItem>
          <UiMenuItem v-if="sessionId" :icon="MonitorPlay" :disabled="desktopsOpen" data-window-type="desktops" @select="openWindowTab('desktops', group)">{{ t("desktopOverview.title") }}</UiMenuItem>
          <UiMenuItem v-if="sessionId" :icon="SquareTerminal" :disabled="!sessionWorktreeId" data-window-type="terminal" @select="openWindowTab('terminal', group)">{{ t("terminal.new") }}</UiMenuItem>
          <UiMenuItem v-if="sessionId && webPreviewAvailable" :icon="Globe" data-window-type="web-preview" @select="openWindowTab('webPreview', group)">{{ t("webPreview.new") }}</UiMenuItem>
        </UiDropdownMenu>
      </template>
      <template #rightHeaderActions="{ group }">
        <div
          :id="windowHeaderActionsId(group.id)"
          class="mr-[6px] flex h-full items-center gap-[6px]"
          :class="{ 'titlebar-overlay-inset': group.id === topRightGroupId && (platform === 'win32' || platform === 'linux') }"
          data-window-header-actions
          :data-window-header-actions-group="group.id"
        />
      </template>
    </DockviewVue>
    <div v-if="terminalError" class="shrink-0 border-t border-ui-border p-2">
      <ErrorNotice :error="terminalError">
        <UiButton type="button" size="sm" @click="terminalError = null">{{ t("common.close") }}</UiButton>
      </ErrorNotice>
    </div>
  </section>
</template>

<style scoped>
.deskfleet-windows :deep(.dockview-theme-light) {
  /* Undo dockview's forced light scheme so native controls follow Appearance. */
  color-scheme: inherit;
  --dv-group-view-background-color: var(--ui-color-canvas);
  --dv-tabs-and-actions-container-background-color: var(--ui-color-canvas);
  --dv-activegroup-visiblepanel-tab-background-color: color-mix(in srgb, var(--ui-color-accent) 12%, transparent);
  --dv-activegroup-hiddenpanel-tab-background-color: transparent;
  --dv-inactivegroup-visiblepanel-tab-background-color: color-mix(in srgb, var(--ui-color-accent) 12%, transparent);
  --dv-inactivegroup-hiddenpanel-tab-background-color: transparent;
  --dv-activegroup-visiblepanel-tab-color: var(--ui-color-accent);
  --dv-activegroup-hiddenpanel-tab-color: var(--ui-color-text);
  --dv-inactivegroup-visiblepanel-tab-color: var(--ui-color-accent);
  --dv-inactivegroup-hiddenpanel-tab-color: var(--ui-color-text);
  --dv-tab-divider-color: var(--ui-color-border);
  --dv-tabs-container-scrollbar-color: color-mix(in srgb, var(--ui-color-text-faint) 50%, transparent);
  --dv-separator-border: var(--ui-color-border);
  --dv-icon-hover-background-color: var(--ui-color-hover);
  --dv-drag-over-background-color: color-mix(in srgb, var(--ui-color-accent) 18%, transparent);
  --dv-drag-over-border: 1px solid var(--ui-color-accent);
  --dv-drag-over-border-color: var(--ui-color-accent);
  --dv-edge-dock-indicator-color: var(--ui-color-accent);
  --dv-tabs-and-actions-container-height: 48px;
  --dv-tab-margin: 6px 3px;
  --dv-floating-border: 1px solid var(--ui-color-border-strong);
  --dv-floating-box-shadow: var(--ui-shadow-dialog);
}
.deskfleet-windows :deep(.dv-tabs-and-actions-container) {
  app-region: drag;
  -webkit-app-region: drag;
  padding-left: 2px;
  border-bottom: 1px solid var(--ui-color-border);
}
.deskfleet-windows :deep(.dv-tabs-container .dv-tab) {
  @apply app-no-drag squircle-lg;
  height: 36px;
  cursor: pointer;
  padding: 0;
  transition-property: var(--ui-tab-color-transition, background-color, color);
  transition-duration: var(--ui-duration-fast);
  transition-timing-function: var(--ui-ease-out);
}
/* The window that comes forward settles into its highlight, like a selected nav item. */
.deskfleet-windows :deep(.dv-tabs-container .dv-active-tab) { animation: ui-nav-select var(--ui-duration-base) var(--ui-ease-out); }
.deskfleet-windows :deep(.dv-tabs-container .dv-tab:focus-visible) {
  outline: 2px solid var(--ui-color-focus);
  outline-offset: -2px;
}
.deskfleet-windows :deep(.dv-tab::before),
.deskfleet-windows :deep(.dv-tab::after) { display: none; }
/* Override Dockview's tab background custom properties on the tab itself so its 6-class group rule resolves hover colors. */
.deskfleet-windows :deep(.dv-tabs-container .dv-active-tab:hover) {
  --dv-activegroup-visiblepanel-tab-background-color: color-mix(in srgb, var(--ui-color-accent) 20%, transparent);
  --dv-inactivegroup-visiblepanel-tab-background-color: color-mix(in srgb, var(--ui-color-accent) 20%, transparent);
}
.deskfleet-windows :deep(.dv-tabs-container .dv-inactive-tab:hover) {
  --dv-activegroup-hiddenpanel-tab-background-color: var(--ui-color-hover);
  --dv-inactivegroup-hiddenpanel-tab-background-color: var(--ui-color-hover);
}
.deskfleet-windows :deep(.dv-pre-actions-container > .dv-vue-part),
.deskfleet-windows :deep(.dv-left-actions-container > .dv-vue-part),
.deskfleet-windows :deep(.dv-right-actions-container > .dv-vue-part),
.deskfleet-windows :deep(.dv-tabs-overflow-dropdown-root) {
  display: flex;
  align-items: center;
}
.deskfleet-windows :deep(.dv-tabs-overflow-dropdown-default) {
  @apply ui-text-button mx-[3px] my-0 tabular-nums;
}
.deskfleet-windows :deep(.dv-tabs-overflow-dropdown-default > span) { padding-left: 0; }
.deskfleet-windows :deep(.dv-tabs-overflow-dropdown-default > svg) { display: none; }
.deskfleet-windows :deep(.dv-tabs-overflow-dropdown-default::after) {
  content: "";
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  background-color: currentColor;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") center / contain no-repeat;
}
.deskfleet-windows :deep(.dv-tabs-overflow-container) {
  @apply app-no-drag ui-menu mt-3.5 flex max-w-72 min-w-44 flex-col;
}
.deskfleet-windows :deep(.dv-tabs-overflow-container .dv-tab) {
  margin: 0;
  padding: 0;
  border-bottom: 0;
  background: transparent;
}
.deskfleet-windows :deep(.dv-tabs-overflow-container .dv-active-tab .ui-menu-item) {
  @apply ui-nav-active focus:bg-ui-accent/20 data-[highlighted]:bg-ui-accent/20;
}
.deskfleet-windows :deep(.dv-drop-target),
.deskfleet-windows :deep(.dv-drop-target-container) {
  --dv-transition-duration: 300ms;
}
.deskfleet-windows :deep(.dv-drop-target-anchor),
.deskfleet-windows :deep(.dv-drop-target > .dv-drop-target-dropzone > .dv-drop-target-selection) {
  transition-timing-function: var(--ui-ease-out);
}
.deskfleet-windows :deep(.dv-drop-target-anchor:not(.dv-drop-target-anchor-line)),
.deskfleet-windows :deep(.dv-drop-target-selection:not(.dv-drop-target-selection-line)),
.deskfleet-windows :deep(.dv-dnd-compass-edge-preview) {
  border: 0;
  background: transparent;
}
.deskfleet-windows :deep(.dv-drop-target-anchor:not(.dv-drop-target-anchor-line)::before),
.deskfleet-windows :deep(.dv-drop-target-selection:not(.dv-drop-target-selection-line)::before),
.deskfleet-windows :deep(.dv-dnd-compass-edge-preview::before) {
  @apply squircle-lg;
  content: "";
  position: absolute;
  inset: 0;
  border: var(--dv-drag-over-border);
  background-color: var(--dv-drag-over-background-color);
  animation: ui-overlay-in var(--ui-duration-base) var(--ui-ease-out);
  transition: inset var(--dv-transition-duration) var(--ui-ease-out), border-radius var(--dv-transition-duration) var(--ui-ease-out);
}
.deskfleet-windows :deep(.dv-drop-target-anchor.dv-drop-target-center:not(.dv-drop-target-content):not(.dv-drop-target-edge)::before),
.deskfleet-windows :deep(.dv-void-container > .dv-drop-target-dropzone > .dv-drop-target-selection:not(.dv-drop-target-selection-line)::before) {
  inset: 6px 8px;
}
.deskfleet-windows :deep(.dv-drop-target-anchor.dv-drop-target-content:not(.dv-drop-target-anchor-line)::before),
.deskfleet-windows :deep(.dv-drop-target-anchor.dv-drop-target-edge:not(.dv-drop-target-anchor-line)::before),
.deskfleet-windows :deep(:not(.dv-tab, .dv-void-container, .dv-tab-group-chip) > .dv-drop-target-dropzone > .dv-drop-target-selection:not(.dv-drop-target-selection-line)::before),
.deskfleet-windows :deep(.dv-dnd-compass-edge-preview::before) {
  @apply squircle-xl;
  inset: 8px;
}
.deskfleet-windows :deep(.dv-drop-target-anchor.dv-drop-target-anchor-line),
.deskfleet-windows :deep(.dv-drop-target-selection.dv-drop-target-selection-line) {
  @apply rounded-full;
}

@media (prefers-reduced-motion: reduce) {
  .deskfleet-windows :deep(.dv-drop-target),
  .deskfleet-windows :deep(.dv-drop-target-container) { --dv-transition-duration: 0ms; }
}
</style>
