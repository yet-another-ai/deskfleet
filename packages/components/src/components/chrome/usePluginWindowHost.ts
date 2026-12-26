import { StorageSerializers, useLocalStorage, type RemovableRef } from "@vueuse/core"
import type { SerializedDockview } from "dockview-vue"
import {
  computed,
  defineComponent,
  effectScope,
  h,
  nextTick,
  onScopeDispose,
  reactive,
  ref,
  toRaw,
  watch,
  type ComputedRef,
  type EffectScope,
  type PropType,
  type VNode,
} from "vue"
import { useUiShell } from "../../core/container.ts"
import type {
  CustomWindowContribution,
  DispatchedCustomWindowRequest,
  OpenCustomWindowRequest,
  WindowHostContext,
  WindowInstanceEntry,
  WindowInstanceState,
  WindowTextGetter,
} from "../../sdk/windows.ts"
import UiScrollArea from "../common/UiScrollArea.vue"
import type { WindowAction, WindowItem } from "./window-manager-types.ts"

function resolveWindowText(text: WindowTextGetter, context: WindowHostContext): string {
  return typeof text === "function" ? text(context) : text
}

function matchesOpenTarget(
  context: WindowHostContext,
  target: OpenCustomWindowRequest["target"],
): boolean {
  if (!target) return true
  if (target.scopeId && target.scopeId !== context.scopeId) return false
  if (target.sessionId && target.sessionId !== context.sessionId) return false
  if (target.machineId && target.machineId !== context.machine?.id) return false
  return true
}

type StoredMobileWindowEntry = {
  readonly id: string
  readonly title?: string
} & Record<string, unknown>

function openScopedObjectStorage<T extends object>(
  scope: EffectScope,
  key: string,
): RemovableRef<T | null> {
  return scope.run(() =>
    useLocalStorage<T | null>(key, null, {
      serializer: StorageSerializers.object,
      writeDefaults: false,
      flush: "sync",
      listenToStorageChanges: false,
      shallow: true,
      onError: () => {},
    }),
  )!
}

function restoreInstanceState(
  windowDef: CustomWindowContribution,
  raw: Readonly<Record<string, unknown>>,
  context: WindowHostContext,
): WindowInstanceState | null {
  if (windowDef.restoreState) return windowDef.restoreState(raw, context)
  const { title, ...rest } = raw
  return {
    title: typeof title === "string" && title ? title : undefined,
    params: rest,
  }
}

function parseStoredInstances(
  windowDef: CustomWindowContribution,
  context: WindowHostContext,
  mobileStored: readonly StoredMobileWindowEntry[] | null | undefined,
  desktopPanels: SerializedDockview["panels"] | undefined,
): WindowInstanceEntry[] {
  if (windowDef.transient) return []
  if (mobileStored) {
    return mobileStored.flatMap(({ id, ...rest }) => {
      const state = id ? restoreInstanceState(windowDef, rest, context) : null
      return id && state ? [{ id, ...state }] : []
    })
  }

  if (!desktopPanels) return []
  const prefix = `${windowDef.id}:`
  return Object.entries(desktopPanels).flatMap(([panelId, panel]) => {
    if (!panelId.startsWith(prefix)) return []
    const entryId = panelId.slice(prefix.length)
    const state = entryId ? restoreInstanceState(windowDef, panel.params ?? {}, context) : null
    return entryId && state ? [{ id: entryId, ...state }] : []
  })
}

function wrapInScrollAreaIfNeeded(scroll: boolean | undefined, content: VNode): VNode {
  if (!scroll) return content
  return h(
    UiScrollArea,
    {
      orientation: "both",
      class: "h-full min-h-0",
      contentClass: "flex min-h-full flex-col p-3",
    },
    { default: () => content },
  )
}

export const PluginWindowOutlet = defineComponent({
  name: "PluginWindowOutlet",
  props: {
    renderPanel: {
      type: Function as PropType<
        (props: {
          readonly panelId: string
          readonly params: Record<string, unknown>
          readonly active: boolean
          readonly activated: boolean
        }) => VNode | null
      >,
      required: true,
    },
    panelId: { type: String, required: true },
    params: {
      type: Object as PropType<Record<string, unknown>>,
      required: true,
    },
    active: { type: Boolean, required: true },
    activated: { type: Boolean, required: true },
  },
  setup(props) {
    return () =>
      props.renderPanel({
        panelId: props.panelId,
        params: props.params,
        active: props.active,
        activated: props.activated,
      })
  },
})

export function usePluginWindowHost(options: {
  readonly hostContext: ComputedRef<WindowHostContext | undefined>
  readonly storageKey: ComputedRef<string | undefined>
  readonly focusPanel: (panelId: string) => void
  readonly initialPanel?: ComputedRef<{ readonly id: string; readonly state?: unknown } | undefined>
}) {
  const uiShell = useUiShell()
  const hostId = Symbol("deskfleet.windowHost")

  uiShell.state.activeWindowHosts.value = [
    ...uiShell.state.activeWindowHosts.value,
    { id: hostId, context: options.hostContext },
  ]

  const customInstances = ref<Record<string, WindowInstanceEntry[]>>({})
  const navigationIds = reactive<Record<string, number>>({})
  let storageScope = effectScope()
  let activeDesktopKey: string | undefined
  let desktopStore: RemovableRef<SerializedDockview | null> | undefined
  const mobileStores = new Map<string, RemovableRef<StoredMobileWindowEntry[] | null>>()

  function resetStorageScope(nextDesktopKey?: string): void {
    storageScope.stop()
    storageScope = effectScope()
    activeDesktopKey = nextDesktopKey
    mobileStores.clear()
    desktopStore = nextDesktopKey
      ? openScopedObjectStorage<SerializedDockview>(storageScope, nextDesktopKey)
      : undefined
  }

  function getMobileStore(
    windowDef: CustomWindowContribution,
    context: WindowHostContext | undefined,
  ): RemovableRef<StoredMobileWindowEntry[] | null> | undefined {
    const mobileKey = context ? windowDef.mobileStorageKey?.(context) : undefined
    if (!mobileKey) return undefined
    let store = mobileStores.get(mobileKey)
    if (!store) {
      store = openScopedObjectStorage<StoredMobileWindowEntry[]>(storageScope, mobileKey)
      mobileStores.set(mobileKey, store)
    }
    return store
  }

  function persistMobileInstances(
    windowDef: CustomWindowContribution,
    context: WindowHostContext | undefined,
    entries: readonly WindowInstanceEntry[],
  ): void {
    const store = getMobileStore(windowDef, context)
    if (!store) return
    store.value = entries.map(entry => ({
      ...entry.params,
      id: entry.id,
      title: entry.title,
    }))
  }

  onScopeDispose(() => {
    storageScope.stop()
    mobileStores.clear()
    uiShell.state.activeWindowHosts.value = uiShell.state.activeWindowHosts.value.filter(
      entry => entry.id !== hostId,
    )
  })

  const allowedCustomWindows = computed<readonly CustomWindowContribution[]>(() => {
    const ctx = options.hostContext.value
    if (!ctx) return []
    return uiShell.state.customWindows.value.filter(win => !win.when || win.when(ctx))
  })

  watch(
    [() => options.hostContext.value?.scopeId, () => options.storageKey.value, allowedCustomWindows] as const,
    ([scopeId, desktopStorageKey, allowed], [prevScopeId]) => {
      const scopeChanged = scopeId !== prevScopeId
      if (scopeChanged) {
        for (const key of Object.keys(navigationIds)) delete navigationIds[key]
      }
      const ctx = options.hostContext.value
      if (!ctx) {
        resetStorageScope()
        customInstances.value = {}
        return
      }
      if (scopeChanged || desktopStorageKey !== activeDesktopKey) {
        resetStorageScope(desktopStorageKey)
      }
      const nextMap: Record<string, WindowInstanceEntry[]> = {}
      const targetPanel = options.initialPanel?.value
      for (const win of allowed) {
        const prefix = `${win.id}:`
        if (!scopeChanged && customInstances.value[win.id]) {
          nextMap[win.id] = customInstances.value[win.id]!
        } else if (targetPanel) {
          if (targetPanel.id.startsWith(prefix)) {
            const entryId = targetPanel.id.slice(prefix.length)
            const raw = (targetPanel.state && typeof targetPanel.state === "object")
              ? (targetPanel.state as Record<string, unknown>)
              : {}
            const restored = entryId ? restoreInstanceState(win, raw, ctx) : null
            nextMap[win.id] = entryId && restored ? [{ id: entryId, ...restored }] : []
          } else {
            nextMap[win.id] = []
          }
        } else {
          const mobileStore = getMobileStore(win, ctx)
          nextMap[win.id] = parseStoredInstances(
            win,
            ctx,
            mobileStore?.value,
            desktopStore?.value?.panels,
          )
        }
      }
      customInstances.value = nextMap
    },
    { immediate: true, flush: "sync" },
  )

  function updateCustomParams(
    win: CustomWindowContribution,
    entryId: string,
    nextParams: Record<string, unknown>,
  ): void {
    const ctx = options.hostContext.value
    if (!ctx) return
    const currentList = customInstances.value[win.id] ?? []
    const index = currentList.findIndex(entry => entry.id === entryId)
    if (index < 0) return
    const current = currentList[index]!
    const restored = win.restoreState
      ? win.restoreState({ ...nextParams, title: current.title }, ctx)
      : { title: current.title, params: { ...nextParams } }
    if (!restored || JSON.stringify(current.params) === JSON.stringify(restored.params)) return
    const updated = currentList.map((entry, idx) =>
      idx === index ? { ...entry, params: restored.params } : entry,
    )
    customInstances.value = { ...customInstances.value, [win.id]: updated }
    persistMobileInstances(win, ctx, updated)
  }

  function updateCustomTitle(
    win: CustomWindowContribution,
    entryId: string,
    nextTitle: string,
  ): void {
    const ctx = options.hostContext.value
    const normalizedTitle = nextTitle.trim() || undefined
    const currentList = customInstances.value[win.id] ?? []
    const index = currentList.findIndex(entry => entry.id === entryId)
    if (index < 0 || currentList[index]!.title === normalizedTitle) return
    const updated = currentList.map((entry, idx) =>
      idx === index
        ? {
            id: entry.id,
            params: entry.params,
            title: normalizedTitle,
          }
        : entry,
    )
    customInstances.value = { ...customInstances.value, [win.id]: updated }
    persistMobileInstances(win, ctx, updated)
  }

  function applyOpenRequest(dispatched: DispatchedCustomWindowRequest): void {
    const ctx = options.hostContext.value
    if (!ctx || !matchesOpenTarget(ctx, dispatched.target)) return
    const activeTop = uiShell.state.activeWindowHosts.value.at(-1)
    if (activeTop && activeTop.id !== hostId && !dispatched.target) return
    const win = allowedCustomWindows.value.find(entry => entry.id === dispatched.windowId)
    if (!win) return
    const requestedState: WindowInstanceState = {
      title: dispatched.title,
      params: { ...dispatched.params },
    }
    const currentList = customInstances.value[win.id] ?? []
    const reusable = win.findReusableInstance?.(currentList, requestedState)
    let panelId: string
    let nextList: WindowInstanceEntry[]
    if (reusable) {
      nextList = currentList.map(entry =>
        entry.id === reusable.id
          ? {
              id: entry.id,
              params: requestedState.params,
              title: requestedState.title || entry.title,
            }
          : entry,
      )
      panelId = `${win.id}:${reusable.id}`
    } else {
      const id = crypto.randomUUID()
      nextList = [...currentList, { id, ...requestedState }]
      panelId = `${win.id}:${id}`
    }
    customInstances.value = { ...customInstances.value, [win.id]: nextList }
    navigationIds[panelId] = dispatched.id
    persistMobileInstances(win, ctx, nextList)
    void nextTick(() => options.focusPanel(panelId))
  }

  watch(() => uiShell.state.lastWindowOpenRequest.value, request => {
    if (request) applyOpenRequest(request)
  })

  const activeStaticSystemWindows = computed(() => {
    const ctx = options.hostContext.value
    if (!ctx) return []
    return uiShell.state.systemStaticWindows.value.filter(win => win.when(ctx))
  })

  const pluginWindows = computed<readonly WindowItem[]>(() => {
    const ctx = options.hostContext.value
    if (!ctx) return []

    const staticItems = activeStaticSystemWindows.value.map<WindowItem>(win => {
      const title = resolveWindowText(win.title, ctx)
      return {
        id: win.id,
        slot: "plugin-window",
        title,
        tooltip: win.tooltip ? resolveWindowText(win.tooltip, ctx) : title,
        icon: win.icon,
        kind: win.kind,
        group: win.group,
        initialWidth: win.initialWidth,
        defaultActive: win.defaultActive,
        lazy: win.lazy,
        unopenedKind: win.unopenedKind ?? win.id,
        unopenedLabel: win.unopenedLabel ? resolveWindowText(win.unopenedLabel, ctx) : undefined,
        renderer: win.renderer,
      }
    })

    const customItems = allowedCustomWindows.value.flatMap<WindowItem>(win => {
      const fallbackTitle = resolveWindowText(win.defaultTitle, ctx)
      const entries = customInstances.value[win.id] ?? []
      return entries.map<WindowItem>(entry => {
        const title = entry.title || fallbackTitle
        return {
          id: `${win.id}:${entry.id}`,
          slot: "plugin-window",
          title,
          tooltip: win.tooltip ? resolveWindowText(win.tooltip, ctx) : undefined,
          icon: win.icon,
          kind: "removable",
          group: win.group ?? "secondary",
          initialWidth: win.initialWidth,
          renderer: win.renderer,
          lazy: win.lazy,
          unopenedKind: win.unopenedKind ?? win.id,
          params: {
            ...entry.params,
            title: entry.title,
          },
        }
      })
    })

    return [...staticItems, ...customItems]
  })

  const pluginActions = computed<readonly WindowAction[]>(() => {
    const ctx = options.hostContext.value
    if (!ctx) return []
    return allowedCustomWindows.value.flatMap<WindowAction>(win => {
      if (!win.createAction) return []
      const actionSpec = win.createAction
      return [{
        id: win.id,
        label: resolveWindowText(actionSpec.label, ctx),
        mobileAttr: actionSpec.mobileAttr,
        placement: actionSpec.placement,
        icon: actionSpec.icon,
        open: () => {
          const id = crypto.randomUUID()
          const initial = actionSpec.initialState?.(ctx) ?? { params: {} }
          const nextList = [...(customInstances.value[win.id] ?? []), { id, ...initial }]
          customInstances.value = { ...customInstances.value, [win.id]: nextList }
          persistMobileInstances(win, ctx, nextList)
          return `${win.id}:${id}`
        },
      }]
    })
  })

  function handlePluginWindowClose(panelId: string): boolean {
    const ctx = options.hostContext.value
    for (const win of allowedCustomWindows.value) {
      const prefix = `${win.id}:`
      if (!panelId.startsWith(prefix)) continue
      const entryId = panelId.slice(prefix.length)
      const nextList = (customInstances.value[win.id] ?? []).filter(entry => entry.id !== entryId)
      customInstances.value = { ...customInstances.value, [win.id]: nextList }
      delete navigationIds[panelId]
      persistMobileInstances(win, ctx, nextList)
      return true
    }
    return false
  }

  function renderPluginPanel(props: {
    readonly panelId: string
    readonly params: Record<string, unknown>
    readonly active: boolean
    readonly activated: boolean
  }): VNode | null {
    const ctx = options.hostContext.value
    if (!ctx) return null

    const staticWin = activeStaticSystemWindows.value.find(win => win.id === props.panelId)
    if (staticWin) {
      if (staticWin.lazy && !props.activated) return null
      return wrapInScrollAreaIfNeeded(
        staticWin.scroll,
        h(staticWin.component, { context: ctx, active: props.active }),
      )
    }

    for (const win of allowedCustomWindows.value) {
      const prefix = `${win.id}:`
      if (!props.panelId.startsWith(prefix)) continue
      if (win.lazy && !props.activated) return null
      const entryId = props.panelId.slice(prefix.length)
      const entry = (customInstances.value[win.id] ?? []).find(item => item.id === entryId)
      return wrapInScrollAreaIfNeeded(
        win.scroll,
        h(win.component, {
          context: ctx,
          title: entry?.title || resolveWindowText(win.defaultTitle, ctx),
          params: entry?.params ?? props.params,
          navigationId: navigationIds[props.panelId],
          active: props.active,
          onUpdateParams: (nextParams: Record<string, unknown>) => updateCustomParams(win, entryId, nextParams),
          onUpdateTitle: (nextTitle: string) => updateCustomTitle(win, entryId, nextTitle),
        }),
      )
    }

    return null
  }

  function serializePanelState(panelId: string): unknown {
    for (const win of allowedCustomWindows.value) {
      const prefix = `${win.id}:`
      if (!panelId.startsWith(prefix)) continue
      const entryId = panelId.slice(prefix.length)
      const entry = (customInstances.value[win.id] ?? []).find(item => item.id === entryId)
      if (!entry) return undefined
      return {
        ...structuredClone(toRaw(entry.params)),
        ...(entry.title ? { title: entry.title } : {}),
      }
    }
    return undefined
  }

  return {
    pluginWindows,
    pluginActions,
    handlePluginWindowClose,
    serializePanelState,
    renderPluginPanel,
  }
}
