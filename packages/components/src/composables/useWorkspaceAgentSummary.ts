import { useDocumentVisibility, useTimeoutFn } from "@vueuse/core"
import { defineStore } from "pinia"
import { inject, markRaw, onScopeDispose, shallowReactive, watch, type ComputedRef, type InjectionKey } from "vue"
import type { Machine } from "@deskfleet/client/central"
import type { HostApi, SuperAgentApi } from "@deskfleet/client/desktop-api"
import { remoteMachineClient } from "@deskfleet/client/remote"
import { applySessionChanges } from "@deskfleet/client/registration-sync"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import { createMachinePreview, previewSessionLimit, type MachinePreview } from "../services/machine-preview.ts"
import {
  computeSaSummaryFromSnapshot,
  isSaSummaryUnread,
  mergeSaMarkerRef,
  type SaVisibleMarkerRef,
  type SuperMachineSummary,
  type SuperSessionArchiveState,
  type SuperSnapshot,
  type SuperWorkspaceId,
  type SuperWorkspaceSummary,
} from "@deskfleet/protocol/super-agent"
import { createWorkspaceAgentClient } from "../services/workspace-agent-client.ts"
import { useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { createRefreshQueue } from "../stores/refresh-queue.ts"
import {
  isDelegatedWorkerResultRepresented,
  summarizeUnopenedCentralSession,
  workspaceSummaryKey,
  type MachineSaSummaryRecord,
  type UnopenedSessionSummary,
  type WorkspaceSaViewState,
} from "../services/workspace-agent-sidebar.ts"
import type { AccountSession } from "./useAccountSession.ts"
import { useConnectionResume } from "./useConnectionResume.ts"
import {
  machineArchiveStorageKey, mergeDelegatedSeqs, mergeErrorKeys, mergePersistedArchiveStates,
  useWorkspacePersistence, workspaceUnreadStorageKey, type PersistedWorkspaceUnread, type UnreadScopeIdentity,
} from "./workspaceAgentPersistence.ts"

export { workspaceUnreadStorageKey }

function toViewState(
  ws: SuperWorkspaceSummary,
  persisted: PersistedWorkspaceUnread | undefined,
): { view: WorkspaceSaViewState; nextPersisted: PersistedWorkspaceUnread } {
  const latestVisible = ws.latestVisible
  const lastRead = mergeSaMarkerRef(persisted?.lastRead, ws.lastRead)
  const readErrorKeys = mergeErrorKeys(persisted?.readErrorKeys, ws.readErrorKeys)
  const delegatedCompletedSeqs = mergeDelegatedSeqs(persisted?.delegatedCompletedSeqs, ws.delegatedCompletedSeqs)
  const unread = isSaSummaryUnread(latestVisible, lastRead)
  return {
    view: {
      workspaceId: ws.workspaceId,
      ...(latestVisible ? { latestVisible } : {}),
      ...(lastRead ? { lastRead } : {}),
      unread,
      working: ws.working,
      saActive: ws.saActive,
      activeDelegatedSessionIds: [...ws.activeDelegatedSessionIds],
      delegatedCompletedSeqs,
      ...(ws.workerSessionIds?.length ? { workerSessionIds: [...ws.workerSessionIds] } : {}),
    },
    nextPersisted: {
      ...(latestVisible ? { latestVisible } : {}),
      ...(lastRead ? { lastRead } : {}),
      ...(ws.activeErrorKeys?.length ? { activeErrorKeys: [...ws.activeErrorKeys] } : {}),
      ...(readErrorKeys?.length ? { readErrorKeys } : {}),
      ...(Object.keys(delegatedCompletedSeqs).length ? { delegatedCompletedSeqs } : {}),
    },
  }
}

export interface ObserveMachineOptions {
  online: boolean
  unopened: boolean
  api?: SuperAgentApi
  machine?: Machine
  catalogOnChanged?: (listener: (sessionId?: string) => void) => () => void
}

export interface WorkspaceAgentSummaryStore {
  machineState(machineId: string): MachineSaSummaryRecord | undefined
  isDelegatedWorkerSuperseded(machineId: string, sessionId: string, lastCompletedSeq?: string): boolean
  isWorkerSession(machineId: string, sessionId: string): boolean
  observeSnapshot(machineId: string, snapshot: SuperSnapshot): void
  markVisibleSeen(
    machineId: string,
    workspaceId: SuperWorkspaceId,
    marker: SaVisibleMarkerRef,
    errorKeys?: readonly string[],
    api?: SuperAgentApi,
  ): Promise<void>
  refreshMachine(machineId: string, opts: ObserveMachineOptions): Promise<void>
  observeMachine(machineId: () => string, getOpts: () => ObserveMachineOptions): () => void
  resetScope(): void
  dispose(): void
}

export const workspaceAgentSummaryKey: InjectionKey<WorkspaceAgentSummaryStore> = Symbol("deskfleet workspace agent summary")

export function createWorkspaceAgentSummary(options: {
  host?: HostApi
  session?: AccountSession
  opened?: ReadonlyMap<string, unknown>
  identity?: ComputedRef<UnreadScopeIdentity>
} = {}): WorkspaceAgentSummaryStore {
  const workspaceMode = useWorkspaceAgentMode()
  const { unread, archives } = useWorkspacePersistence()
  const background = options.session ? withCentralRequestTrigger(options.session.central, "background") : undefined
  const machines = shallowReactive(new Map<string, MachineSaSummaryRecord>())
  const refreshes = createRefreshQueue()
  const inventories = createRefreshQueue()
  let readOrder = 0
  const lastInventory = new Map<string, number>()
  const scopedReads = new WeakMap<UnopenedSessionSummary, number>()
  const observerCleanups = new Set<() => void>()
  const resumeListeners = new Set<() => void>()
  useConnectionResume(() => { for (const refresh of resumeListeners) refresh() })
  let disposed = false
  let scopeGeneration = 0
  const previews = shallowReactive(new Map<string, UnopenedSessionSummary[]>())
  const subscriptions = new Map<string, () => void>()

  function currentIdentity(): UnreadScopeIdentity {
    if (options.identity) return options.identity.value
    return {
      serverUrl: options.session?.account.value.serverUrl,
      userId: options.session?.account.value.user?.id,
      teamId: options.session?.teamId.value,
    }
  }

  function identityKey(identity = currentIdentity()): string {
    return JSON.stringify([identity.serverUrl ?? "", identity.userId ?? "", identity.teamId ?? ""])
  }

  function hydratePersistedWorkspaces(machineId: string, identity = currentIdentity()): Record<string, WorkspaceSaViewState> {
    const prefix = JSON.stringify([identity.serverUrl ?? "", identity.userId ?? "", identity.teamId ?? "", machineId]).slice(0, -1) + ","
    const hydrated: Record<string, WorkspaceSaViewState> = {}
    for (const [key, entry] of unread.entries(prefix)) {
      try {
        const parsed = JSON.parse(key) as [string, string, string, string, SuperWorkspaceId]
        const workspaceId = parsed[4]
        const unread = isSaSummaryUnread(entry.latestVisible, entry.lastRead)
        hydrated[workspaceSummaryKey(workspaceId)] = {
          workspaceId,
          ...(entry.latestVisible ? { latestVisible: entry.latestVisible } : {}),
          ...(entry.lastRead ? { lastRead: entry.lastRead } : {}),
          unread,
          working: false,
          saActive: false,
          activeDelegatedSessionIds: [],
          delegatedCompletedSeqs: mergeDelegatedSeqs(entry.delegatedCompletedSeqs),
        }
      } catch { /* ignore malformed entry */ }
    }
    return hydrated
  }

  function hydratePersistedArchiveStates(
    machineId: string,
    identity = currentIdentity(),
  ): Record<string, SuperSessionArchiveState> | undefined {
    return archives.get(machineArchiveStorageKey(identity, machineId))
  }

  function ensureRecord(machineId: string): MachineSaSummaryRecord {
    const existing = machines.get(machineId)
    if (existing) return existing
    const persistedArchiveStates = hydratePersistedArchiveStates(machineId)
    const record: MachineSaSummaryRecord = {
      status: "unknown",
      workspaces: hydratePersistedWorkspaces(machineId),
      ...(persistedArchiveStates ? { sessionArchiveStates: persistedArchiveStates } : {}),
    }
    machines.set(machineId, record)
    return record
  }

  function applyWorkspaceSummary(
    machineId: string,
    summary: SuperWorkspaceSummary,
    identity = currentIdentity(),
  ): WorkspaceSaViewState {
    const storageKey = workspaceUnreadStorageKey(identity, machineId, summary.workspaceId)
    const { view, nextPersisted } = toViewState(summary, unread.get(storageKey))
    unread.stage(storageKey, nextPersisted)

    const existing = ensureRecord(machineId)
    machines.set(machineId, {
      ...existing,
      workspaces: {
        ...existing.workspaces,
        [workspaceSummaryKey(summary.workspaceId)]: view,
      },
    })
    return view
  }

  function applyMachineSummary(
    machineId: string,
    summary: SuperMachineSummary,
    identity = currentIdentity(),
  ): void {
    const nextWorkspaces: Record<string, WorkspaceSaViewState> = {}
    unread.load(summary.workspaces.map(ws => workspaceUnreadStorageKey(identity, machineId, ws.workspaceId)))
    for (const ws of summary.workspaces) {
      const storageKey = workspaceUnreadStorageKey(identity, machineId, ws.workspaceId)
      const { view, nextPersisted } = toViewState(ws, unread.get(storageKey))
      unread.stage(storageKey, nextPersisted)
      nextWorkspaces[workspaceSummaryKey(ws.workspaceId)] = view
    }
    const previous = machines.get(machineId)
    let nextArchiveStates = previous?.sessionArchiveStates ?? hydratePersistedArchiveStates(machineId, identity)
    if (summary.sessionArchiveStates !== undefined) {
      const archiveKey = machineArchiveStorageKey(identity, machineId)
      const merged = mergePersistedArchiveStates(summary.sessionArchiveStates, nextArchiveStates, archives.get(archiveKey))
      archives.stage(archiveKey, merged)
      nextArchiveStates = merged
    }
    machines.set(machineId, {
      status: "ready",
      workspaces: nextWorkspaces,
      privateWorkspaceId: summary.privateWorkspaceId ?? previous?.privateWorkspaceId,
      ...(nextArchiveStates !== undefined ? { sessionArchiveStates: nextArchiveStates } : {}),
      ...(previous?.unopenedSessions ? { unopenedSessions: previous.unopenedSessions } : {}),
      loadedAt: Date.now(),
      saLoaded: true,
    })
  }

  function observeSnapshot(machineId: string, snapshot: SuperSnapshot): void {
    if (disposed || !machineId) return
    const summary = computeSaSummaryFromSnapshot(snapshot)
    applyWorkspaceSummary(machineId, summary)
  }

  async function markVisibleSeen(
    machineId: string,
    workspaceId: SuperWorkspaceId,
    marker: SaVisibleMarkerRef,
    errorKeys: readonly string[] = [],
    api?: SuperAgentApi,
  ): Promise<void> {
    if (disposed || !machineId) return
    const identity = currentIdentity()
    const storageKey = workspaceUnreadStorageKey(identity, machineId, workspaceId)
    const prev = unread.get(storageKey) ?? {}
    const nextLastRead = mergeSaMarkerRef(prev.lastRead, marker)
    const nextReadErrors = mergeErrorKeys(prev.readErrorKeys, errorKeys)
    const markerAdvanced = !prev.lastRead
      || (nextLastRead !== undefined && (nextLastRead.order > prev.lastRead.order || nextLastRead.key !== prev.lastRead.key))
    const errorsAdvanced = errorKeys.some(value => !Array.isArray(prev.readErrorKeys) || !prev.readErrorKeys.includes(value))

    if (markerAdvanced || errorsAdvanced) unread.stage(storageKey, {
      ...prev,
      ...(nextLastRead ? { lastRead: nextLastRead } : {}),
      ...(nextReadErrors?.length ? { readErrorKeys: nextReadErrors } : {}),
    })

    const existing = ensureRecord(machineId)
    const wsKey = workspaceSummaryKey(workspaceId)
    const wsPrev = existing.workspaces[wsKey]
    if (!markerAdvanced && !errorsAdvanced && wsPrev?.lastRead?.key === nextLastRead?.key && wsPrev?.lastRead?.order === nextLastRead?.order) return
    const latestVisible = wsPrev?.latestVisible ?? prev.latestVisible
    const nextView: WorkspaceSaViewState = wsPrev
      ? {
          ...wsPrev,
          ...(nextLastRead ? { lastRead: nextLastRead } : {}),
          unread: isSaSummaryUnread(latestVisible, nextLastRead),
        }
      : {
          workspaceId,
          ...(latestVisible ? { latestVisible } : {}),
          ...(nextLastRead ? { lastRead: nextLastRead } : {}),
          unread: isSaSummaryUnread(latestVisible, nextLastRead),
          working: false,
          saActive: false,
          activeDelegatedSessionIds: [],
          delegatedCompletedSeqs: prev.delegatedCompletedSeqs ? { ...prev.delegatedCompletedSeqs } : {},
        }

    machines.set(machineId, {
      ...existing,
      workspaces: {
        ...existing.workspaces,
        [wsKey]: nextView,
      },
    })

    if ((markerAdvanced || errorsAdvanced) && api && nextLastRead) {
      const scopeSnapshot = identityKey(identity)
      try {
        const updated = await api.markRead({
          workspaceId,
          key: nextLastRead.key,
          order: nextLastRead.order,
          messageId: nextLastRead.messageId,
          ...(errorKeys.length ? { errorKeys: [...errorKeys] } : {}),
        })
        if (!disposed && identityKey() === scopeSnapshot && machines.get(machineId)?.workspaces[wsKey] === nextView) {
          applyWorkspaceSummary(machineId, updated, identity)
        }
      } catch {
        // Local persistence retains the seen watermark even if offline or older host lacks markRead.
      }
    }
  }

  function isLocalMachine(machine: Machine): boolean {
    const session = options.session
    const host = options.host
    return !!session && !!host && host.platform !== "web"
      && session.localMachineId.value === machine.id
      && session.enrollment.value?.teamId === machine.teamId
  }

  function canReadUnopenedSa(machine: Machine): boolean {
    const session = options.session
    const host = options.host
    if (!session) return false
    if (isLocalMachine(machine)) {
      return !!host?.localChannels || (!!background && machine.capabilities.superAgent === true)
    }
    return !!background
      && machine.capabilities.superAgent === true
      && (!host || host.platform !== "web" || host.remoteWorkspaceAgent === true)
  }

  async function refreshMachine(machineId: string, opts: ObserveMachineOptions, includeSessions = true, failed?: () => void): Promise<void> {
    const wantSa = workspaceMode.value
    if (disposed || (!wantSa && !opts.unopened)) return
    const identity = currentIdentity()
    const scopeKey = identityKey(identity)
    if (!opts.online) {
      refreshes.cancel(machineId)
      inventories.cancel(machineId)
      const existing = wantSa ? ensureRecord(machineId) : machines.get(machineId)
      if (!existing) return
      // Offline activity is stale, but completion and unread markers still apply.
      const offlineWorkspaces: Record<string, WorkspaceSaViewState> = {}
      for (const [k, ws] of Object.entries(existing.workspaces)) {
        offlineWorkspaces[k] = { ...ws, working: false, saActive: false }
      }
      machines.set(machineId, {
        ...existing,
        workspaces: offlineWorkspaces,
        unopenedSessions: existing.unopenedSessions?.map(row => ({ ...row, working: false })),
      })
      return
    }

    const sameScope = () => !disposed && workspaceMode.value === wantSa && identityKey() === scopeKey
    const session = options.session
    const host = options.host
    const machine = opts.machine ?? session?.machines.value.find(item => item.id === machineId)
    const tasks: Promise<void>[] = []
    let summary: (() => Promise<SuperMachineSummary>) | undefined
    if (opts.unopened) {
      if (!session || !machine || machine.id !== machineId || machine.teamId !== identity.teamId) return
      if (wantSa && canReadUnopenedSa(machine)) {
        if (isLocalMachine(machine) && host?.localChannels) {
          summary = async () => {
            const remote = remoteMachineClient(host, session.central, machine, { local: true, rosterReady: true })
            const frontDesk = createWorkspaceAgentClient(remote.api.agent, () => true)
            try { return await frontDesk.api.summary({}) }
            finally { frontDesk.close(); remote.dispose() }
          }
        } else if (background) {
          summary = () => background.rpc(machine.teamId, machine.id, "_deskfleet/super-agent/summary", {})
        }
      }
      // A slow or unreachable peer must not delay Central's independently
      // versioned Session summaries, including the next inventory after resume.
      if (includeSessions && !session.sync) tasks.push(inventories.request(machineId, async (latest, owned) => {
        const valid = () => owned() && sameScope()
        if (!valid()) return
        try {
          await readInventory(session, machine, wantSa, !!summary, valid)
        } catch {
          if (!latest() || !valid()) return
          markSummaryError(machineId)
          failed?.()
        }
      }))
    } else if (opts.api) {
      const api = opts.api
      summary = () => api.summary({})
    } else {
      const existing = ensureRecord(machineId)
      if (existing.status === "unknown" || existing.saLoaded === false) {
        machines.set(machineId, { ...existing, status: "ready", loadedAt: Date.now(), saLoaded: true })
      }
    }
    if (summary) {
      const read = summary
      tasks.push(refreshes.request(machineId, async (latest, owned) => {
        if (!sameScope()) return
        try {
          const result = await read()
          if (!result || !Array.isArray(result.workspaces)) throw new Error("Invalid workspace agent summary")
          if (owned() && sameScope()) applyMachineSummary(machineId, result, identity)
        } catch {
          if (!latest() || !sameScope()) return
          markSummaryError(machineId)
          failed?.()
        }
      }))
    }
    await Promise.all(tasks)
  }

  function markSummaryError(machineId: string): void {
    const current = ensureRecord(machineId)
    if (current.status === "unknown") machines.set(machineId, { ...current, status: "error" })
  }

  async function readInventory(session: AccountSession, machine: Machine, wantSa: boolean, waitingForSa: boolean, valid: () => boolean, preview?: MachinePreview) {
    const machineId = machine.id
    const existing = wantSa ? ensureRecord(machineId) : machines.get(machineId)
    const inventory = ++readOrder
    const list = await session.central.sessions(machine.teamId, machine.id)
    if (!valid()) return
    const current: MachineSaSummaryRecord = machines.get(machineId) ?? { status: "unknown", workspaces: {} }
    const merged = new Map(list.map(row => [row.session.id, summarizeUnopenedCentralSession(row)]))
    if (preview) {
      previews.delete(machineId)
      // Only the newest bounded slice becomes a restart preview. No turn
      // bodies, permission requests or provider credentials enter storage.
      void preview.replace(list.slice(-previewSessionLimit).map(item => {
        const working = merged.get(item.session.id)?.working
        return { ...item.session, working: working === "archiving" ? false : working }
      }))
    }
    // A scoped update of a known ID cannot veto its removal. Only an ID
    // first discovered by a later read may be absent from this inventory.
    const before = new Set(existing?.unopenedSessions?.map(row => row.id))
    for (const row of current.unopenedSessions ?? []) {
      const incoming = merged.get(row.id)
      const later = (scopedReads.get(row) ?? 0) > inventory
      if (!incoming) {
        if (later && !before.has(row.id)) merged.set(row.id, row)
        continue
      }
      const priorSeq = BigInt(row.lastEventSeq ?? "0")
      const incomingSeq = BigInt(incoming.lastEventSeq ?? "0")
      if (priorSeq > incomingSeq || (later && priorSeq === incomingSeq)) merged.set(row.id, row)
    }
    lastInventory.set(machineId, inventory)
    machines.set(machineId, {
      ...current, unopenedSessions: [...merged.values()],
      ...(!waitingForSa ? { status: "ready" as const, loadedAt: Date.now(), saLoaded: wantSa } : {}),
    })
  }

  // Unopened machines have no Fleet store. Keep their activity current
  // independently of the full inventory and Workspace Agent RPC.
  async function readUnopenedSession(teamId: string, id: string, sessionId: string, current: () => boolean, preview?: MachinePreview) {
    const account = options.session
    const valid = () => current() && !disposed && account?.machines.value.some(machine => machine.id === id && machine.teamId === teamId)
    if (!account || !valid()) return
    const read = ++readOrder
    const known = machines.get(id)?.unopenedSessions?.some(row => row.id === sessionId)
    const list = await account.readSidebarSession(teamId, id, sessionId)
    const row = list.find(item => item.session.id === sessionId)
    if (!valid()) return
    if (!row) return "missing"
    const state: MachineSaSummaryRecord = machines.get(id) ?? { status: "unknown", workspaces: {} }
    const values = [...(state.unopenedSessions ?? [])]
    const index = values.findIndex(item => item.id === sessionId)
    const newerInventory = (lastInventory.get(id) ?? 0) > read
    if (index < 0 && (known || newerInventory)) return
    const prior = index >= 0 ? values[index] : undefined
    const priorSeq = BigInt(prior?.lastEventSeq ?? "0")
    const incomingSeq = BigInt(row.session.lastEventSeq)
    if (priorSeq > incomingSeq || (newerInventory && priorSeq === incomingSeq)) return
    const summary = summarizeUnopenedCentralSession(row)
    const stateChanged = prior
      ? prior.working !== summary.working || prior.lastCompletedSeq !== summary.lastCompletedSeq
      : lastInventory.has(id)
    void preview?.update({ ...row.session, working: summary.working === "archiving" ? false : summary.working })
    scopedReads.set(summary, read)
    values[index < 0 ? values.length : index] = summary
    machines.set(id, { ...state, unopenedSessions: values })
    if (stateChanged && workspaceMode.value && !options.opened?.has(id)) {
      const latestMachine = account.machines.value.find(item => item.id === id && item.teamId === teamId)
      if (latestMachine) void refreshMachine(id, { online: latestMachine.online, unopened: true, machine: latestMachine }, false)
    }
  }

  // The registration owns a single reader even when the sidebar is collapsed
  // or mounted in several places. Opening the Machine transfers ownership to
  // its Fleet store, which takes its own baseline.
  function subscribe(machine: Machine, session: AccountSession) {
    const { teamId, id } = machine
    const identity = currentIdentity()
    const scope = identityKey(identity)
    const preview = createMachinePreview(JSON.stringify([identity.serverUrl, identity.userId]), teamId, id)
    let active = true
    let loaded = false
    const valid = () => active && !disposed && scope === identityKey()
    void preview.read().then(row => {
      if (!valid() || loaded || !row?.sessions) return
      previews.set(id, row.sessions.map(({ id, workspaceId, archiveState, lastEventSeq, lastCompletedSeq, lastReadSeq, markedUnreadSeq }) =>
        ({ id, workspaceId, archiveState, lastEventSeq, lastCompletedSeq, lastReadSeq, markedUnreadSeq, working: false })))
    })
    const stop = session.sync!.watch(teamId, id, async batch => {
      const owned = () => valid() && batch.valid()
      if (!owned()) return
      void preview.begin(batch.epoch)
      if (batch.epochChanged) {
        loaded = true
        machines.delete(id)
        previews.delete(id)
        lastInventory.delete(id)
      }
      if (batch.baseline || batch.inventoryChanged) {
        const fresh = session.machines.value.find(value => value.id === id)
        const wantSa = workspaceMode.value
        const waitingForSa = wantSa && !!fresh?.online && canReadUnopenedSa(fresh)
        await readInventory(session, fresh ?? machine, wantSa, waitingForSa, owned, preview)
        if (!owned()) return
        loaded = true
        const latestMachine = session.machines.value.find(value => value.id === id)
        const record = machines.get(id)
        const coveredByMount = batch.baseline && !batch.reset && !batch.epochChanged
          && (record?.saLoaded === true || record?.status === "error" || refreshes.pending(id))
        if (latestMachine && workspaceMode.value && !coveredByMount) {
          void refreshMachine(id, { online: latestMachine.online, unopened: true, machine: latestMachine }, false)
        }
      } else {
        const missing = new Set<string>()
        await applySessionChanges(batch.sessionIds, async sid => {
          if (await readUnopenedSession(teamId, id, sid, owned, preview) === "missing") missing.add(sid)
        })
        if (owned() && missing.size) {
          const { snapshot } = await session.central.catalog(teamId, id)
          if (!owned()) return
          const members = new Set(snapshot.sessionIds)
          let unresolved = false
          for (const sid of missing) {
            if (members.has(sid)) { missing.delete(sid); unresolved = true }
            else void preview.remove(sid)
          }
          const state = machines.get(id)
          if (state && missing.size) machines.set(id, { ...state, unopenedSessions: state.unopenedSessions?.filter(item => !missing.has(item.id)) })
          if (unresolved) throw new Error("Session summary is still missing from the registered inventory")
        }
      }
    })
    return () => {
      active = false
      stop()
      previews.delete(id)
      lastInventory.delete(id)
      const previous = machines.get(id)
      if (previous) machines.set(id, { ...previous, unopenedSessions: undefined })
    }
  }

  const stopSync = options.session?.sync && watch(() => {
    const session = options.session!
    return session.machines.value.filter(machine => machine.teamId === session.teamId.value
      && session.account.value.user && !options.opened?.has(machine.id))
  }, roster => {
    const wanted = new Set(roster.map(machine => machine.id))
    for (const [id, stop] of subscriptions) {
      if (wanted.has(id)) continue
      stop()
      subscriptions.delete(id)
    }
    for (const machine of roster) if (!subscriptions.has(machine.id)) subscriptions.set(machine.id, subscribe(machine, options.session!))
  }, { immediate: true, flush: "sync" })

  function observeMachine(machineId: () => string, getOpts: () => ObserveMachineOptions): () => void {
    const visible = useDocumentVisibility()
    const refresh = () => requestInventory(0)
    function requestInventory(attempt: number) {
      retries.delete("")
      void refreshMachine(machineId(), getOpts(), true, () => {
        if (attempt < 3) failed("", () => requestInventory(attempt + 1))
      })
    }
    const retries = new Map<string, () => void>()
    const retry = useTimeoutFn(() => {
      const requests = [...retries.values()]
      retries.clear()
      for (const request of requests) request()
    }, 1_000, { immediate: false })
    function failed(key: string, request: () => void) {
      retries.set(key, request)
      if (!retry.isPending.value) retry.start()
    }
    const stopWatch = watch(
      // Compare the scalar visibility value. Watching the shallow ref directly
      // also fires for unchanged identities when the account roster reloads.
      [() => workspaceMode.value, machineId, () => getOpts().online, () => getOpts().unopened, () => visible.value, () => identityKey(), () => getOpts().api] as const,
      ([enabled, id, online, unopened, visibility], _, onCleanup) => {
        if ((!enabled && !unopened) || !id) return
        if (!online) { refresh(); return }
        if (visibility === "hidden") return
        refresh()
        const scoped = createRefreshQueue()
        const scope = identityKey()
        const generation = scopeGeneration
        const readSession = (teamId: string, sessionId: string, attempt = 0) => {
          retries.delete(sessionId)
          void scoped.request(sessionId, async (latest, owned) => {
            const valid = () => owned() && generation === scopeGeneration && scope === identityKey()
              && getOpts().online && getOpts().unopened
            try {
              await readUnopenedSession(teamId, id, sessionId, valid)
            } catch {
              if (attempt < 3 && latest() && valid()) failed(sessionId, () => readSession(teamId, sessionId, attempt + 1))
            }
          })
        }
        // An opened machine's catalog already forwards Central presence and catalog events.
        const catalog = getOpts().catalogOnChanged
        const unsubscribe = !unopened && catalog ? catalog(refresh) : options.session?.central.onEvent(event => {
          if (options.session?.sync && event.type === "catalogChanged") return
          if (event.type === "connection") {
            if (event.connected) refresh()
            return
          }
          if ((event.type !== "catalogChanged" && event.type !== "presence") ||
            event.teamId !== currentIdentity().teamId || event.machineId !== id) return
          const sessionId = event.type === "catalogChanged" && event.sessionId
          if (!unopened || !sessionId) { refresh(); return }
          readSession(event.teamId, sessionId)
        })
        resumeListeners.add(refresh)
        onCleanup(() => {
          resumeListeners.delete(refresh)
          retry.stop()
          retries.clear()
          unsubscribe?.()
          scoped.clear()
          inventories.cancel(id)
          refreshes.cancel(id)
        })
      },
      { immediate: true },
    )

    const cleanup = () => {
      stopWatch()
      observerCleanups.delete(cleanup)
    }
    observerCleanups.add(cleanup)
    return cleanup
  }

  function machineState(machineId: string): MachineSaSummaryRecord | undefined {
    const live = machines.get(machineId)
    const preview = previews.get(machineId)
    const existing: MachineSaSummaryRecord | undefined = preview && !live?.unopenedSessions
      ? { status: "unknown", workspaces: {}, ...live, unopenedSessions: preview } : live
    if (!workspaceMode.value) {
      if (!existing) return undefined
      return {
        status: existing.status,
        workspaces: {},
        ...(existing.unopenedSessions !== undefined ? { unopenedSessions: existing.unopenedSessions } : {}),
        ...(existing.loadedAt !== undefined ? { loadedAt: existing.loadedAt } : {}),
      }
    }
    if (existing) {
      if (existing.saLoaded !== false) return existing
      const hydrated = hydratePersistedWorkspaces(machineId)
      const persistedArchiveStates = hydratePersistedArchiveStates(machineId)
      return {
        ...existing,
        status: "unknown",
        workspaces: Object.keys(existing.workspaces).length ? existing.workspaces : hydrated,
        ...(existing.sessionArchiveStates ?? persistedArchiveStates ? { sessionArchiveStates: existing.sessionArchiveStates ?? persistedArchiveStates } : {}),
      }
    }
    const hydrated = hydratePersistedWorkspaces(machineId)
    const persistedArchiveStates = hydratePersistedArchiveStates(machineId)
    if (Object.keys(hydrated).length || persistedArchiveStates) {
      const record: MachineSaSummaryRecord = {
        status: "unknown",
        workspaces: hydrated,
        ...(persistedArchiveStates ? { sessionArchiveStates: persistedArchiveStates } : {}),
      }
      machines.set(machineId, record)
      return record
    }
    return undefined
  }

  function isDelegatedWorkerSuperseded(machineId: string, sessionId: string, lastCompletedSeq?: string): boolean {
    if (!workspaceMode.value || !lastCompletedSeq) return false
    const record = machineState(machineId)
    if (!record) return false
    for (const ws of Object.values(record.workspaces)) {
      if (isDelegatedWorkerResultRepresented({ id: sessionId, lastCompletedSeq }, ws.delegatedCompletedSeqs)) {
        return true
      }
    }
    return false
  }

  function isWorkerSession(machineId: string, sessionId: string): boolean {
    if (!workspaceMode.value || !machineId || !sessionId) return false
    const record = machineState(machineId)
    if (!record) return false
    for (const ws of Object.values(record.workspaces)) {
      if (
        ws.workerSessionIds?.includes(sessionId)
        || ws.activeDelegatedSessionIds.includes(sessionId)
        || Object.prototype.hasOwnProperty.call(ws.delegatedCompletedSeqs, sessionId)
      ) {
        return true
      }
    }
    return false
  }

  function resetScope(): void {
    for (const stop of subscriptions.values()) stop()
    subscriptions.clear()
    previews.clear()
    unread.reset()
    archives.reset()
    scopeGeneration++
    lastInventory.clear()
    inventories.clear()
    refreshes.clear()
    machines.clear()
  }

  function dispose(): void {
    stopSync?.()
    for (const stop of subscriptions.values()) stop()
    subscriptions.clear()
    previews.clear()
    unread.dispose()
    archives.dispose()
    disposed = true
    for (const cleanup of [...observerCleanups]) cleanup()
    observerCleanups.clear()
    lastInventory.clear()
    inventories.clear()
    refreshes.clear()
    machines.clear()
  }

  onScopeDispose(dispose)

  return {
    machineState,
    isDelegatedWorkerSuperseded,
    isWorkerSession,
    observeSnapshot,
    markVisibleSeen,
    refreshMachine,
    observeMachine,
    resetScope,
    dispose,
  }
}

const useFallbackWorkspaceAgentSummaryStore = defineStore("workspace-agent-summary", () => ({
  summary: markRaw(createWorkspaceAgentSummary()),
}))

/** Shared SA summary store across host sidebar, mounted machine surfaces, and workspace views. */
export function useWorkspaceAgentSummary(): WorkspaceAgentSummaryStore {
  return inject(workspaceAgentSummaryKey, undefined) ?? useFallbackWorkspaceAgentSummaryStore().summary
}
