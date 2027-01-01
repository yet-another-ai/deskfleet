import { clearConversationOwner, conversationCacheKey, createConversationCache } from "../services/conversation-cache.ts"
import { clearMachinePreviews, createMachinePreview, machinePreviewKey } from "../services/machine-preview.ts"
import { createWorkspaceAgentClient } from "../services/workspace-agent-client.ts"
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia"
import { computed, createApp, h, inject, nextTick, onScopeDispose, ref, shallowReactive, vaporInteropPlugin, watch, type Component, type InjectionKey, type Slots } from "vue"
import type { Machine } from "@deskfleet/client/central"
import type { DeskfleetDesktopApi, HostApi } from "@deskfleet/client/desktop-api"
import { remoteMachineClient } from "@deskfleet/client/remote"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import { accountSessionKey, type AccountSession } from "./useAccountSession.ts"
import { platformClientKey } from "./usePlatformClient.ts"
import { createHiddenWorkspaces, type HiddenWorkspaces } from "./useHiddenWorkspaces.ts"
import { createSidebarFilter, type SidebarFilterState } from "./useSidebarFilter.ts"
import { createSidebarFolders, type SidebarFolders } from "./useSidebarFolders.ts"
import { createSidebarPanel, panelForRouteName, type SidebarPanelState } from "./useSidebarPanel.ts"
import { createWorkspaceAgentSummary, workspaceAgentSummaryKey, type WorkspaceAgentSummaryStore } from "./useWorkspaceAgentSummary.ts"
import { getActiveUiShell, provideUiShell } from "../core/container.ts"
import { i18n } from "../i18n/index.ts"
import { router } from "../router/index.ts"
import { appearanceStoreKey, type useAppearanceStore } from "../stores/appearance.ts"
import { outlineAudioStoreKey, type useOutlineAudioStore } from "../stores/outline-audio.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useTerminalsStore } from "../stores/terminals.ts"
import { machineBatteriesKey, type MachineBatteriesStore } from "../stores/machine-batteries.ts"
import { promptSnippetsStoreKey, type PromptSnippetsStore } from "../stores/prompt-snippets.ts"
import { installErrorReporting } from "../services/error-reporting.ts"

export interface MachineRuntime {
  state: ReturnType<typeof createPinia>
  api: DeskfleetDesktopApi
  refreshCatalog(): void | Promise<void>
  updateMachine(machine: Machine, rosterRefreshed?: boolean): void
  mount(component: Component, root: Element, slots?: Slots): () => void
  dispose(): void
}
export interface MachineRuntimes {
  opened: Map<string, MachineRuntime>
  sidebarScrollTop: number
  sidebarFilter: SidebarFilterState
  hiddenWorkspaces: HiddenWorkspaces
  sidebarFolders?: SidebarFolders
  workspaceAgentSummary?: WorkspaceAgentSummaryStore
  sidebarPanel: SidebarPanelState
  open(machine: Machine): MachineRuntime
}

export const machineRuntimesKey: InjectionKey<MachineRuntimes> = Symbol("deskfleet machine runtimes")
export const useMachineRuntimes = () => inject(machineRuntimesKey, undefined)

/** Opened machines own their stores and peers until they leave the account's Team. */
export function createMachineRuntimes(
  host: HostApi,
  session: AccountSession,
  appearance: ReturnType<typeof useAppearanceStore>,
  outlineAudio: ReturnType<typeof useOutlineAudioStore>,
  batteries: MachineBatteriesStore,
  promptSnippets?: PromptSnippetsStore,
): MachineRuntimes {
  const uiShell = getActiveUiShell()
  const canUseWorkspaceAgent = host.platform !== "web" || host.remoteWorkspaceAgent === true
  const opened = shallowReactive(new Map<string, MachineRuntime>())
  const sidebarFilter = createSidebarFilter()
  const sidebarPanel = createSidebarPanel(panelForRouteName(router.currentRoute.value.name) ?? "conversations")
  function release(id: string): void {
    const runtime = opened.get(id)
    opened.delete(id)
    sidebarFilter.counts.delete(id)
    runtime?.dispose()
  }
  const identity = computed(() => JSON.stringify([session.account.value.serverUrl, session.account.value.user?.id, session.teamId.value]))
  const hiddenWorkspaces = createHiddenWorkspaces(identity)
  const sidebarFolders = createSidebarFolders(identity)
  const workspaceAgentSummary = createWorkspaceAgentSummary({ host, session, opened })
  const owner = computed(() => JSON.stringify([session.account.value.serverUrl, session.account.value.user?.id]))
  watch(owner, (_, previous) => { void clearConversationOwner(previous); void clearMachinePreviews(previous) })
  watch(identity, () => {
    for (const id of opened.keys()) release(id)
    runtimes.sidebarScrollTop = 0
    sidebarFilter.filter.value = "all"
    sidebarFilter.counts.clear()
    workspaceAgentSummary.resetScope()
    sidebarPanel.reset()
  }, { flush: "sync" })
  watch(() => [session.machines.value.map(machine => ({ ...machine })), session.machineRosterVersion.value, owner.value] as const, ([machines, version], [previous, previousVersion, previousOwner]) => {
    for (const [id, runtime] of opened) {
      const machine = machines.find(value => value.id === id)
      if (machine) runtime.updateMachine(machine, version !== undefined && version !== previousVersion)
      else release(id)
    }
    if (version !== undefined && previousOwner === owner.value) {
      const current = new Set(machines.map(machine => machine.id))
      for (const old of previous) {
        if (old.teamId !== session.teamId.value || current.has(old.id)) continue
        void createMachinePreview(owner.value, old.teamId, old.id).clear()
        void createConversationCache(owner.value, JSON.stringify([old.teamId, old.id])).retain([])
      }
    }
  })
  onScopeDispose(() => {
    workspaceAgentSummary.dispose()
    for (const id of opened.keys()) release(id)
  })

  const runtimes: MachineRuntimes = {
    opened,
    sidebarScrollTop: 0,
    sidebarFilter,
    hiddenWorkspaces,
    sidebarFolders,
    workspaceAgentSummary,
    sidebarPanel,
    open(machine) {
      if (session.teamId.value !== machine.teamId) throw new Error("Machine is outside the selected team")
      const existing = opened.get(machine.id)
      if (existing) return existing
      function isLocal(previous: boolean): boolean {
        if (host.platform === "web") return false
        const enrollment = session.enrollment.value
        // Discovery can be temporarily unavailable after a known local registration.
        if (!enrollment) return previous
        return session.localMachineId.value === machine.id && enrollment.teamId === machine.teamId
      }
      const remote = remoteMachineClient(host, session.central, machine, {
        managedSync: !!session.sync,
        local: isLocal(false), rosterReady: session.machineRosterVersion.value !== undefined, readSidebarSession: session.readSidebarSession,
      })
      const background = withCentralRequestTrigger(session.central, "background")
      const supportsRemoteFrontDesk = ref(machine.capabilities?.superAgent === true)
      const hasFrontDesk = () => !disposed && canUseWorkspaceAgent && (remote.api.target?.local
        ? !!host.localChannels && isLocal(true)
        : supportsRemoteFrontDesk.value && !isLocal(false))
      const frontDesk = createWorkspaceAgentClient(
        remote.api.agent,
        hasFrontDesk,
        () => remote.api.target?.local
          ? undefined
          : () => background.rpc(machine.teamId, machine.id, "_deskfleet/super-agent/summary", {}),
      )
      Object.defineProperty(remote.api, "superAgent", { get: () => hasFrontDesk() ? frontDesk.api : undefined })
      const cache = createConversationCache(owner.value, JSON.stringify([machine.teamId, machine.id]))
      const preview = createMachinePreview(owner.value, machine.teamId, machine.id)
      let stopSync: (() => void) | undefined
      const state = createPinia()
      function provideMachineContext(app: ReturnType<typeof createApp>) {
        app
          .provide(conversationCacheKey, cache)
          .provide(machinePreviewKey, preview)
          .provide(accountSessionKey, session)
          .provide(appearanceStoreKey, appearance)
          .provide(outlineAudioStoreKey, outlineAudio)
          .provide(platformClientKey, remote.api)
          .provide(machineRuntimesKey, runtimes)
          .provide(workspaceAgentSummaryKey, workspaceAgentSummary)
          .provide(machineBatteriesKey, batteries)
        if (promptSnippets) app.provide(promptSnippetsStoreKey, promptSnippets)
        if (uiShell) provideUiShell(app, uiShell)
        return app
      }
      // Bind Pinia to this machine's injection context before publishing the
      // runtime in `opened`, so cross-machine store reads cannot run against
      // the outer HostApi and poison the store before mount().
      const previousPinia = getActivePinia()
      provideMachineContext(createApp({ render: () => null })).use(state)
      setActivePinia(previousPinia)
      const views = new Set<() => void>()
      const renderViews = ref(true)
      let mounted = false
      let disposed = false
      let viewId = 0
      // A machine can join the roster before its first daemon capability report.
      // Check the first full catalog after connecting, including daemon upgrades.
      let awaitingCapabilityReport = !supportsRemoteFrontDesk.value
      let capabilityRequest = 0
      function refreshCapabilities() {
        const request = ++capabilityRequest
        const entry = session.machines.value.find(item => item.id === machine.id)
        void session.central.machines(machine.teamId).then(roster => {
          if (disposed || request !== capabilityRequest || !entry || !session.machines.value.includes(entry)) return
          const updated = roster.find(item => item.id === entry.id && item.teamId === entry.teamId)
          if (updated) entry.capabilities = updated.capabilities
        }).catch(() => { if (request === capabilityRequest) awaitingCapabilityReport = true })
      }
      if (canUseWorkspaceAgent && !remote.api.target?.local && machine.online && awaitingCapabilityReport) refreshCapabilities()
      const stopCapabilities = !canUseWorkspaceAgent ? undefined : session.central.onEvent(event => {
        if ((event.type !== "presence" && event.type !== "catalogChanged") ||
          event.teamId !== machine.teamId || event.machineId !== machine.id || remote.api.target?.local) return
        if (event.type === "presence") {
          if (event.online) awaitingCapabilityReport = true
        } else if (!event.sessionId && awaitingCapabilityReport) {
          awaitingCapabilityReport = false
          refreshCapabilities()
        }
      })
      // Reattach viewers when enrollment changes transport, including inactive machines.
      // Keep the adapter, stores, drafts, and current route throughout the transition.
      const stopLocal = watch(() => isLocal(remote.api.target?.local ?? false), async value => {
        frontDesk.close()
        if (!mounted) { remote.setLocal(value); return }
        renderViews.value = false
        await nextTick()
        if (disposed) return
        useAgentSessionsStore(state).closeTransport()
        useTerminalsStore(state).closeTransport()
        remote.setLocal(isLocal(remote.api.target?.local ?? false))
        renderViews.value = true
      })
      const runtime: MachineRuntime = {
        state,
        api: remote.api,
        refreshCatalog() {
          if (disposed) return
          remote.refreshCatalog()
          if (!mounted) return
          return useFleetStore(state).waitForCatalogRefresh()
        },
        updateMachine(value, rosterRefreshed) {
          remote.updateMachine(value, rosterRefreshed)
          supportsRemoteFrontDesk.value = value.capabilities?.superAgent === true
          if (!hasFrontDesk()) frontDesk.close()
        },
        mount(component, root, slots) {
          // VNode normalization annotates its slots object. The parent's Vue slots proxy is read-only.
          const app = provideMachineContext(createApp({
            render: () => renderViews.value ? h(component, null, slots && { ...slots }) : null,
          }))
            .use(state).use(router).use(i18n)
          app.config.idPrefix = `machine-${machine.id}-${++viewId}`
          installErrorReporting(app)
          if (vaporInteropPlugin) app.use(vaporInteropPlugin)
          const unmount = () => { if (views.delete(unmount)) app.unmount() }
          views.add(unmount)
          app.mount(root)
          if (!mounted && session.sync) {
            const fleet = app.runWithContext(() => useFleetStore(state))
            const agents = app.runWithContext(() => useAgentSessionsStore(state))
            const stateKey = (id: string) => agents.sessions[id] && `${agents.isWorking(id)}:${agents.sessions[id].lastCompletedSeq ?? ""}`
            stopSync = session.sync.watch(machine.teamId, machine.id, async batch => {
              if (disposed || !batch.valid()) return
              remote.invalidateCatalog()
              const prior = !batch.baseline && !batch.inventoryChanged && hasFrontDesk()
                ? new Map(batch.sessionIds.map(id => [id, stateKey(id)]))
                : undefined
              await fleet.syncRegistration(batch)
              const changed = prior?.size && batch.sessionIds.some(id => prior.get(id) !== stateKey(id))
              if (!disposed && batch.valid() && (batch.baseline || batch.inventoryChanged || changed) && hasFrontDesk()) {
                void workspaceAgentSummary.refreshMachine(machine.id, { online: !!fleet.localDesktopTarget.online, unopened: false, api: frontDesk.api })
              }
            })
          }
          mounted = true
          return unmount
        },
        dispose() {
          disposed = true
          stopSync?.()
          frontDesk.close()
          stopCapabilities?.()
          stopLocal()
          for (const unmount of views) unmount()
          disposePinia(state)
          remote.dispose()
        },
      }
      opened.set(machine.id, runtime)
      return runtime
    },
  }
  return runtimes
}
