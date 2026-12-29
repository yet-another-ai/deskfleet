import { Deferred } from "@deskfleet/client/core/deferred"
import { useConversationCache } from "../services/conversation-cache.ts"
import { previewSessionLimit, useMachinePreview, type SidebarSession } from "../services/machine-preview.ts"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import { pageBytes, previewTail, recentHistoryStart, restoreHistory, stageHistory, type HistoryRange } from "./agent-history.ts"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { useAgentHistoryWindow } from "./agent-history-window.ts"
import { hasActiveSessionState, inactiveSnapshot, useHistoryRetention } from "./agent-history-retention.ts"
import { useAgentLiveState } from "../composables/useAgentLiveState.ts"
import type { AgentLiveUpdate } from "@deskfleet/protocol/agent-live"
import { snapshotIsWorking, type SessionActivity } from "../services/agent-conversation.ts"
import { extractSessionPreview, latestSessionInput, snapshotLastMessageAt, type SessionMessagePreview } from "../services/session-preview.ts"
import { useMachineClient } from "../composables/usePlatformClient.ts"
import { useTimeoutFn } from "@vueuse/core"
import { defineStore } from "pinia"
import { markRaw, onScopeDispose, ref, shallowRef, toRaw, watch } from "vue"
import { AGENT_HISTORY_MAX_EVENTS, compactConversationSnapshot } from "@deskfleet/protocol/agent"
import type { AgentElicitation, AgentEvent, AgentInput, AgentMethod, AgentPreview, AgentSessionRecord, AgentSessionUpdate, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ElicitationDraft } from "../services/agent-elicitation.ts"
import type { ComposerReference, ComposerReferenceSearch } from "@deskfleet/protocol/composer-reference"
import { RelayConnectionError, type RelayDeniedReason } from "@deskfleet/client/relay"
import { useProvidersStore } from "./providers.ts"
import type { AgentConnectionState, AgentNotification } from "../services/agent-client.ts"
import { contiguousEvents, contiguousThrough, maxSequence, messageOf, replace, sequenceCompare, type AgentSessionView, type SessionConversationPreview } from "./agent-sessions-shared.ts"
import { useAgentSessionArchive } from "./agent-sessions-archive.ts"
import { useAgentSessionConfiguration } from "./agent-sessions-configuration.ts"
import { useAgentSessionChannel } from "./agent-sessions-channel.ts"
import { useAgentSessionJournal } from "./agent-sessions-journal.ts"
import { useAgentSessionActions } from "./agent-sessions-actions.ts"
import { transientRefreshFailure } from "./agent-sessions-retries.ts"
import { type SessionRefreshOptions, useAgentSessionRefresh } from "./agent-sessions-refresh.ts"
import { useAgentUsageCache } from "./agent-sessions-usage.ts"
import { i18n } from "../i18n/index.ts"

export type { AgentSelection, AgentSessionView, PendingAgentOperation, SessionConversationPreview, SubmittedAgentDraft } from "./agent-sessions-shared.ts"

function viewerSnapshot(snapshot: AgentSnapshot): AgentSnapshot {
  return snapshot.compact || (snapshot.turns.length <= 8 && BigInt(snapshot.session.lastEventSeq) <= AGENT_HISTORY_MAX_EVENTS)
    ? snapshot : compactConversationSnapshot(snapshot)
}

/** Shared projections outlive the visible route; the daemon owns execution and history. */
export const useAgentSessionsStore = defineStore("agent-sessions", () => {
  const platformClient = useMachineClient()
  const api = platformClient.agent
  const cache = useConversationCache()
  const preview = useMachinePreview()
  const sidebarPreview = shallowRef<SidebarSession[]>([])
  let awaitingPreview = true
  void preview?.read().then(row => {
    if (awaitingPreview && !disposed && row?.sessions) sidebarPreview.value = row.sessions.filter(item => !deletedSessions.has(item.id))
  })
  const live = useAgentLiveState()
  const cacheDirty = new Set<string>()
  const cacheTimer = useTimeoutFn(persistConversations, 1000, { immediate: false })
  function persistConversations(): void {
    for (const id of cacheDirty) {
      const current = views.value[id]
      if (current?.snapshot && !cold.has(id) && !retainedDisplays.has(id)
        && current.historySeq === current.snapshotSeq && current.historySeq === journalTail(id)) {
        if (current.readers || current.hasLater || current.printing) {
          void cache?.write(id, { snapshot: current.snapshot, events: historyJournal.ordered(id) })
          continue
        }
        // Display history is already ordered. Resolve through the journal so
        // previews are excluded, including previews promoted at the same seq.
        const committed = journal(id)
        const events: AgentEvent[] = []
        for (const event of toRaw(current.events)) {
          const durable = committed.get(event.seq)
          if (durable) events.push(durable)
        }
        void cache?.write(id, { snapshot: current.snapshot, events })
      }
    }
    cacheDirty.clear()
  }
  const providers = useProvidersStore()
  const sessions = ref<Record<string, AgentSessionRecord>>({})
  const activity = ref<Record<string, { seq: string; working: SessionActivity | false }>>({})
  const views = ref<Record<string, AgentSessionView>>({})
  const preparingDrafts = ref<Record<string, boolean>>({})
  const optimisticInputs = ref<Record<string, AgentInput>>({})
  const elicitationDrafts = ref<Record<string, ElicitationDraft>>({})
  const error = ref<string | null>(null)
  const relayDeniedReason = ref<RelayDeniedReason>()
  const retainedDisplays = new Set<string>()
  const cold = new Set<string>()
  const anchors = new Map<string, string>()
  // Central history and in-flight reads can arrive after a successful deletion.
  const deletedSessions = new Set<string>()
  // Create and fork can return before either Central inventory has seen the ID.
  const awaitingReplication = new Set<string>()
  const loads = new Map<string, Promise<void>>()
  const afterLoad = new WeakMap<Promise<void>, Promise<void>>()
  const subscribing = new WeakSet<AgentSessionView>()
  const reads = new Map<string, Promise<void>>()
  const previewCache = new Map<string, { seq: string; preview: SessionMessagePreview }>()
  const previewLoads = new Map<string, Promise<SessionMessagePreview | null>>()
  const conversationPreviewLoads = new Map<string, Promise<SessionConversationPreview | null>>()
  const permissionRequests = new Map<string, { sessionId: string; permissionId: string; resolve(value: unknown): void }>()
  let reconcilingList: Promise<void> | null = null
  let activeSessionId: string | undefined
  let tailFailures = 0
  const retryTail = useTimeoutFn(() => {
    const id = activeSessionId
    if (id && !disposed && views.value[id]?.error) void open(id, false)
  }, () => Math.min(30_000, 500 * 2 ** Math.min(tailFailures, 6)), { immediate: false })
  let disposed = false
  const isDisposed = () => disposed
  const channel = useAgentSessionChannel({
    api, isDisposed, stateChanged, notification,
    request: request => {
      if (request.method !== "session/request_permission") return Promise.reject(new Error(i18n.global.t("errors.unsupportedClientRequest")))
      const params = request.params as { sessionId: string; _meta?: { deskfleet?: { permissionId?: string } } }
      const permissionId = params._meta?.deskfleet?.permissionId
      if (!permissionId) return Promise.reject(new Error(i18n.global.t("errors.permissionIdentityMissing")))
      return new Promise(resolve => {
        permissionRequests.set(String(request.id), { sessionId: params.sessionId, permissionId, resolve })
        resolvePermissions()
      })
    },
  })
  const { call, state, unsubscribe, sessionPresence, attend, leave, git } = channel
  const { refresh, syncMetadata: readMetadata, appliedRefresh, refreshing, cancelRefresh, cancelRetry, clearRefreshError, resetRefreshes } =
    useAgentSessionRefresh({ api, deletedSessions, state, error, relayDeniedReason, isDisposed, refreshList, refreshReader })

  const { operations, commandReceived, mutation, reconcileOperations, actions } = useAgentSessionActions({
    call, sessions, deletedSessions, providers, platformClient, sessionUpdated, snapshotReceived,
    deleted(sessionId) {
      deletedSessions.add(sessionId)
      cancelRefresh(sessionId)
      forgetSession(sessionId)
    },
    async refreshActive(id) {
      // A delayed receipt still settles its draft, but cannot take the reader
      // away from a different Session or reactivate a released history.
      if (!disposed && activeSessionId === id && state.value === "connected") await open(id, false)
    },
  })
  const { classifyPendingCommands, configurationEventReceived, forgetConfiguration, clearAgentConfigurationReads, ...configuration } =
    useAgentSessionConfiguration({ providers, sessions, call, mutation, snapshotReceived })
  const { agentUsage, cachedAgentUsage, clearUsageCache } = useAgentUsageCache(call)
  const {
    updateSession, effectiveArchiveState, applyArchiveState, reconcileArchiveStates, fetchAuthoritativeArchiveStates, forgetArchiveOverride,
  } = useAgentSessionArchive({ api, sessions, activity, views, deletedSessions, isDisposed })
  const historyJournal = useAgentSessionJournal({
    cold, anchors,
    views, sessions, optimisticInputs, deletedSessions, retainedDisplays, view, updateSession, commandReceived, configurationEventReceived,
    snapshotAdvanced(id, snapshot) {
      scheduleCacheWrite(id)
      resolvePermissions()
      resolveElicitations(snapshot)
      // A background stream can grow after leaving the route. Finish folding
      // this batch before reclaiming any of the journal maps it still uses.
      if (inactive(id)) queueMicrotask(enforceBudget)
      else reconcileColdSubscription(id, snapshot)
    },
    // A reply can still be decompressing when the first live event arrives.
    // The awaiting open owns gap repair until its snapshot becomes authoritative.
    readHistory: id => subscribing.has(view(id)) || inactive(id) ? Promise.resolve() : readHistory(id, undefined, "live"), isDisposed,
  })
  const { journal, journalTail, liveEvents, advance, remember, flushDisplay, clearPreviews, eventReceived, previewReceived, discardPendingDisplay, forgetJournal } = historyJournal
  const { retain, activate, forget, enforceBudget, inactive } = useHistoryRetention({
    views, cold, journal: historyJournal,
    evicted(id) {
      cacheDirty.delete(id)
      retainedDisplays.delete(id)
      reads.delete(id)
      loads.delete(id)
      reconcileColdSubscription(id)
    },
  })
  watch(() => providers.providers, classifyPendingCommands)
  watch(() => providers.revision, (current, previous) => {
    if (previous !== undefined && current !== previous) {
      clearUsageCache()
      clearAgentConfigurationReads()
    }
  })

  function reconcileColdSubscription(id: string, snapshot = views.value[id]?.snapshot): void {
    if (!cold.has(id)) return
    const keepControl = hasActiveSessionState(snapshot)
      || Object.values(operations.value).some(op => op.sessionId === id && !op.error)
    unsubscribe(id, keepControl ? "transcript" : "all")
  }
  function view(id: string): AgentSessionView {
    views.value[id] ??= { snapshot: null, events: [], loading: false, error: null, historySeq: "0", snapshotSeq: "0" }
    // Reading back through the ref returns Vue's proxy, including on first use.
    return views.value[id]
  }
  function scheduleCacheWrite(id: string): void {
    if (cache) { cacheDirty.add(id); if (!cacheTimer.isPending.value) cacheTimer.start() }
  }
  function resolvePermissions(): void {
    for (const [id, pending] of permissionRequests) {
      const permission = views.value[pending.sessionId]?.snapshot?.permissions.find(item => item.id === pending.permissionId)
      if (!permission || permission.state === "pending") continue
      // Buttons use the idempotent permission/respond command. Completing the
      // mirrored SDK callback must not impersonate this viewer as another voter.
      pending.resolve({ outcome: { outcome: "cancelled" } })
      permissionRequests.delete(id)
    }
  }
  function resolveElicitations(snapshot: AgentSnapshot): void {
    for (const elicitation of snapshot.elicitations) {
      if (elicitation.state === "pending") continue
      clearWorkerRequest(snapshot.session.id, "elicitation", elicitation.id)
    }
  }
  // A decision on any device ends the form and releases its transient response, including secret fields.
  function clearWorkerRequest(sessionId: string, kind: "permission" | "elicitation", requestId: string): void {
    if (kind === "elicitation") delete elicitationDrafts.value[requestId]
    for (const op of Object.values(operations.value)) {
      if (op.sessionId === sessionId && op.method === `_deskfleet/${kind}/respond` && op.params[`${kind}Id`] === requestId) delete operations.value[op.operationId]
    }
  }
  function reconcileSessionList(): Promise<void> {
    return reconcilingList ??= (async () => {
      if (await fetchAuthoritativeArchiveStates()) return
      if (!disposed) await refresh(undefined, { background: true })
    })().finally(() => { reconcilingList = null })
  }
  // A sidebar operation owns only the record, even when a command receipt
  // carries additional data. Only the reader can advance its journal cursor.
  function sessionUpdated({ session }: AgentSessionUpdate): void {
    if (deletedSessions.has(session.id) || sequenceCompare(session.lastEventSeq, sessions.value[session.id]?.lastEventSeq ?? "0") < 0) return
    updateSession(session)
    const current = views.value[session.id]
    if (current?.snapshot && sequenceCompare(session.lastEventSeq, current.snapshotSeq) >= 0) {
      current.snapshot.session = { ...session, lastEventSeq: current.snapshotSeq }
    }
  }
  function snapshotReceived(snapshot: AgentSnapshot, method?: AgentMethod): void {
    if (deletedSessions.has(snapshot.session.id)) return
    if (api.history && (method === "_deskfleet/session/create" || method === "_deskfleet/session/fork")) {
      awaitingReplication.add(snapshot.session.id)
    }
    const current = view(snapshot.session.id)
    if (sequenceCompare(snapshot.session.lastEventSeq, current.snapshotSeq) < 0) return
    if (snapshot.inputs.length) delete optimisticInputs.value[snapshot.session.id]
    current.snapshot = viewerSnapshot(snapshot)
    current.snapshotSeq = snapshot.session.lastEventSeq
    const lastMessageAt = snapshotLastMessageAt(snapshot)
    const session = lastMessageAt && lastMessageAt !== snapshot.session.lastMessageAt
      ? { ...snapshot.session, lastMessageAt } : snapshot.session
    if (sequenceCompare(snapshot.session.lastEventSeq, sessions.value[snapshot.session.id]?.lastEventSeq ?? "0") >= 0) updateSession(session)
    advance(snapshot.session.id)
    if (cold.has(snapshot.session.id)) {
      current.snapshot = inactiveSnapshot(snapshot)
      reconcileColdSubscription(snapshot.session.id, current.snapshot)
    }
  }

  function stateChanged(next: AgentConnectionState, detail?: string, relayReason?: RelayDeniedReason) {
    clearRefreshError()
    error.value = detail ?? null
    relayDeniedReason.value = relayReason
    if (next === "error" || next === "idle") {
      flushDisplay(false)
      clearPreviews()
      clearUsageCache()
      live.clear()
      for (const pending of permissionRequests.values()) pending.resolve({ outcome: { outcome: "cancelled" } })
      permissionRequests.clear()
    }
  }
  function notification(notification: AgentNotification) {
    if (notification.method === "_deskfleet/session/event") {
      eventReceived(notification.params as AgentEvent)
    } else if (notification.method === "_deskfleet/session/live") {
      const update = notification.params as AgentLiveUpdate
      if (!deletedSessions.has(update.sessionId)) live.receive(update)
    } else if (notification.method === "_deskfleet/session/preview") {
      previewReceived(notification.params as AgentPreview)
    } else if (notification.method === "$/cancel_request") {
      const id = String((notification.params as { requestId: string | number }).requestId)
      permissionRequests.get(id)?.resolve({ outcome: { outcome: "cancelled" } })
      permissionRequests.delete(id)
    }
    // session/update mirrors committed ACP journal events; consuming it again duplicates text.
  }
  async function syncMetadata(id: string | undefined, valid: () => boolean, inventory?: SessionRefreshOptions["inventory"]) {
    const found = await readMetadata(id, valid, inventory)
    // A command-only commit need not append a journal event. Its lookup
    // must not require a visible reader or delay the registration ACK.
    if (found && valid() && !disposed && !channel.offlineHistory()) {
      const generation = channel.generation
      reconcileOperations(id, target => !disposed && valid() && generation === channel.generation && !deletedSessions.has(target))
    }
    return found
  }
  function refreshReader(targets: Set<string | undefined>): Promise<void> | undefined {
    const id = activeSessionId
    if (!id || (!targets.has(undefined) && !targets.has(id))) return
    const current = views.value[id]
    // A load already in progress owns an older replica checkpoint. A
    // progress hint needs one fresh check after that load settles, even
    // when the Session head did not change. Never poll a stationary tail.
    const loading = loads.get(id)
    if (!loading) return repairReader(id)
    const pending = afterLoad.get(loading)
    if (pending) return pending
    const next = loading.then(() => {
      if (disposed || id !== activeSessionId || views.value[id] !== current) return
      return repairReader(id)
    })
    afterLoad.set(loading, next)
    return next
  }
  function repairReader(id: string): Promise<void> | undefined {
    const session = sessions.value[id]
    if (!session) return
    const current = views.value[id]
    if (channel.subscribed(id) && current?.snapshot && !current.error
      && current.historySeq === current.snapshotSeq && sequenceCompare(current.snapshotSeq, journalTail(id)) >= 0
      && sequenceCompare(current.snapshotSeq, session.lastEventSeq) >= 0) return
    return open(id, false)
  }
  async function refreshList(sessionId: string | undefined, attempt: number, background: boolean, owned: () => boolean, inventory?: SessionRefreshOptions["inventory"], managed = false): Promise<"missing" | undefined> {
    const before = sessionId ? undefined : new Map(Object.values(sessions.value).map(session => [session.id, session.lastEventSeq]))
    const readOptions = background ? { background: true } : undefined
    const history = api.history
    const daemon = history && !sessionId && !managed ? fetchAuthoritativeArchiveStates() : undefined
    const records: (AgentSessionRecord & { working?: boolean | SessionActivity })[] = history
      ? await history.list(sessionId ? { ...readOptions, sessionId } : readOptions)
      : await call("_deskfleet/session/list", {})
    if (!owned()) return

    // Publish summaries as soon as Central responds. Archive overrides carry
    // their own sequence and can safely be reconciled later.
    for (const record of records) {
      const { id, lastEventSeq } = record
      if ((sessionId && sessionId !== id) || deletedSessions.has(id)) continue
      awaitingReplication.delete(id)
      const current = sessions.value[id]
      const order = current ? sequenceCompare(current.lastEventSeq, lastEventSeq) : 0
      if (order > 0 || (order === 0 && (appliedRefresh.get(id) ?? 0) > attempt)) continue
      if (refreshing(sessionId ? undefined : id)) appliedRefresh.set(id, attempt)
      updateSession(record)
      if (sessionId) void preview?.update(record)
      if (effectiveArchiveState(record) === "archived") continue
      const previous = activity.value[id]
      if (record.working !== undefined && (!previous || sequenceCompare(lastEventSeq, previous.seq) >= 0)) {
        activity.value[id] = { seq: lastEventSeq, working: record.working === true ? "working" : record.working }
      }
    }
    // A filtered miss says nothing about deletion or cache membership.
    if (!before) return records.length ? undefined : "missing"
    awaitingPreview = false
    if (sidebarPreview.value.length) sidebarPreview.value = []
    if (preview) {
      // Persist the winners, including a scoped rename at the same event
      // sequence or a Session discovered after the inventory read began.
      const ids = new Set(records.slice(-previewSessionLimit).map(row => row.id))
      for (const [id, order] of appliedRefresh) if (order > attempt) ids.add(id)
      void preview.replace([...ids].slice(-previewSessionLimit).flatMap(id => {
        const row = sessions.value[id]
        return row ? [{ ...toRaw(row), working: activity.value[id]?.working ?? false }] : []
      }))
    }
    const listed = new Set(records.map(session => session.id))
    const missing = [...before.keys()].filter(id => !listed.has(id))
    const catalogSessions = new Set<string>()
    if (missing.length) {
      const [catalog, daemonStates] = history ? await Promise.all([inventory ?? platformClient.catalog.list(readOptions), daemon]) : []
      if (!owned() || (history && !catalog)) return
      if (catalog?.sessionArchiveStates) reconcileArchiveStates(catalog.sessionArchiveStates)
      for (const id of catalog?.sessionIds ?? []) {
        awaitingReplication.delete(id)
        catalogSessions.add(id)
      }
      for (const id of missing) {
        if (catalogSessions.has(id) || (appliedRefresh.get(id) ?? 0) > attempt || sessions.value[id]?.lastEventSeq !== before.get(id)) continue
        // Only a confirmed absence can drop a newly created or forked Session.
        if (daemonStates ? Object.hasOwn(daemonStates, id) : awaitingReplication.has(id)) continue
        if (history) {
          // Reject an older in-flight reply without cancelling a newer hint.
          if (refreshing(id)) appliedRefresh.set(id, attempt)
          forgetSession(id)
        } else { delete sessions.value[id]; delete activity.value[id] }
      }
    }
    if (cache) void cache.retain([...Object.keys(sessions.value), ...catalogSessions])
  }
  function isWorking(id: string): SessionActivity | false {
    if (!sessions.value[id] && !views.value[id]) return sidebarPreview.value.find(row => row.id === id)?.working ?? false
    if (sessions.value[id]?.archiveState === "archived") return false
    const live = views.value[id]?.snapshot
    const summary = activity.value[id]
    if (summary && (!live || sequenceCompare(summary.seq, live.session.lastEventSeq) > 0)) return summary.working
    return snapshotIsWorking(live)
  }
  function historyRange(id: string, valid: () => boolean): HistoryRange {
    const generation = channel.generation
    const active = () => !disposed && valid() && generation === channel.generation
    return {
      id, committed: journal(id), staged: new Map(), active,
      page: (params, background) => {
        const offline = !!channel.offlineHistory()
        const direct = () => active() ? call("_deskfleet/session/history", channel.historyRestore || offline ? params
          : { sessionId: params.sessionId, afterSeq: params.afterSeq, limit: params.limit })
          : Promise.reject(new Error(i18n.global.t("errors.agentConnectionClosed")))
        return background && channel.historyRestore && !offline ? channel.historyStream.page(params, direct) : direct()
      },
    }
  }
  const { pageHistory, finishPrint, cancelPages, scanHistory, setHistoryAnchor } = useAgentHistoryWindow({
    views, journal: historyJournal, cache, anchors, range: historyRange,
    repairTail: (id, missingCheckpoint) => missingCheckpoint && !inactive(id) && !subscribing.has(view(id))
      ? readHistory(id, undefined, "page") : reads.get(id),
    online: () => state.value === "connected" || !!api.history?.available(),
  })
  async function checkpoint(id: string, history?: typeof api.history) {
    if (!history) return { snapshot: await call("_deskfleet/session/subscribe", { sessionId: id }) }
    if (!history.snapshotWithProgress) return { snapshot: await history.snapshot(id) }
    const { snapshot, lastEventSeq } = await history.snapshotWithProgress(id)
    const through = sequenceCompare(lastEventSeq, snapshot.session.lastEventSeq) < 0 ? lastEventSeq : snapshot.session.lastEventSeq
    return { snapshot, through }
  }
  function readHistory(id: string, availableThrough?: string, repair?: "live" | "page"): Promise<void> {
    const existing = reads.get(id)
    if (existing) return existing
    const current = view(id)
    let caughtUp = false
    const read = historyRange(id, () => !caughtUp && views.value[id] === current)
    const { staged, active } = read
    // A missing live notification may beat the repair RPC. Release its
    // readers immediately and invalidate the late reply, including errors.
    // Subscription, replica and actionable control reads still own completion.
    const target = maxSequence(current.snapshotSeq, journalTail(id))!
    const live = (repair === "page" || (repair === "live" && current.historySeq === current.snapshotSeq)) && sequenceCompare(target, current.historySeq) > 0
      ? new Deferred() : undefined
    const stop = live && watch(() => current.historySeq, seq => {
      if (!active() || seq !== current.snapshotSeq || seq !== journalTail(id) || sequenceCompare(seq, target) < 0) return
      caughtUp = true
      if (reads.get(id) === reading) reads.delete(id)
      live.resolve()
    })
    const ordered = () => [...staged.values()].sort((a, b) => sequenceCompare(a.seq, b.seq))
    // The Central snapshot can lead its contiguous event acknowledgement.
    // Keep the real snapshot sequence for reconciliation with the daemon.
    const through = availableThrough ?? current.snapshotSeq
    let start = current.historySeq
    if (current.snapshot && current.snapshot.session.lastEventSeq === current.snapshotSeq
      && (start === "0" || BigInt(through) - BigInt(start) > BigInt(AGENT_HISTORY_MAX_EVENTS))) {
      start = recentHistoryStart(current.snapshot, through)
    }
    const request = (async () => {
      const offline = !!channel.offlineHistory()
      if (current.snapshot && current.snapshot.session.lastEventSeq === current.snapshotSeq && (offline || channel.historyRestore || start !== current.historySeq)) {
        start = await restoreHistory({
          ...read, snapshot: current.snapshot, after: start, through, tail: offline || channel.historyRanges,
          target: () => availableThrough !== undefined ? through
            : sequenceCompare(current.snapshotSeq, journalTail(id)) >= 0 ? current.snapshotSeq : journalTail(id),
        })
        if (!active()) throw new Error(i18n.global.t("errors.agentConnectionClosed"))
      } else {
        let afterSeq = current.historySeq
        let stagedTail = afterSeq
        for (;;) {
          const page = await call("_deskfleet/session/history", { sessionId: id, afterSeq, limit: AGENT_HISTORY_MAX_EVENTS })
          if (!active()) return
          const pageTail = contiguousThrough(afterSeq, journal(id), new Map(page.map(event => [event.seq, event])))
          if (page.some(event => event.sessionId !== id || sequenceCompare(event.seq, pageTail) > 0)) {
            throw new Error(i18n.global.t("errors.historyIncomplete"))
          }
          stageHistory(staged, page, "tail")
          const first = ordered()[0]
          if (first && BigInt(first.seq) > BigInt(contiguousThrough(start, journal(id))) + 1n && BigInt(first.seq) <= BigInt(current.snapshotSeq) + 1n) {
            start = String(BigInt(first.seq) - 1n)
            if (sequenceCompare(start, afterSeq) > 0) afterSeq = start
          }
          const last = page.at(-1)?.seq ?? afterSeq
          if (sequenceCompare(last, stagedTail) > 0) stagedTail = last
          // Live commits can fill a gap while a history page is in flight.
          const through = contiguousThrough(afterSeq, journal(id), staged)
          if ([stagedTail, current.snapshotSeq, journalTail(id)].every(target => sequenceCompare(through, target) >= 0)) break
          if (page.length === 0 || through === afterSeq) throw new Error(i18n.global.t("errors.historyIncomplete"))
          afterSeq = through
        }
      }
      stop?.()
      if (sequenceCompare(start, current.historySeq) > 0) {
        // Only a fully covered, authoritative tail can establish a new floor.
        historyJournal.dropThrough(id, start)
        current.historyAfter = start
        current.historySeq = start
        if (!current.hasLater) current.hasEarlier = true
      }
      current.retainedThrough = through !== current.snapshotSeq ? availableThrough : undefined
      remember(ordered(), { id, complete: true })
      // Out-of-order live controls and gap pages keep only a display projection.
      // Recover the actual pending requests before folding later events.
      const blocked = journal(id).get(String(BigInt(current.snapshotSeq) + 1n))
      if (blocked?.historyPart?.requiresSnapshot && active() && !inactive(id)) {
        const snapshot = await call("_deskfleet/session/subscribe", { sessionId: id })
        if (!active()) return
        if (snapshot.session.id !== id || sequenceCompare(snapshot.session.lastEventSeq, blocked.seq) < 0) {
          throw new Error(i18n.global.t("errors.historyCheckpointIncomplete"))
        }
        snapshotReceived(snapshot)
        if (!inactive(id) && (current.historySeq !== current.snapshotSeq || current.historySeq !== journalTail(id))) {
          // The new subscription may cover events that arrived during repair.
          staged.clear()
          reads.delete(id)
          return readHistory(id, undefined, repair)
        }
      }
      current.error = null
      current.relayDeniedReason = undefined
    })()
    const reading: Promise<void> = (live ? Promise.race([request, live.promise]) : request).catch(reason => {
      if (caughtUp) return
      // Reader-initiated repairs use the page's own retry action. An
      // abandoned page must never block the whole Session on a late error.
      if (repair !== "page" && !disposed && views.value[id] === current) {
        if (start === current.historySeq) remember(ordered(), { id, complete: false })
        current.error = messageOf(reason)
        current.relayDeniedReason = reason instanceof RelayConnectionError ? reason.relayDeniedReason : undefined
      }
      throw reason
    }).finally(() => {
      stop?.()
      if (reads.get(id) === reading) reads.delete(id)
    })
    reads.set(id, reading)
    return reading
  }
  async function readHistoryPart(id: string, seq: string, index: number): Promise<string> {
    const [raw] = await call("_deskfleet/session/history", {
      sessionId: id, afterSeq: String(BigInt(seq) - 1n), limit: 1, contentPage: index,
    })
    if (raw?.sessionId === id && raw.seq === seq) {
      const { payload, historyPart } = historyContentPage(raw, index)
      if (historyPart?.index === index) {
        if ("content" in payload && payload.content[0]?.type === "text") return payload.content[0].text
        if ("update" in payload && "content" in payload.update) {
          const content = payload.update.content
          if (Array.isArray(content)) {
            const first = content[0]
            if (first?.type === "content" && first.content.type === "text") return first.content.text
          } else if (content?.type === "text") return content.text
        }
      }
    }
    throw new Error(i18n.global.t("errors.historyContentUnavailable"))
  }
  function previewReader(id: string, snapshot: AgentSnapshot) {
    const history = api.history
    return {
      id, snapshot, active: () => !disposed && !deletedSessions.has(id),
      page: (afterSeq: string, limit: number) => history
        ? history.events(id, afterSeq, limit, false, 0, true)
        : call("_deskfleet/session/history", { sessionId: id, afterSeq, limit, ...(channel.historyRanges && { pageBytes, tail: true }) }),
    }
  }
  async function readPreview(id: string): Promise<SessionMessagePreview | null> {
    if (deletedSessions.has(id)) return null
    const loaded = views.value[id]
    if (!cold.has(id) && loaded?.snapshot && (loaded.events.length > 0 || loaded.snapshot.inputs.length === 0)) {
      return extractSessionPreview(loaded.snapshot, liveEvents(id))
    }
    const seq = sessions.value[id]?.lastEventSeq
    const cached = previewCache.get(id)
    if (cached && (!seq || cached.seq === seq)) return cached.preview
    const task = previewLoads.get(id) ?? (async () => {
      const { snapshot, through = snapshot.session.lastEventSeq } = await checkpoint(id, api.history)
      const input = latestSessionInput(snapshot.inputs)
      const after = input && maxSequence(input.acceptedSeq, String(BigInt(through) - 200n))
      const tail = after ? await previewTail(previewReader(id, snapshot), through, after) : []
      if (disposed || deletedSessions.has(id)) return null
      if (!api.history && !views.value[id] && !loads.has(id)) unsubscribe(id, "all")
      const preview = extractSessionPreview(snapshot, tail)
      if (through === snapshot.session.lastEventSeq) previewCache.set(id, { seq: through, preview })
      return preview
    })().finally(() => { previewLoads.delete(id) })
    previewLoads.set(id, task)
    return task
  }
  async function readConversationPreview(id: string): Promise<SessionConversationPreview | null> {
    if (deletedSessions.has(id)) return null
    const loaded = views.value[id]
    if (!cold.has(id) && loaded?.snapshot && (loaded.events.length > 0 || loaded.snapshot.inputs.length === 0)) {
      const events = liveEvents(id)
      return { snapshot: loaded.snapshot, events, hasEarlier: events.length > 0 && events[0]!.seq !== "1" }
    }
    const existing = conversationPreviewLoads.get(id)
    if (existing) return existing
    const history = api.history
    const task = (async (): Promise<SessionConversationPreview | null> => {
      const { snapshot, through = snapshot.session.lastEventSeq } = await checkpoint(id, history)
      // A peek is independent of the active reader. Ask for the newest
      // display page through this snapshot, even if the journal has advanced.
      const reader = previewReader(id, snapshot)
      const events = await previewTail(reader, through)
      if (!reader.active()) return null
      return { snapshot: viewerSnapshot(snapshot), events: events.map(event => markRaw(event)), hasEarlier: events.length > 0 && events[0]!.seq !== "1" }
    })().finally(() => {
      conversationPreviewLoads.delete(id)
      if (!history && !loads.has(id)) {
        if (!views.value[id]) unsubscribe(id)
        else reconcileColdSubscription(id)
      }
    })
    conversationPreviewLoads.set(id, task)
    return task
  }
  function open(id: string, showLoading = true): Promise<void> {
    if (deletedSessions.has(id)) return Promise.resolve()
    if (showLoading) {
      if (activeSessionId && activeSessionId !== id) releaseHistory(activeSessionId)
      activeSessionId = id
    }
    activate(id)
    const existing = loads.get(id)
    if (existing) return existing
    if (activeSessionId === id) retryTail.stop()
    const current = view(id)
    if (showLoading) current.loading = !current.snapshot
    if (showLoading || !current.snapshot) current.syncing = true
    current.error = null
    current.relayDeniedReason = undefined
    let restored = false
    let cachedShown = false
    const canPreview = () => !disposed && views.value[id] === current && !deletedSessions.has(id)
      && !restored && current.historySeq === "0" && journal(id).size === 0
    const cached = !current.snapshot ? cache?.read(id).then(value => {
      if (!value || !canPreview()) return
      if (current.snapshot && !current.loading) return
      cachedShown = true
      current.snapshot ??= viewerSnapshot(value.snapshot)
      const staged = new Map<string, AgentEvent>()
      stageHistory(staged, value.events, "tail")
      // A previously cached tail may include notifications beyond a gap.
      current.events = contiguousEvents(staged).map(event => markRaw(event))
      current.hasEarlier = !!current.events.length && current.events[0]!.seq !== "1"
      retainedDisplays.add(id)
      current.loading = false
    }) : undefined
    const history = api.history
    // Retained data is a display projection only: it must not advance the
    // daemon cursor or win duplicate sequence numbers against its journal.
    const retained = !current.snapshot && history?.parallel?.() && history.available() ? (async () => {
      const { snapshot, through = snapshot.session.lastEventSeq } = await checkpoint(id, history)
      const active = () => canPreview() && !cachedShown && current.loading
      const events = await previewTail({
        id, snapshot, active,
        page: async (afterSeq, limit) => {
          const page = await history.events(id, afterSeq, limit, true)
          // The lightweight preview omits even a single oversized row.
          if (page.length || !active()) return page
          return history.events(id, afterSeq, limit, false, 0, true)
        },
      }, through)
      if (!active() || !events.length) return
      current.snapshot ??= viewerSnapshot(snapshot)
      current.events = events.map(event => markRaw(event))
      current.hasEarlier = current.events[0]!.seq !== "1"
      retainedDisplays.add(id)
      current.loading = false
    })().catch(() => {}) : undefined
    const loading = (async () => {
      const generation = channel.generation
      // A previous visit may finish decoding after this view reopens. Its
      // completion can only clear its own gap-repair guard.
      subscribing.add(current)
      const { snapshot, through } = await checkpoint(id, channel.offlineHistory()).finally(() => subscribing.delete(current))
      if (disposed || views.value[id] !== current) {
        if (!disposed) reconcileColdSubscription(id)
        return
      }
      if (generation !== channel.generation) throw new Error(i18n.global.t("errors.agentConnectionClosed"))
      snapshotReceived(snapshot)
      // Central can have the checkpoint before the first event arrives.
      // An empty replica must not erase a readable disk preview.
      if (through === "0" && current.snapshotSeq !== "0") {
        await cached
        return
      }
      await readHistory(id, through)
      restored = true
      if (disposed || views.value[id] !== current) return
      current.loading = false
      if (activeSessionId === id) tailFailures = 0
      scheduleCacheWrite(id)
      reconcileOperations(id, () => !disposed && generation === channel.generation && !deletedSessions.has(id))
    })().catch(async reason => {
      await cached
      await retained
      current.error = messageOf(reason)
      current.relayDeniedReason = reason instanceof RelayConnectionError ? reason.relayDeniedReason : undefined
      // Online failures already have a peer recovery watcher. An offline
      // replica has no peer and the metadata cursor may already be current.
      if (!disposed && activeSessionId === id && views.value[id] === current && channel.offlineHistory() && transientRefreshFailure(reason)) {
        retryTail.start()
        tailFailures++
      }
    }).finally(() => {
      restored = true
      current.loading = false
      current.syncing = false
      if (loads.get(id) === loading) loads.delete(id)
    })
    loads.set(id, loading)
    return loading
  }
  function releaseHistory(id: string): void {
    // SessionView releases before its child pane unregisters. Another
    // mounted pane can still be reading this same range.
    if ((views.value[id]?.readers ?? 0) > 1) return
    if (activeSessionId === id) { retryTail.stop(); tailFailures = 0; activeSessionId = undefined }
    cancelPages(id)
    retain(id, loads.has(id) || reads.has(id))
  }
  async function respond(sessionId: string, permissionId: string, optionId: string): Promise<void> {
    const permission = await mutation("_deskfleet/permission/respond", { sessionId, permissionId, optionId })
    const snapshot = views.value[sessionId]?.snapshot
    if (snapshot) replace(snapshot.permissions, permission, value => value.id)
    resolvePermissions()
    reconcileColdSubscription(sessionId, snapshot)
  }
  async function respondToElicitation(sessionId: string, elicitationId: string, response: NonNullable<AgentElicitation["response"]>): Promise<void> {
    // The project can receive the same question without opening a Session view.
    const known = views.value[sessionId]?.snapshot?.elicitations.find(item => item.id === elicitationId)
    if (known && known.state !== "pending") return
    if (Object.values(operations.value).some(operation => operation.sessionId === sessionId && operation.method === "_deskfleet/elicitation/respond" && operation.params.elicitationId === elicitationId)) return
    const elicitation = await mutation("_deskfleet/elicitation/respond", { sessionId, elicitationId, response })
    const snapshot = views.value[sessionId]?.snapshot
    delete elicitationDrafts.value[elicitationId]
    if (snapshot) {
      const current = snapshot.elicitations.find(item => item.id === elicitation.id && item.runGeneration === elicitation.runGeneration)
      if (current?.completedAt && !elicitation.completedAt) elicitation.completedAt = current.completedAt
      replace(snapshot.elicitations, elicitation, value => value.id)
      resolveElicitations(snapshot)
    }
    reconcileColdSubscription(sessionId, snapshot)
  }
  function forgetSession(sessionId: string, erase = true): void {
    if (activeSessionId === sessionId) { retryTail.stop(); tailFailures = 0 }
    cancelRetry(sessionId)
    unsubscribe(sessionId, "all")
    cancelPages(sessionId)
    forget(sessionId)
    reads.delete(sessionId)
    loads.delete(sessionId)
    awaitingReplication.delete(sessionId)
    cacheDirty.delete(sessionId)
    if (erase) { void cache?.remove(sessionId); void preview?.remove(sessionId) }
    if (sidebarPreview.value.length) sidebarPreview.value = sidebarPreview.value.filter(row => row.id !== sessionId)
    for (const elicitation of views.value[sessionId]?.snapshot?.elicitations ?? []) delete elicitationDrafts.value[elicitation.id]
    delete sessions.value[sessionId]
    forgetArchiveOverride(sessionId)
    delete activity.value[sessionId]
    delete views.value[sessionId]
    delete optimisticInputs.value[sessionId]
    forgetConfiguration(sessionId)
    forgetJournal(sessionId)
    live.remove(sessionId)
    previewCache.delete(sessionId)
  }
  function resetReplica() {
    awaitingPreview = false
    sidebarPreview.value = []
    resetRefreshes()
    deletedSessions.clear()
    for (const id of new Set([...Object.keys(sessions.value), ...Object.keys(views.value)])) forgetSession(id, false)
    void cache?.retain([])
  }
  function confirmAbsences(missing: Map<string, string | undefined>, inventory: CatalogSnapshot) {
    const members = new Set(inventory.sessionIds)
    let unresolved = false
    for (const [id, sequence] of missing) {
      if (members.has(id)) unresolved = true
      else if (!awaitingReplication.has(id) && sessions.value[id]?.lastEventSeq === sequence) forgetSession(id)
    }
    if (unresolved) throw new Error(i18n.global.t("errors.sessionSummaryMissing"))
  }
  const composerReferences = (params: ComposerReferenceSearch) => call("_deskfleet/composer/references", params)
  const resolveComposerReferences = (sessionId: string, references: ComposerReference[]) => call("_deskfleet/composer/resolve", { sessionId, references })
  const closeTransport = () => { flushDisplay(false); clearPreviews(); channel.close() }
  onScopeDispose(() => { cacheTimer.stop(); persistConversations(); disposed = true; discardPendingDisplay(); closeTransport() })
  return {
    ...actions, ...configuration, ...git,
    notices: live.notices, authStatuses: live.authStatuses, dismissNotice: live.dismiss,
    sessions, sidebarPreview, syncMetadata, confirmAbsences, resetReplica, views, isWorking,
    applyArchiveState, reconcileArchiveStates, reconcileSessionList, preparingDrafts, optimisticInputs,
    elicitationDrafts, clearWorkerRequest, respond, respondToElicitation,
    agentUsage, cachedAgentUsage, state, error, relayDeniedReason, operations, sessionPresence,
    refresh, open, releaseHistory, pageHistory, finishPrint, scanHistory, setHistoryAnchor,
    liveEvents, readPreview, readConversationPreview, readHistoryPart, attend, leave,
    composerReferences, resolveComposerReferences, closeTransport,
  }
})
