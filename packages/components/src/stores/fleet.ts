import { useMachineClient } from "../composables/usePlatformClient.ts"
import { isPrivateAgentWorkspace, useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { defineStore } from "pinia"
import { useTimeoutFn } from "@vueuse/core"
import { computed, hasInjectionContext, onScopeDispose, ref, shallowRef, watch } from "vue"
import type { CatalogDirectory, CatalogSnapshot, CatalogWorktree, CatalogWorkspace } from "@deskfleet/client/catalog"
import type { LocalDesktopTarget } from "@deskfleet/client/desktop-media"
import { applySessionChanges, type SyncBatch } from "@deskfleet/client/registration-sync"
import { useMachinePreview, type SidebarSession } from "../services/machine-preview.ts"
import type { AgentSessionSummary, MachineSummary, TerminalSessionSummary, WorkspaceSummary, WorktreeSummary } from "./fleet-types.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { captureAnalyticsContext } from "../services/analytics.ts"
import { useTerminalsStore } from "./terminals.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { usePinnedSessionsStore } from "./pinned-sessions.ts"
import { useProvidersStore } from "./providers.ts"
import { pathKey } from "../services/workspace-path.ts"

export interface WorkspaceLocation {
  machine: MachineSummary
  workspace: WorkspaceSummary
}
/** A new or existing Session target; workspace is absent for machine-scoped chat. */
export interface SessionTarget {
  machine: MachineSummary
  workspace?: WorkspaceSummary
  session?: AgentSessionSummary
  worktree?: WorktreeSummary
}
export interface SessionLocation extends SessionTarget {
  session: AgentSessionSummary
}
/** Every worktree exposed by the client belongs to a Session. */
export interface WorktreeLocation extends SessionLocation {
  worktree: WorktreeSummary
}
/** Ownership is explicit; a terminal's working directory never determines its scope. */
export interface TerminalLocation {
  machine: MachineSummary
  workspace?: WorkspaceSummary
  session?: AgentSessionSummary
  worktree?: WorktreeSummary
  terminal: TerminalSessionSummary
}

function* worktreeLocations(machines: MachineSummary[]): Generator<WorktreeLocation> {
  for (const machine of machines) {
    for (const session of machine.sessions) if (session.worktree) yield { machine, session, worktree: session.worktree }
    for (const workspace of machine.workspaces) {
      for (const session of workspace.sessions) if (session.worktree) yield { machine, workspace, session, worktree: session.worktree }
    }
  }
}
function* terminalLocations(machines: MachineSummary[]): Generator<TerminalLocation> {
  for (const machine of machines) {
    for (const terminal of machine.terminals) yield { machine, terminal }
    for (const session of machine.sessions) {
      for (const terminal of session.worktree?.terminals ?? []) yield { machine, session, worktree: session.worktree, terminal }
    }
    for (const workspace of machine.workspaces) {
      for (const terminal of workspace.terminals) yield { machine, workspace, terminal }
      for (const session of workspace.sessions) {
        for (const terminal of session.worktree?.terminals ?? []) yield { machine, workspace, session, worktree: session.worktree, terminal }
      }
    }
  }
}
function worktreeSummary(value: CatalogWorktree): WorktreeSummary {
  return { id: value.id, directories: value.directories.map(directory => ({ ...directory, git: undefined })), terminals: [] }
}
function workspaceSummary(value: CatalogWorkspace): WorkspaceSummary {
  const main = value.worktrees.find(worktree => worktree.sessionId === undefined)
  return {
    id: value.id,
    name: value.name,
    trusted: Boolean(value.trusted),
    directories: main?.directories.map(directory => ({ ...directory, git: undefined })) ?? [],
    sessions: value.worktrees.flatMap(worktree => worktree.sessionId === undefined ? [] : [{ id: worktree.sessionId, worktree: worktreeSummary(worktree) }]),
    terminals: [],
  }
}

/** Selected machine resources; database IDs and connection targets have separate identities. */
export const useFleetStore = defineStore("fleet", () => {
  const platformClient = useMachineClient()
  const account = hasInjectionContext() ? useAccountSession() : undefined
  const workspaceMode = useWorkspaceAgentMode()
  const historyLinks = ref<Record<string, string>>({})
  let historyRevision = 0
  function setHistoryLinks(links: Record<string, string>) {
    ++historyRevision
    historyLinks.value = links
  }
  async function refreshHistoryLinks() {
    const revision = ++historyRevision
    if (!workspaceMode.value || !platformClient.superAgent) return
    try {
      const { links } = await platformClient.superAgent.history({ view: "links" })
      if (revision === historyRevision && workspaceMode.value) historyLinks.value = links
    } catch { /* Offline and older hosts keep the original session list. */ }
  }
  watch(workspaceMode, enabled => {
    if (enabled && catalogReady.value) void refreshHistoryLinks()
    if (!enabled) setHistoryLinks({})
  })
  const target = platformClient.target
  const targetId = target?.id ?? "local-daemon"
  const localDesktopTarget = ref<LocalDesktopTarget>({ id: targetId, name: "localhost", online: false, desktop: false })
  const catalog = ref<CatalogSnapshot | null>(null)
  const preview = useMachinePreview()
  const workspacePreview = shallowRef<CatalogWorkspace[]>([])
  let replicaGeneration = 0
  let awaitingBaseline = !!account?.sync && !!preview
  void preview?.read().then(row => {
    if (!disposed && !catalog.value && !replicaGeneration && row?.workspaces) workspacePreview.value = row.workspaces
  })
  const catalogIdentity = computed(() => catalog.value && { teamId: catalog.value.teamId, machineId: catalog.value.machineId })
  const catalogError = ref<string | null>(null)
  const catalogLoading = ref(false)
  const catalogReady = ref(false)
  const targetWorkspaceId = ref<string | null>(null)
  let noWorkspaceSelected = false
  let targetGeneration = 0
  const collapsedMachineIds = ref(new Set<string>())
  const expandedHiddenFolders = ref(new Set<string>())
  const expandedGroups = ref(new Set<string>())
  const terminals = useTerminalsStore()
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  watch(() => catalog.value?.sessionArchiveStates, states => {
    if (states) agents.reconcileArchiveStates(states)
  }, { immediate: true })
  // Ownership changes rebuild these indexes; streaming metadata does not rescan terminals.
  const terminalsByWorktree = computed(() => {
    const groups = new Map<string | undefined, TerminalSessionSummary[]>()
    for (const terminal of terminals.sessions) {
      const id = terminal.worktreeId
      const group = groups.get(id)
      if (group) group.push(terminal)
      else groups.set(id, [terminal])
    }
    return groups
  })
  const importedWorktrees = computed(() => {
    const trees = new Map<string, CatalogWorktree>()
    if (!workspaceMode.value) return trees
    const projects = new Set(catalog.value?.workspaces.map(project => project.id))
    for (const tree of catalog.value?.sessions ?? []) {
      if (tree.sessionId && projects.has(historyLinks.value[tree.sessionId]!)) trees.set(tree.sessionId, tree)
    }
    return trees
  })
  const sessionsByWorkspace = computed(() => {
    const groups = new Map<string | undefined, SidebarSession[]>()
    function add(session: SidebarSession) {
      const id = session.workspaceId || (importedWorktrees.value.has(session.id) ? historyLinks.value[session.id] : undefined)
      const group = groups.get(id)
      if (group) group.push(session)
      else groups.set(id, [session])
    }
    for (const session of Object.values(agents.sessions)) add(session)
    for (const session of agents.sidebarPreview) if (!agents.sessions[session.id]) add(session)
    return groups
  })
  const providersById = computed(() => new Map(providers.providers.map(provider => [provider.id, provider])))
  const githubRepositories = computed(() => new Map(catalog.value?.workspaceGithubRepositories?.map(entry => [entry.workspaceId, entry.repositories])))
  // Build the resource tree from its owning stores instead of synchronizing copies.
  const workspaces = computed(() => (catalog.value?.workspaces ?? workspacePreview.value).map(value => {
    const workspace = workspaceSummary(value)
    workspace.githubRepositories = githubRepositories.value.get(value.id)
    const summaries = new Map(workspace.sessions.filter(session => {
      const owner = agents.sessions[session.id]?.workspaceId
      return !owner || owner === workspace.id
    }).map(session => [session.id, session]))
    for (const metadata of sessionsByWorkspace.value.get(workspace.id) ?? []) {
      const provider = providersById.value.get(metadata.provider)
      const imported = importedWorktrees.value.get(metadata.id)
      summaries.set(metadata.id, {
        ...summaries.get(metadata.id), ...(imported && { worktree: worktreeSummary(imported) }), id: metadata.id,
        title: metadata.title, provider: provider?.name, providerIcon: provider?.icon,
        providerTemplate: provider?.template, providerUnavailable: providers.loaded && !provider,
        context: metadata.context, archiveState: metadata.archiveState,
        lastMessageAt: metadata.lastMessageAt, createdAt: metadata.createdAt,
        lastCompletedSeq: metadata.lastCompletedSeq, lastReadSeq: metadata.lastReadSeq, markedUnreadSeq: metadata.markedUnreadSeq,
      })
    }
    workspace.sessions = [...summaries.values()]
    for (const session of workspace.sessions) {
      if (session.worktree) session.worktree.terminals = terminalsByWorktree.value.get(session.worktree.id) ?? []
    }
    return workspace
  }))
  const machineSessions = computed(() => {
    const summaries = new Map<string, AgentSessionSummary>()
    for (const worktree of catalog.value?.sessions ?? []) {
      if (!worktree.sessionId || importedWorktrees.value.has(worktree.sessionId) || agents.sessions[worktree.sessionId]?.workspaceId) continue
      summaries.set(worktree.sessionId, { id: worktree.sessionId, worktree: worktreeSummary(worktree) })
    }
    for (const metadata of sessionsByWorkspace.value.get(undefined) ?? []) {
      const provider = providersById.value.get(metadata.provider)
      summaries.set(metadata.id, {
        ...summaries.get(metadata.id), id: metadata.id,
        title: metadata.title, provider: provider?.name, providerIcon: provider?.icon,
        providerTemplate: provider?.template, providerUnavailable: providers.loaded && !provider,
        context: metadata.context, archiveState: metadata.archiveState,
        lastMessageAt: metadata.lastMessageAt, createdAt: metadata.createdAt,
        lastCompletedSeq: metadata.lastCompletedSeq, lastReadSeq: metadata.lastReadSeq, markedUnreadSeq: metadata.markedUnreadSeq,
      })
    }
    const values = [...summaries.values()]
    for (const session of values) {
      if (session.worktree) session.worktree.terminals = terminalsByWorktree.value.get(session.worktree.id) ?? []
    }
    return values
  })
  const machines = computed<MachineSummary[]>(() => [{
    id: targetId, name: localDesktopTarget.value.name, online: localDesktopTarget.value.online,
    desktop: localDesktopTarget.value.desktop,
    // The server transport also connects this client's own daemon.
    local: account ? account.localMachineId.value === targetId : target?.local ?? true,
    lastSeen: target?.lastSeen,
    terminals: terminalsByWorktree.value.get(undefined) ?? [],
    sessions: machineSessions.value,
    workspaces: workspaces.value,
  }])
  let refreshingTarget: Promise<LocalDesktopTarget> | null = null
  let refreshingCatalog: Promise<void> | null = null
  let refreshRequested = false
  let refreshBackground = true
  let disposed = false
  let writeGeneration = 0
  let lastDirectWrite = 0
  const pendingWrites = new Map<string, bigint>()
  let retries = 0
  const retry = useTimeoutFn(() => {
    if (disposed) return
    if (target && localDesktopTarget.value.error) void refreshLocal({ background: true })
    else void refreshLocalCatalog({ background: true })
  }, () => 500 * 2 ** (retries - 1), { immediate: false })
  function retryCatalog() {
    if (disposed || retries >= 4 || retry.isPending.value) return
    retries++
    retry.start()
  }
  onScopeDispose(() => { disposed = true; retry.stop() })

  function findWorkspace(workspaceId: string): WorkspaceLocation | null {
    for (const machine of machines.value) {
      const workspace = machine.workspaces.find(({ id }) => id === workspaceId)
      if (workspace) return { machine, workspace }
    }
    return null
  }
  function findWorktree(worktreeId: string | null): WorktreeLocation | null {
    for (const location of worktreeLocations(machines.value)) {
      if (location.worktree.id === worktreeId) return location
    }
    return null
  }
  function reconcileTarget(): void {
    const values = workspaces.value.filter(workspace => !workspaceMode.value || !isPrivateAgentWorkspace(workspace))
    if (!values.length) {
      noWorkspaceSelected = false
      targetWorkspaceId.value = null
    } else if (noWorkspaceSelected) {
      targetWorkspaceId.value = null
    } else if (!values.some(workspace => workspace.id === targetWorkspaceId.value)) {
      targetWorkspaceId.value = values[0]?.id ?? null
    }
  }
  function acceptWorkspaceWrite(id: string, revision?: string) {
    if (revision) {
      const version = BigInt(revision)
      if (version <= BigInt(catalog.value?.inventoryRevision ?? "0") || version <= (pendingWrites.get(id) ?? 0n)) return false
      pendingWrites.set(id, version)
      retryCatalog()
    }
    writeGeneration++
    if (!revision) lastDirectWrite = writeGeneration
    return true
  }
  function applySnapshot(snapshot: CatalogSnapshot, generation: number): void {
    const revision = BigInt(snapshot.inventoryRevision ?? "0")
    const previous = catalog.value?.inventoryRevision
    if (previous !== undefined && revision < BigInt(previous)) {
      if (!catalogReady.value || pendingWrites.size) retryCatalog()
      return
    }
    // Direct reads have no durable revision. Discard only those that
    // crossed a successful write, never a read invalidated by a hint alone.
    if (generation < lastDirectWrite) {
      refreshRequested = true
      return
    }
    if (pendingWrites.size) {
      const workspaces = new Map(snapshot.workspaces.map(value => [value.id, value]))
      for (const [id, committed] of pendingWrites) {
        if (revision >= committed) { pendingWrites.delete(id); continue }
        const local = catalog.value?.workspaces.find(value => value.id === id)
        if (local) workspaces.set(id, local)
        else workspaces.delete(id)
      }
      snapshot = { ...snapshot, workspaces: [...workspaces.values()] }
    }
    catalog.value = snapshot
    if (workspacePreview.value.length) workspacePreview.value = []
    void preview?.catalog(snapshot)
    localDesktopTarget.value = { ...localDesktopTarget.value, name: snapshot.machineName, online: target ? localDesktopTarget.value.online : true, error: target ? localDesktopTarget.value.error : undefined }
    catalogReady.value = true
    catalogError.value = null
    reconcileTarget()
    if (localDesktopTarget.value.error || pendingWrites.size) retryCatalog()
    else { retries = 0; retry.stop() }
    if (workspaceMode.value) void refreshHistoryLinks()
  }
  function refreshLocalDesktop(options?: { background?: boolean }): Promise<LocalDesktopTarget> {
    refreshingTarget ??= platformClient.desktop.target(options?.background ? { background: true } : undefined).catch((error: unknown) => ({
      ...localDesktopTarget.value, error: error instanceof Error ? error.message : String(error),
    })).then(target => {
      localDesktopTarget.value = target
      if (!target.online) catalogReady.value = false
      return target
    }).finally(() => { refreshingTarget = null })
    return refreshingTarget
  }
  function refreshLocalCatalog(options?: { background?: boolean }): Promise<void> {
    if (disposed) return Promise.resolve()
    refreshRequested = true
    refreshBackground = refreshBackground && options?.background === true
    refreshingCatalog ??= (async () => {
      // Background catalog/presence updates keep the current workspace visible.
      catalogLoading.value = catalogIdentity.value === null
      try {
        do {
          const background = refreshBackground
          const generation = writeGeneration
          const replica = replicaGeneration
          refreshRequested = false
          refreshBackground = true
          try {
            const snapshot = await platformClient.catalog.list(background ? { background: true } : undefined)
            if (!disposed && replica === replicaGeneration) applySnapshot(snapshot, generation)
          } catch (error) {
            // A failure has no revision. Recheck a read overtaken by a
            // confirmed write before marking the entire catalog read-only.
            if (generation !== writeGeneration) refreshRequested = true
            if (!disposed && !refreshRequested) {
              catalogError.value = error instanceof Error ? error.message : String(error)
              catalogReady.value = false
              retryCatalog()
            }
          }
        } while (refreshRequested && !disposed)
      } finally {
        catalogLoading.value = false
        refreshingCatalog = null
      }
    })()
    return refreshingCatalog
  }
  async function refreshLocal(options?: { background?: boolean }): Promise<void> {
    await refreshLocalDesktop(options)
    await refreshLocalCatalog(options)
  }
  // Focus and sidebar mount can happen in the same tick. A registration's
  // Central reads have a fixed identity and do not depend on the roster RPC.
  let starting = false
  function refreshViews(): void {
    if (disposed || starting) return
    starting = true
    queueMicrotask(() => { starting = false })
    const options = { background: true }
    const presence = refreshLocalDesktop(options)
    if (awaitingBaseline) return
    const history = platformClient.agent.history
    const display = platformClient.providers.display
    const inventory = history || display ? refreshLocalCatalog(options) : undefined
    if (history) {
      void agents.refresh(undefined, {
        background: true,
        inventory: inventory!.then(() => !disposed && !catalogError.value ? catalog.value : null),
      })
    }
    if (display) void providers.refresh(options)
    void presence.then(current => {
      if (disposed) return
      if (!inventory) void refreshLocalCatalog(options)
      if (!current.online) return
      if (!history) void agents.refresh(undefined, options)
      if (!display) void providers.refresh(options)
    })
  }
  async function waitForCatalogRefresh(): Promise<void> {
    // A roster refresh starts its inventory read only after resolving the target.
    if (refreshingTarget) await refreshingTarget
    if (refreshingCatalog) await refreshingCatalog
  }
  async function syncRegistration(batch: SyncBatch): Promise<void> {
    const valid = () => !disposed && batch.valid()
    if (!valid()) return
    void preview?.begin(batch.epoch)
    if (batch.epochChanged) {
      replicaGeneration++
      catalog.value = null
      catalogReady.value = false
      workspacePreview.value = []
      pendingWrites.clear()
      agents.resetReplica()
    }
    const readInventory = async () => {
      const generation = writeGeneration
      const snapshot = await platformClient.catalog.list({ background: true })
      if (!valid()) return null
      applySnapshot(snapshot, generation)
      return catalog.value
    }
    if (batch.baseline || batch.inventoryChanged) {
      const inventory = readInventory()
      // The provider projection shares the catalog request. A peer RPC or
      // terminal failure must not hold the Central metadata cursor.
      void providers.refresh({ background: true })
      void terminals.refresh()
      const results = await Promise.allSettled([inventory, agents.syncMetadata(undefined, valid, inventory)])
      if (!valid()) return
      for (const result of results) if (result.status === "rejected") throw result.reason
      awaitingBaseline = false
      return
    }
    const missing = new Map<string, string | undefined>()
    await applySessionChanges(batch.sessionIds, async id => {
      if (!valid()) return
      const before = agents.sessions[id]?.lastEventSeq
      if (!await agents.syncMetadata(id, valid)) missing.set(id, before)
    })
    if (!missing.size || !valid()) return
    const inventory = await readInventory()
    if (valid() && inventory) agents.confirmAbsences(missing, inventory)
  }
  const unsubscribe = platformClient.catalog.onChanged((sessionId, source) => {
    if (sessionId) {
      void agents.refresh(sessionId, { background: true })
      return
    }
    // Only presence, roster recovery and explicit reconciliation need the
    // target as well. Read the inventory alongside its provider projection.
    const needTarget = target && (source !== "inventory" || !catalog.value || localDesktopTarget.value.error)
    const loading = needTarget ? refreshLocal({ background: true }) : refreshLocalCatalog({ background: true })
    void terminals.refresh()
    void agents.refresh(undefined, {
      background: true,
      ...(platformClient.agent.history && { inventory: loading.then(() => catalogError.value === null ? catalog.value : null) }),
    })
  })
  onScopeDispose(unsubscribe)
  const writeAvailable = ref(true)
  const stopAvailability = platformClient.catalog.onWriteAvailability?.(available => {
    if (writeAvailable.value !== available) catalogReady.value = false
    writeAvailable.value = available
  })
  onScopeDispose(() => { writeAvailable.value = false; stopAvailability?.() })
  const canManageCatalog = computed(() => writeAvailable.value && localDesktopTarget.value.online && !localDesktopTarget.value.error && catalogReady.value)
  function requireLocalCatalog(): void {
    if (!canManageCatalog.value) throw new Error(catalogError.value ?? "The local daemon is unavailable")
  }
  function requireWorkspace(id: string): WorkspaceLocation {
    requireLocalCatalog()
    const location = findWorkspace(id)
    if (!location || location.machine.id !== targetId) throw new Error("Workspace is not on the local daemon")
    return location
  }
  function dismissWorkspaceCreation(): void { targetGeneration++ }
  const uncertainCreates = new Map<string, Set<string>>()
  const creating = new Map<string, { name: string; trusted: boolean; request: Promise<CatalogWorkspace> }>()
  const directoryKey = (directories: CatalogDirectory[]) => JSON.stringify(directories.map(directory => pathKey(directory.path)))
  const hasPaths = (workspace: CatalogWorkspace, key: string) => workspace.worktrees.some(tree => !tree.sessionId && directoryKey(tree.directories) === key)
  async function createWorkspace(name: string, directories: CatalogDirectory[], trusted?: boolean): Promise<CatalogWorkspace> {
    const key = directoryKey(directories)
    const active = creating.get(key)
    if (active) {
      if (active.name !== name || active.trusted !== !!trusted) throw new Error("A workspace for these directories is being created")
      return active.request
    }
    const request = create(key, name, directories, trusted).finally(() => creating.delete(key))
    creating.set(key, { name, trusted: !!trusted, request })
    return request
  }
  async function create(key: string, name: string, directories: CatalogDirectory[], trusted?: boolean): Promise<CatalogWorkspace> {
    requireLocalCatalog()
    const selection = ++targetGeneration
    const track = captureAnalyticsContext()
    // A timeout can mean a committed write. Only an explicit retry performs
    // this live lookup. Never treat a pre-existing or mismatched row as ours.
    const before = uncertainCreates.get(key)
    let value: Awaited<ReturnType<typeof platformClient.catalog.createWorkspace>> | undefined
    if (before) {
      const generation = writeGeneration
      const current = await platformClient.catalog.list({ live: true })
      requireLocalCatalog()
      const matches = current.workspaces.filter(workspace => !before.has(workspace.id) && hasPaths(workspace, key))
      if (matches.length) {
        const match = matches[0]!
        if (matches.length !== 1 || match.name !== name || Boolean(match.trusted) !== Boolean(trusted) || generation !== writeGeneration) {
          void refreshLocalCatalog({ background: true })
          throw new Error("Workspace changed. Review its name and directories before retrying.")
        }
        value = { ...match, inventoryRevision: current.inventoryRevision }
      }
    }
    if (!value) {
      const ids = new Set(catalog.value!.workspaces.filter(workspace => hasPaths(workspace, key)).map(workspace => workspace.id))
      try {
        value = trusted === undefined
          ? await platformClient.catalog.createWorkspace(name, directories)
          : await platformClient.catalog.createWorkspace(name, directories, trusted)
      } catch (error) {
        uncertainCreates.set(key, ids)
        throw error
      }
    }
    uncertainCreates.delete(key)
    if (disposed) return value
    if (acceptWorkspaceWrite(value.id, value.inventoryRevision)) {
      const workspaces = catalog.value!.workspaces
      const index = workspaces.findIndex(workspace => workspace.id === value.id)
      if (index === -1) workspaces.push(value)
      else workspaces[index] = value
    }
    if (selection === targetGeneration && findWorkspace(value.id)) {
      noWorkspaceSelected = false
      targetWorkspaceId.value = value.id
    }
    track("workspace_created", { directory_count: directories.length })
    return value
  }
  async function updateWorkspace(id: string, name: string, directories: CatalogDirectory[], trusted?: boolean): Promise<void> {
    requireWorkspace(id)
    const value = trusted === undefined
      ? await platformClient.catalog.updateWorkspace(id, name, directories)
      : await platformClient.catalog.updateWorkspace(id, name, directories, trusted)
    if (!acceptWorkspaceWrite(id, value.inventoryRevision)) return
    const index = catalog.value!.workspaces.findIndex(workspace => workspace.id === id)
    if (index !== -1) catalog.value!.workspaces[index] = value
    else catalog.value!.workspaces.push(value)
    reconcileTarget()
  }
  async function deleteWorkspace(id: string, options?: { deleteSessions?: boolean }): Promise<void> {
    requireWorkspace(id)
    // Other rejection reasons, such as scheduled tasks, must leave Sessions in place.
    const sessionIds = options?.deleteSessions ? findWorkspace(id)?.workspace.sessions.filter(session => !importedWorktrees.value.has(session.id)).map(session => session.id) ?? [] : []
    let result
    try {
      result = await platformClient.catalog.deleteWorkspace(id)
    } catch (error) {
      if (!sessionIds.length || !(error instanceof Error) || !error.message.includes("still has active sessions")) throw error
      // Deletion skips archive, so pins would otherwise keep navigating to removed Sessions.
      const pins = usePinnedSessionsStore()
      for (const sessionId of sessionIds) {
        await agents.remove(sessionId)
        pins.unpin(targetId, sessionId)
      }
      result = await platformClient.catalog.deleteWorkspace(id)
    }
    if (!acceptWorkspaceWrite(id, result?.inventoryRevision)) return
    catalog.value!.workspaces = catalog.value!.workspaces.filter(workspace => workspace.id !== id)
    reconcileTarget()
  }
  const sessionLocations = computed(() => {
    const locations = new Map<string, SessionLocation>()
    for (const machine of machines.value) {
      for (const session of machine.sessions) locations.set(session.id, { machine, session, worktree: session.worktree })
      for (const workspace of machine.workspaces) {
        for (const session of workspace.sessions) {
          if (!locations.has(session.id)) locations.set(session.id, { machine, workspace, session, worktree: session.worktree })
        }
      }
    }
    return locations
  })
  function findSession(sessionId: string): SessionLocation | null {
    return sessionLocations.value.get(sessionId) ?? null
  }
  function findTerminal(id: string): TerminalLocation | null {
    for (const location of terminalLocations(machines.value)) {
      if (location.terminal.id === id) return location
    }
    return null
  }
  function findMachine(id: string): MachineSummary | null { return machines.value.find(machine => machine.id === id) ?? null }
  function isCollapsed(id: string): boolean { return collapsedMachineIds.value.has(id) }
  function toggleMachine(id: string): void { if (!collapsedMachineIds.value.delete(id)) collapsedMachineIds.value.add(id) }
  function targetWorkspace(id: string | null): void {
    targetGeneration++
    noWorkspaceSelected = id === null
    targetWorkspaceId.value = id
  }
  const newSessionTarget = computed<SessionTarget | null>(() => {
    if (targetWorkspaceId.value) return findWorkspace(targetWorkspaceId.value)
    const machine = findMachine(targetId)
    return machine ? { machine } : null
  })

  return {
    targetId, machines, catalog, catalogIdentity, catalogError, catalogLoading, catalogReady, canManageCatalog,
    localDesktopTarget, refreshLocalDesktop, refreshLocalCatalog, refreshLocal, refreshViews, waitForCatalogRefresh, syncRegistration,
    createWorkspace, dismissWorkspaceCreation, updateWorkspace, deleteWorkspace, setHistoryLinks,
    newSessionTarget, findMachine, findWorkspace, findWorktree, findSession, findTerminal,
    collapsedMachineIds, expandedHiddenFolders, expandedGroups,
    isCollapsed, toggleMachine, targetWorkspaceId, targetWorkspace,
  }
})
