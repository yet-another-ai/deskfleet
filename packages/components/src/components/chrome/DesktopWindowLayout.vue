<script setup lang="ts">
import "dockview-vue/dist/styles/dockview.css"
import { Columns2, ExternalLink, Plus, Rows2, X } from "@lucide/vue"
import { StorageSerializers, useLocalStorage, type RemovableRef } from "@vueuse/core"
import { computed, effectScope, nextTick, onScopeDispose, shallowRef, useSlots, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  DockviewVue,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewReadyEvent,
  type IDockviewPanelHeaderProps,
  type SerializedDockview,
  themeLight,
} from "dockview-vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import DockviewPanelHost from "./DockviewPanelHost.vue"
import {
  activatePanelById,
  addWindowPanel,
  computeOpenCompanionIds,
  countVisiblePanels,
  effectiveGroup,
  primaryPanel,
  primaryWindow,
  reconcilePanels,
  resolveTitlebarGroupIds,
  seedFreshPanels,
  setCompanionVisible,
  syncPanelMetadata,
} from "./dockview-layout.ts"
import WindowTab from "./WindowTab.vue"
import WindowToolbar from "./WindowToolbar.vue"
import type { WindowAction, WindowItem } from "./window-manager-types.ts"
import { windowHeaderActionsId } from "./windowHeaderActions.ts"

const props = defineProps<{
  storageKey?: string
  windows: WindowItem[]
  actions: WindowAction[]
  defaultActiveId?: string
  pendingActiveId?: string
  showAddMenu: boolean
  canPopout?: boolean
  lazyInactiveCompanions?: boolean
  deferRemoval?: (panelId: string) => boolean
  error?: unknown
}>()

const emit = defineEmits<{
  close: [id: string]
  popout: [id: string]
  fulfilledRequest: []
  topLeftGroupChange: [groupId: string | undefined]
  dismissError: []
}>()

const slots = useSlots()
const { t } = useI18n()
const platform = usePlatformClient().platform
const layout = useLayoutStore()

const panelSlotNames = computed(() => Object.keys(slots).filter(name => name.startsWith("panel-")))
const windowMap = computed(() => new Map(props.windows.map(item => [item.id, item])))
const companionWindows = computed(() => props.windows.filter(item => item.kind === "companion"))
const toolbarNeedsTrafficLightInset = computed(() => platform === "darwin" && !layout.sidebarOpen)
const showChromelessNavigation = computed(() => layout.chromelessRouteDiverged)

const api = shallowRef<DockviewApi>()
const topLeftGroupId = shallowRef<string>()
const topRightGroupId = shallowRef<string>()
const openCompanionIds = shallowRef<ReadonlySet<string>>(new Set())
let appliedStorageKey = props.storageKey
let pendingPlacementsCount = 0
let syncing = false
const disposables: { dispose(): void }[] = []
let layoutStorageScope = effectScope()
let boundStorageKey: string | undefined
let storedLayout: RemovableRef<SerializedDockview | null> | undefined
onScopeDispose(() => layoutStorageScope.stop())

function bindStoredLayout(key: string | undefined, forceRebind = false): RemovableRef<SerializedDockview | null> | undefined {
  if (!key) {
    if (storedLayout) {
      layoutStorageScope.stop()
      layoutStorageScope = effectScope()
      boundStorageKey = undefined
      storedLayout = undefined
    }
    return undefined
  }
  if (!forceRebind && storedLayout && boundStorageKey === key) return storedLayout
  layoutStorageScope.stop()
  layoutStorageScope = effectScope()
  boundStorageKey = key
  storedLayout = layoutStorageScope.run(() =>
    useLocalStorage<SerializedDockview | null>(key, null, {
      serializer: StorageSerializers.object,
      writeDefaults: false,
      flush: "sync",
      listenToStorageChanges: false,
      shallow: true,
      onError: () => {},
    }),
  )
  return storedLayout
}

function readStoredLayout(key: string): SerializedDockview | null {
  const saved = bindStoredLayout(key, true)?.value
  if (!saved) return null
  const parsed = structuredClone(saved)
  for (const [panelId, panel] of Object.entries(parsed.panels)) {
    const item = windowMap.value.get(panelId)
    if (item) panel.contentComponent = item.slot ?? item.id
  }
  return parsed
}

function runSync(fn: () => void): void {
  const previous = syncing
  syncing = true
  try { fn() } finally { syncing = previous }
}

function refreshOpenCompanions(): void {
  openCompanionIds.value = computeOpenCompanionIds(api.value, props.windows)
}

function updateTitlebarGroups(): void {
  const resolved = resolveTitlebarGroupIds(api.value)
  topLeftGroupId.value = resolved.topLeft
  topRightGroupId.value = resolved.topRight
  emit("topLeftGroupChange", resolved.topLeft)
}

function saveLayout(): void {
  const current = api.value
  if (syncing || !current || !props.storageKey) return
  const store = bindStoredLayout(props.storageKey)
  if (store) store.value = current.toJSON()
}

function isPanelClosable(panelId: string): boolean {
  const item = windowMap.value.get(panelId)
  return item ? (item.kind ?? "permanent") !== "permanent" : true
}

function tabPresentation(params: IDockviewPanelHeaderProps) {
  const overflow = params.tabLocation === "headerOverflow"
  const item = windowMap.value.get(params.api.id)
  const title = item?.title ?? params.api.title ?? params.api.id
  return {
    title,
    tooltip: item?.tooltip ?? title,
    icon: item?.icon,
    closable: isPanelClosable(params.api.id),
    overflow,
  }
}

function tabContextState(params: IDockviewPanelHeaderProps) {
  const panels = params.api.group.panels
  const index = panels.findIndex(panel => panel.id === params.api.id)
  const closable = isPanelClosable(params.api.id)
  const hasOtherClosable = panels.some(panel => panel.id !== params.api.id && isPanelClosable(panel.id))
  const hasRightClosable = index >= 0 && panels.slice(index + 1).some(panel => isPanelClosable(panel.id))
  const canSplit = panels.length > 1
  const canPopoutTab = Boolean(props.canPopout) && windowMap.value.get(params.api.id)?.canPopout !== false
    && (!layout.shellScope.chromeless || countVisiblePanels(api.value) > 1)
  return { closable, hasOtherClosable, hasRightClosable, canSplit, canPopoutTab }
}

function popoutTab(params: IDockviewPanelHeaderProps): void {
  const panelId = params.api.id
  const item = windowMap.value.get(panelId)
  if (item?.kind === "companion") {
    closePanelById(panelId)
  }
  queueMicrotask(() => emit("popout", panelId))
}

function closePanelById(panelId: string): void {
  const item = windowMap.value.get(panelId)
  const kind = item?.kind ?? "permanent"
  if (kind === "permanent") return

  if (item && kind === "companion") {
    queueMicrotask(() => {
      const current = api.value
      if (!current) return
      runSync(() => setCompanionVisible(current, props.windows, item, false))
      refreshOpenCompanions()
      saveLayout()
    })
    return
  }

  queueMicrotask(() => emit("close", panelId))
}

function closeTabs(params: IDockviewPanelHeaderProps, mode: "others" | "right"): void {
  const panels = params.api.group.panels
  const index = panels.findIndex(panel => panel.id === params.api.id)
  const slice = mode === "right" ? (index >= 0 ? panels.slice(index + 1) : []) : panels.filter(panel => panel.id !== params.api.id)
  for (const panel of slice) if (isPanelClosable(panel.id)) closePanelById(panel.id)
}

function splitTab(params: IDockviewPanelHeaderProps, position: "right" | "bottom"): void {
  if (params.api.group.panels.length <= 1) return
  params.api.moveTo({ group: params.api.group, position })
  params.api.setActive()
  updateTitlebarGroups()
  saveLayout()
}

function applyLayout(current: DockviewApi): void {
  appliedStorageKey = props.storageKey
  syncing = true
  let restored = false
  if (props.storageKey) {
    try {
      const saved = readStoredLayout(props.storageKey)
      if (saved) {
        current.fromJSON(saved)
        restored = true
      }
    } catch {
      const store = bindStoredLayout(props.storageKey)
      if (store) store.value = null
    }
  }

  const targetActive = props.pendingActiveId ?? props.defaultActiveId ?? primaryWindow(props.windows)?.id
  let mutated = false
  if (restored) {
    mutated = reconcilePanels(current, props.windows, windowMap.value, {
      restored: true,
      fallbackActiveId: targetActive,
      deferRemoval: props.deferRemoval,
      lazyInactiveCompanions: props.lazyInactiveCompanions,
    })
  } else {
    seedFreshPanels(current, props.windows, targetActive, props.deferRemoval, props.lazyInactiveCompanions)
    const mainGroup = primaryPanel(current, props.windows)?.api.group
    for (const group of current.groups) {
      if (group === mainGroup || group.panels.length === 0) continue
      const allInactiveCompanions = group.panels.every(panel => {
        if (panel.id === targetActive) return false
        const item = windowMap.value.get(panel.id)
        return item?.kind === "companion" && item.defaultActive === false
      })
      if (allInactiveCompanions) group.api.setVisible(false)
    }
  }

  updateTitlebarGroups()
  refreshOpenCompanions()
  syncing = false

  if (props.pendingActiveId && activatePanelById(current, props.pendingActiveId)) {
    emit("fulfilledRequest")
    saveLayout()
  } else if (!restored && props.defaultActiveId) {
    activatePanelById(current, props.defaultActiveId)
    saveLayout()
  } else if (mutated) {
    queueMicrotask(saveLayout)
  }
}

function syncWithWindows(): void {
  const current = api.value
  if (!current || pendingPlacementsCount > 0) return
  if (props.storageKey !== appliedStorageKey) {
    applyLayout(current)
    return
  }
  let changed = false
  runSync(() => {
    changed = reconcilePanels(current, props.windows, windowMap.value, {
      fallbackActiveId: props.pendingActiveId ?? props.defaultActiveId,
      deferRemoval: props.deferRemoval,
      lazyInactiveCompanions: props.lazyInactiveCompanions,
    })
  })
  if (props.pendingActiveId && activatePanelById(current, props.pendingActiveId)) {
    emit("fulfilledRequest")
    changed = true
  }
  updateTitlebarGroups()
  refreshOpenCompanions()
  if (changed) saveLayout()
}

function onReady(event: DockviewReadyEvent): void {
  api.value = event.api
  applyLayout(event.api)
  disposables.push(
    // Only individual tabs move between groups; header space moves the app window.
    event.api.onWillDragGroup(dragEvent => dragEvent.nativeEvent.preventDefault()),
    event.api.onDidLayoutChange(() => {
      updateTitlebarGroups()
      refreshOpenCompanions()
      saveLayout()
    }),
    event.api.onDidAddPanel(() => {
      refreshOpenCompanions()
    }),
    event.api.onDidRemovePanel(panel => {
      refreshOpenCompanions()
      const item = windowMap.value.get(panel.id)
      if (!syncing && item && (item.kind ?? "permanent") === "permanent") {
        queueMicrotask(() => {
          const current = api.value
          if (!current || current.getPanel(item.id) || !windowMap.value.has(item.id)) return
          addWindowPanel(current, props.windows, item, { activate: true })
          refreshOpenCompanions()
          saveLayout()
        })
      }
    }),
  )
}

function closeTab(params: IDockviewPanelHeaderProps): void {
  closePanelById(params.api.id)
}

function openCompanion(item: WindowItem, requestedGroup?: DockviewGroupPanel): boolean {
  const current = api.value
  if (!current) return false
  runSync(() => setCompanionVisible(current, props.windows, item, true, requestedGroup))
  refreshOpenCompanions()
  queueMicrotask(saveLayout)
  return true
}

function focus(panelId: string): boolean {
  const current = api.value
  if (!current) return false
  const item = windowMap.value.get(panelId)
  if (item?.kind === "companion") return openCompanion(item)
  if (activatePanelById(current, panelId)) {
    refreshOpenCompanions()
    saveLayout()
    return true
  }
  return false
}

async function runAction(
  action: WindowAction | undefined,
  clickedGroup?: DockviewGroupPanel,
  direction: "within" | "below" = "within",
): Promise<void> {
  if (!action || action.disabled) return
  pendingPlacementsCount++
  try {
    const createdId = await action.open()
    if (!createdId) return
    await nextTick()
    const current = api.value
    if (!current) return
    const item = windowMap.value.get(createdId)
    const mainPanel = primaryPanel(current, props.windows)
    if (item) {
      const existing = current.getPanel(item.id)
      if (existing) {
        syncPanelMetadata(existing, item)
      } else {
        addWindowPanel(current, props.windows, item, { group: clickedGroup, direction, activate: true })
        if (effectiveGroup(item) === "secondary" && clickedGroup === mainPanel?.api.group) {
          mainPanel?.api.setActive()
        }
      }
      const panel = current.getPanel(item.id)
      if (
        direction === "within"
        && clickedGroup
        && effectiveGroup(item) === "main"
        && panel
        && panel.api.group.id !== clickedGroup.id
      ) {
        panel.api.moveTo({ group: clickedGroup, index: clickedGroup.panels.length })
      }
      panel?.api.group.api.setVisible(true)
      panel?.api.setActive()
    } else {
      activatePanelById(current, createdId)
    }
    refreshOpenCompanions()
    saveLayout()
  } finally {
    pendingPlacementsCount--
    syncWithWindows()
  }
}

function openTerminalBelow(): void {
  const group = api.value?.groups.find(candidate => candidate.id === topLeftGroupId.value)
  const terminalAction = props.actions.find(action => action.id === "terminal")
  if (group && terminalAction) void runAction(terminalAction, group, "below")
}

watch(() => props.storageKey, () => {
  if (api.value) applyLayout(api.value)
}, { flush: "sync" })

watch(
  [
    () => props.windows.map(item => `${item.id}\0${item.title}\0${item.renderer ?? ""}\0${JSON.stringify(item.params ?? null)}`).join("\n"),
    () => props.deferRemoval,
  ],
  () => syncWithWindows(),
)

watch(() => props.pendingActiveId, id => {
  if (id && focus(id)) emit("fulfilledRequest")
})

onScopeDispose(() => {
  api.value = undefined
  disposables.splice(0).forEach(disposable => disposable.dispose())
})

defineExpose({ focus, openTerminalBelow, visiblePanelCount: () => countVisiblePanels(api.value) })
</script>

<template>
  <section class="deskfleet-windows flex min-h-0 min-w-0 flex-1 flex-col overflow-clip" :aria-label="t('toolbar.windows')">
    <DockviewVue
      class="min-h-0 w-full flex-1"
      :theme="themeLight"
      :get-tab-context-menu-items="() => []"
      @ready="onReady"
    >
      <template v-for="slotName in panelSlotNames" :key="slotName" #[slotName]="{ api: panelApi, params }">
        <DockviewPanelHost :panel-api="panelApi" v-slot="{ visible, activated }">
          <slot
            :name="slotName"
            :panel-id="panelApi.id"
            :params="params ?? {}"
            :active="visible"
            :visible="visible"
            :activated="activated"
          />
        </DockviewPanelHost>
      </template>
      <template #defaultTab="params">
        <UiContextMenu
          v-if="!tabPresentation(params).overflow"
          :label="tabPresentation(params).title || t('contextMenu.tabActions')"
          trigger-class="flex h-full items-center"
          menu-class="w-48"
        >
          <WindowTab
            :tab-id="params.api.id"
            v-bind="tabPresentation(params)"
            :close-label="t('toolbar.closeWindow', { title: params.api.title })"
            @close="closeTab(params)"
          />
          <template #menu>
            <template v-if="canPopout">
              <UiMenuItem :icon="ExternalLink" :disabled="!tabContextState(params).canPopoutTab" data-tab-action="open-in-new-window" @select="popoutTab(params)">{{ t("agent.openInNewWindow") }}</UiMenuItem>
              <UiMenuSeparator />
            </template>
            <UiMenuItem :icon="Columns2" :disabled="!tabContextState(params).canSplit" data-tab-action="split-right" @select="splitTab(params, 'right')">{{ t("contextMenu.splitRight") }}</UiMenuItem>
            <UiMenuItem :icon="Rows2" :disabled="!tabContextState(params).canSplit" data-tab-action="split-down" @select="splitTab(params, 'bottom')">{{ t("contextMenu.splitDown") }}</UiMenuItem>
            <UiMenuSeparator />
            <UiMenuItem :icon="X" :disabled="!tabContextState(params).closable" data-tab-action="close" @select="closeTab(params)">{{ t("contextMenu.closeTab") }}</UiMenuItem>
            <UiMenuItem inset :disabled="!tabContextState(params).hasOtherClosable" data-tab-action="close-others" @select="closeTabs(params, 'others')">{{ t("contextMenu.closeOtherTabs") }}</UiMenuItem>
            <UiMenuItem inset :disabled="!tabContextState(params).hasRightClosable" data-tab-action="close-right" @select="closeTabs(params, 'right')">{{ t("contextMenu.closeTabsToRight") }}</UiMenuItem>
          </template>
        </UiContextMenu>
        <WindowTab
          v-else
          :tab-id="params.api.id"
          v-bind="tabPresentation(params)"
          :close-label="t('toolbar.closeWindow', { title: params.api.title })"
          @close="closeTab(params)"
        />
      </template>
      <template #prefixHeaderActions="{ group }">
        <div
          v-if="group.id === topLeftGroupId && (!layout.shellScope.chromeless || showChromelessNavigation || toolbarNeedsTrafficLightInset || $slots.prefix)"
          class="ml-1 flex h-full items-center gap-1 pr-[3px]"
          :class="{ 'pl-20': toolbarNeedsTrafficLightInset }"
          :data-window-toolbar-group="group.id"
        >
          <WindowToolbar
            v-if="!layout.shellScope.chromeless || showChromelessNavigation || toolbarNeedsTrafficLightInset"
            class="app-no-drag"
            :history="showChromelessNavigation"
          />
          <slot name="prefix" />
        </div>
      </template>
      <template #leftHeaderActions="{ group }">
        <UiDropdownMenu v-if="showAddMenu" :label="t('toolbar.addWindow')" trigger-variant="icon" trigger-class="app-no-drag mx-[3px]" menu-class="app-no-drag w-44">
          <template #trigger><Plus :size="16" :stroke-width="1.75" aria-hidden="true" /></template>
          <UiMenuItem
            v-for="item in companionWindows"
            :key="item.id"
            :icon="typeof item.icon === 'string' ? undefined : item.icon"
            :disabled="openCompanionIds.has(item.id)"
            :data-window-type="item.id"
            @select="openCompanion(item, group)"
          >
            <template v-if="typeof item.icon === 'string'" #icon>
              <span class="text-xs font-semibold" aria-hidden="true">{{ item.icon }}</span>
            </template>
            {{ item.title }}
          </UiMenuItem>
          <UiMenuItem
            v-for="action in actions"
            :key="action.id"
            :icon="typeof action.icon === 'string' ? undefined : action.icon"
            :disabled="action.disabled"
            :data-window-type="action.id"
            @select="runAction(action, group)"
          >
            <template v-if="typeof action.icon === 'string'" #icon>
              <span class="text-xs font-semibold" aria-hidden="true">{{ action.icon }}</span>
            </template>
            {{ action.label }}
          </UiMenuItem>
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
    <div v-if="error" class="shrink-0 border-t border-ui-border p-2">
      <ErrorNotice :error="error">
        <UiButton type="button" size="sm" @click="emit('dismissError')">{{ t("common.close") }}</UiButton>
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
  @apply app-drag border-b border-ui-border pl-0.5;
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
