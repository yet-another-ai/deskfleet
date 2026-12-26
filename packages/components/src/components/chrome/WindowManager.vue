<script setup lang="ts">
import { SquareTerminal } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { computed, defineAsyncComponent, inject, nextTick, provide, ref, shallowRef, useId, useSlots, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { routerKey } from "vue-router"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { truncateGeneratedTitle } from "@deskfleet/protocol/titles"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { useOpenInNewWindow } from "../../composables/useOpenInNewWindow.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { router as appRouter } from "../../router/index.ts"
import type { WindowHostContext } from "../../sdk/windows.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import DesktopWindowLayout from "./DesktopWindowLayout.vue"
import MobileWindowManager from "./MobileWindowManager.vue"
import { PluginWindowOutlet, usePluginWindowHost } from "./usePluginWindowHost.ts"
import type {
  TerminalShellSummary,
  WindowAction,
  WindowActiveRequest,
  WindowItem,
  WindowManagerHandle,
} from "./window-manager-types.ts"
import { newTerminalWindowKey, windowHeaderActionsId, windowHeaderActionsTarget, windowHeaderActionsTargetKey } from "./windowHeaderActions.ts"

const props = withDefaults(defineProps<{
  /** Outer landmark element on compact viewports; pass `"div"` when already hosted inside `<main>`. */
  as?: "main" | "div"
  /** Explicit compact-mode override (e.g. component stories); defaults to viewport `layout.compact`. */
  compact?: boolean
  /** Owner scope key; changing resets mobile visited state and active-request consumption. */
  scopeKey?: string
  /** LocalStorage key for persisting desktop Dockview layout. */
  storageKey?: string
  /** Open/available windows rendered via `#panel-<slot>` slots. */
  windows?: WindowItem[]
  /** Add-window actions offered in desktop `+` menu and mobile overview bottom bar. */
  actions?: WindowAction[]
  /** Fallback window ID activated on fresh layout or after the active window is removed. */
  defaultActiveId?: string
  /** One-shot focus request (such as a deep-linked tool or terminal) consumed once per `token`. */
  activeRequest?: WindowActiveRequest
  /** Owner's terminal shells reconciled automatically as `terminal:<id>` windows. */
  terminals?: TerminalShellSummary[]
  /** Factory to create a new terminal; omit/undefined to disable terminal creation. */
  createTerminal?: () => Promise<Pick<TerminalSummary, "id">>
  /** Whether to show desktop `+` menu and mobile overview button. */
  showAddMenu?: boolean
  /** Panel ID for which teleported header actions are visible on compact viewports. */
  mobileHeaderActionsFor?: string
  /** Optional window host context enabling `windowsSdkKey` and `systemWindowsKey` plugins on this `<WindowManager>`. */
  hostContext?: WindowHostContext
}>(), {
  as: "main",
  compact: undefined,
  windows: () => [],
  actions: () => [],
  terminals: () => [],
  showAddMenu: true,
})

const emit = defineEmits<{
  close: [id: string]
}>()

const slots = useSlots()
const { t } = useI18n()
const activeRouter = inject(routerKey, appRouter)
const platformClient = usePlatformClient()
const account = useAccountSession()
const newWindow = useOpenInNewWindow()
const layout = useLayoutStore()
const { compact: viewportCompact, shellScope } = storeToRefs(layout)
const isCompact = computed(() => props.compact ?? viewportCompact.value)
const initialPanel = computed(() => shellScope.value.panel)
const isPanelFocusedWindow = computed(() => Boolean(initialPanel.value))
const effectiveStorageKey = computed(() => isPanelFocusedWindow.value ? undefined : props.storageKey)
const canPopoutPanels = computed(() => newWindow.canOpen())

const terminalsStore = useTerminalsStore()
const TerminalShellWindow = defineAsyncComponent(() => import("../terminal/TerminalShellWindow.vue"))
if (!terminalsStore.loaded) void terminalsStore.refresh()

const desktopRef = useTemplateRef<{ focus(id: string): boolean; openTerminalBelow(): void; visiblePanelCount(): number }>("desktopRef")
const mobileRef = useTemplateRef<{ focus(id: string): boolean }>("mobileRef")

const desktopTopLeftGroupId = shallowRef<string>()
const mobileHeaderKey = `mobile-${useId()}`
const mobileHeaderId = windowHeaderActionsId(mobileHeaderKey)

provide(windowHeaderActionsTargetKey, computed(() => {
  if (isCompact.value) return windowHeaderActionsTarget(mobileHeaderKey)
  return desktopTopLeftGroupId.value ? windowHeaderActionsTarget(desktopTopLeftGroupId.value) : undefined
}))

provide(newTerminalWindowKey, () => {
  desktopRef.value?.openTerminalBelow()
})

const terminalError = shallowRef<unknown>(null)
const closingTerminals = new Set<string>()

// Decouple per-window terminal tab attachment from daemon PTY process lifetime (`hangup`).
const initialTerminalId = initialPanel.value?.id.startsWith("terminal:")
  ? initialPanel.value.id.slice("terminal:".length)
  : undefined
const detachedTerminalIds = ref<Set<string>>(new Set())
const attachedPopoutTerminalIds = ref<Set<string>>(
  initialTerminalId ? new Set([initialTerminalId]) : new Set(),
)

function attachTerminalInView(terminalId: string): void {
  if (isPanelFocusedWindow.value) {
    const next = new Set(attachedPopoutTerminalIds.value)
    next.add(terminalId)
    attachedPopoutTerminalIds.value = next
  } else if (detachedTerminalIds.value.has(terminalId)) {
    const next = new Set(detachedTerminalIds.value)
    next.delete(terminalId)
    detachedTerminalIds.value = next
  }
}

function detachTerminalFromView(terminalId: string): void {
  if (isPanelFocusedWindow.value) {
    const next = new Set(attachedPopoutTerminalIds.value)
    next.delete(terminalId)
    attachedPopoutTerminalIds.value = next
  } else {
    const next = new Set(detachedTerminalIds.value)
    next.add(terminalId)
    detachedTerminalIds.value = next
  }
}

const isTerminalAttached = (id: string): boolean =>
  isPanelFocusedWindow.value
    ? attachedPopoutTerminalIds.value.has(id)
    : !detachedTerminalIds.value.has(id)

const terminalLabel = (shell: TerminalShellSummary, index: number): string =>
  terminalsStore.titles[shell.id]?.trim() || shell.title?.trim() || t("terminal.tab", { number: index + 1 })

const terminalWindows = computed<WindowItem[]>(() =>
  props.terminals.flatMap((shell, index) =>
    isTerminalAttached(shell.id)
      ? [{
          id: `terminal:${shell.id}`,
          slot: "terminal",
          title: terminalsStore.titles[shell.id]?.trim() || t("terminal.tab", { number: index + 1 }),
          icon: SquareTerminal,
          kind: "removable" as const,
          group: "main" as const,
          lazy: true,
          unopenedKind: "terminal",
          unopenedLabel: t("mobileViews.openTerminal"),
          renderer: "always" as const,
          params: { terminalId: shell.id },
        }]
      : [],
  ),
)

const reattachTerminalActions = computed<WindowAction[]>(() =>
  props.terminals.flatMap((shell, index) =>
    !isTerminalAttached(shell.id)
      ? [{
          id: `reattach-terminal:${shell.id}`,
          label: terminalLabel(shell, index),
          icon: SquareTerminal,
          mobileHidden: true,
          open: () => {
            attachTerminalInView(shell.id)
            return `terminal:${shell.id}`
          },
        }]
      : [],
  ),
)

const focusWindowById = (id: string): boolean =>
  (isCompact.value ? mobileRef.value?.focus(id) : desktopRef.value?.focus(id)) ?? false

const {
  pluginWindows,
  pluginActions,
  handlePluginWindowClose,
  serializePanelState,
  renderPluginPanel,
} = usePluginWindowHost({
  hostContext: computed(() => props.hostContext),
  storageKey: effectiveStorageKey,
  focusPanel: id => { focusWindowById(id) },
  initialPanel,
})

const rawAllWindows = computed<WindowItem[]>(() => {
  const combined = [...props.windows, ...pluginWindows.value]
  const leading = combined.filter(item => !item.id.includes(":"))
  const trailing = combined.filter(item => item.id.includes(":"))
  return [...leading, ...terminalWindows.value, ...trailing]
})

const allWindows = computed<WindowItem[]>(() => {
  const targetId = initialPanel.value?.id
  if (!targetId) return rawAllWindows.value
  return rawAllWindows.value.map(item => {
    if (item.id === targetId) {
      return {
        ...item,
        kind: item.kind === "removable" ? "removable" : "permanent",
        group: "main",
        defaultActive: true,
      }
    }
    if ((item.kind ?? "permanent") === "permanent" || item.kind === "companion") {
      return { ...item, kind: "companion", defaultActive: false }
    }
    return item
  })
})

const terminalAction = computed<WindowAction>(() => ({
  id: "terminal",
  label: t("terminal.new"),
  icon: SquareTerminal,
  disabled: !props.createTerminal,
  mobileHidden: !props.createTerminal,
  open: async () => {
    if (!props.createTerminal) return undefined
    terminalError.value = null
    try {
      const shell = await props.createTerminal()
      attachTerminalInView(shell.id)
      return `terminal:${shell.id}`
    } catch (reason) {
      terminalError.value = reason
      return undefined
    }
  },
}))

const allActions = computed<WindowAction[]>(() => {
  const combined = [...props.actions, ...pluginActions.value]
  const before = combined.filter(action => action.placement === "before-terminal")
  const after = combined.filter(action => action.placement !== "before-terminal")
  return [...before, terminalAction.value, ...reattachTerminalActions.value, ...after]
})

const deferRemoval = computed(() => {
  if (terminalsStore.loaded) return undefined
  return (panelId: string) => panelId.startsWith("terminal:")
})

const fulfilledToken = ref("")
watch(() => props.scopeKey, () => {
  fulfilledToken.value = ""
  terminalError.value = null
}, { flush: "sync" })

const effectiveDefaultActiveId = computed(() => initialPanel.value?.id ?? props.defaultActiveId)
const effectiveActiveRequest = computed<WindowActiveRequest | undefined>(() => {
  if (props.activeRequest) return props.activeRequest
  const targetId = initialPanel.value?.id
  return targetId ? { token: `panel:${targetId}`, panelId: targetId } : undefined
})

const pendingActiveId = computed(() => {
  const req = effectiveActiveRequest.value
  if (!req || req.token === fulfilledToken.value) return undefined
  return [req.panelId, req.fallbackPanelId].find(
    id => Boolean(id) && allWindows.value.some(item => item.id === id),
  )
})

function markRequestFulfilled(): void {
  if (effectiveActiveRequest.value) fulfilledToken.value = effectiveActiveRequest.value.token
}

function updateTerminalTitle(terminalId: string, title: string): void {
  terminalsStore.titles[terminalId] = truncateGeneratedTitle(title)
}

function maybeCloseEmptyFocusedWindow(): void {
  if (!isPanelFocusedWindow.value) return
  void nextTick(() => {
    if (desktopRef.value && desktopRef.value.visiblePanelCount() === 0) window.close()
  })
}

function handlePopoutWindow(panelId: string): void {
  const item = allWindows.value.find(entry => entry.id === panelId)
  const panelState = serializePanelState(panelId)
  const machineId = props.hostContext?.machine?.id ?? account?.machineId?.value ?? platformClient.target?.id
  const teamId = props.hostContext?.machine?.teamId ?? account?.teamId?.value

  if (panelId.startsWith("terminal:")) {
    detachTerminalFromView(panelId.slice("terminal:".length))
  } else if (item?.kind === "removable") {
    if (!handlePluginWindowClose(panelId)) emit("close", panelId)
  }

  newWindow.openRoute(activeRouter.currentRoute.value.fullPath, {
    mode: "chromeless",
    ...(teamId ? { teamId } : {}),
    ...(machineId ? { machineId } : {}),
    panel: { id: panelId, state: panelState },
  })
}

async function handleCloseWindow(panelId: string): Promise<void> {
  if (panelId.startsWith("terminal:")) {
    const terminalId = panelId.slice("terminal:".length)
    if (closingTerminals.has(terminalId)) return
    closingTerminals.add(terminalId)
    terminalError.value = null
    try {
      await terminalsStore.hangup(terminalId)
      detachTerminalFromView(terminalId)
      maybeCloseEmptyFocusedWindow()
    } catch (reason) {
      terminalError.value = reason
    } finally {
      closingTerminals.delete(terminalId)
    }
    return
  }
  if (handlePluginWindowClose(panelId)) {
    maybeCloseEmptyFocusedWindow()
    return
  }
  emit("close", panelId)
  maybeCloseEmptyFocusedWindow()
}

// A shell that exits on its own closes its tab, matching the explicit hangup action.
watch(() => props.terminals, (next, previous) => {
  const running = new Set(previous.filter(terminal => terminal.status === "running").map(terminal => terminal.id))
  for (const terminal of next) {
    if (terminal.status === "exited" && terminal.kind !== "acp" && running.has(terminal.id)) {
      void handleCloseWindow(`terminal:${terminal.id}`)
    }
  }
})

const forwardedSlotNames = computed(() =>
  Object.keys(slots).filter(
    name => name.startsWith("panel-") && name !== "panel-terminal" && name !== "panel-plugin-window",
  ),
)

defineExpose<WindowManagerHandle>({
  focus: focusWindowById,
})
</script>

<template>
  <DesktopWindowLayout
    v-if="!isCompact"
    ref="desktopRef"
    :storage-key="effectiveStorageKey"
    :windows="allWindows"
    :actions="allActions"
    :default-active-id="effectiveDefaultActiveId"
    :pending-active-id="pendingActiveId"
    :show-add-menu="showAddMenu || pluginActions.length > 0 || isPanelFocusedWindow"
    :can-popout="canPopoutPanels"
    :lazy-inactive-companions="isPanelFocusedWindow"
    :defer-removal="deferRemoval"
    :error="terminalError"
    @close="handleCloseWindow"
    @popout="handlePopoutWindow"
    @fulfilled-request="markRequestFulfilled"
    @top-left-group-change="desktopTopLeftGroupId = $event"
    @dismiss-error="terminalError = null"
  >
    <template v-if="$slots.prefix" #prefix>
      <slot name="prefix" :compact="false" />
    </template>
    <template #panel-terminal="{ params, activated }">
      <TerminalShellWindow
        v-if="activated && typeof params.terminalId === 'string'"
        :terminal-id="params.terminalId"
        @title="updateTerminalTitle(params.terminalId, $event)"
      />
    </template>
    <template #panel-plugin-window="{ panelId, params, active, activated }">
      <PluginWindowOutlet
        :render-panel="renderPluginPanel"
        :panel-id="panelId"
        :params="params"
        :active="active"
        :activated="activated"
      />
    </template>
    <template v-for="slotName in forwardedSlotNames" :key="slotName" #[slotName]="slotProps">
      <slot :name="slotName" v-bind="slotProps" :compact="false" />
    </template>
  </DesktopWindowLayout>

  <MobileWindowManager
    v-else
    ref="mobileRef"
    :as="as"
    :scope-key="scopeKey"
    :windows="allWindows"
    :actions="allActions"
    :default-active-id="effectiveDefaultActiveId"
    :pending-active-id="pendingActiveId"
    :show-overview-button="showAddMenu || pluginActions.length > 0 || pluginWindows.length > 0"
    :header-id="mobileHeaderId"
    :header-actions-for="mobileHeaderActionsFor"
    :error="terminalError"
    :on-close-window="handleCloseWindow"
    @fulfilled-request="markRequestFulfilled"
  >
    <template v-if="$slots.prefix" #prefix>
      <slot name="prefix" :compact="true" />
    </template>
    <template #panel-terminal="{ params }">
      <TerminalShellWindow
        v-if="typeof params.terminalId === 'string'"
        :terminal-id="params.terminalId"
        @title="updateTerminalTitle(params.terminalId, $event)"
      />
    </template>
    <template #panel-plugin-window="{ panelId, params, active, activated }">
      <PluginWindowOutlet
        :render-panel="renderPluginPanel"
        :panel-id="panelId"
        :params="params"
        :active="active"
        :activated="activated"
      />
    </template>
    <template v-for="slotName in forwardedSlotNames" :key="slotName" #[slotName]="slotProps">
      <slot :name="slotName" v-bind="slotProps" :compact="true" />
    </template>
  </MobileWindowManager>
</template>
