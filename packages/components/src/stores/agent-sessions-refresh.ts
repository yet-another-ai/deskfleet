import { Deferred } from "@deskfleet/client/core/deferred"
import type { Ref } from "vue"
import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import { RelayConnectionError, type RelayDeniedReason } from "@deskfleet/client/relay"
import type { AgentConnectionState } from "../services/agent-client.ts"
import { messageOf } from "./agent-sessions-shared.ts"
import { transientRefreshFailure, useSessionRefreshRetries } from "./agent-sessions-retries.ts"

export interface SessionRefreshOptions {
  background?: boolean
  /** The same hint already requested membership verification from Fleet. */
  inventory?: Promise<CatalogSnapshot | null>
}
type SyncRead = Deferred<boolean> & { valid(): boolean }

interface Dependencies {
  api: AgentSignalingApi
  deletedSessions: ReadonlySet<string>
  state: Ref<AgentConnectionState>
  error: Ref<string | null>
  relayDeniedReason: Ref<RelayDeniedReason | undefined>
  isDisposed(): boolean
  refreshList(id: string | undefined, order: number, background: boolean, valid: () => boolean,
    inventory: SessionRefreshOptions["inventory"], managed: boolean): Promise<"missing" | undefined>
  refreshReader(targets: Set<string | undefined>): Promise<void> | undefined
}

/** Serialize requests per scope. Registration readers acknowledge metadata,
 * while interactive refreshes can additionally await the active conversation. */
export function useAgentSessionRefresh({
  api, deletedSessions, state, error, relayDeniedReason, isDisposed, refreshList, refreshReader,
}: Dependencies) {
  const refreshes = new Map<string | undefined, {
    sync: SyncRead[]
    pending: boolean
    background: boolean
    retryAttempt: number
    inventory?: SessionRefreshOptions["inventory"]
    targets: Set<string | undefined>
    done: Promise<void>
  }>()
  // A full list and a scoped read can finish in either order. Only keep
  // the request order for IDs shared by overlapping reads.
  const appliedRefresh = new Map<string, number>()
  const refreshRetries = useSessionRefreshRetries((key, attempt) => requestRefresh(key, { background: true }, attempt))
  let refreshFailed: { key: string | undefined } | undefined
  let latestRefresh = 0

  function refresh(sessionId?: string, options?: SessionRefreshOptions): Promise<void> {
    return requestRefresh(sessionId, options, 0)
  }
  // The registration cursor only covers metadata. It must observe the actual
  // read result, but never waits for a slow transcript or a render.
  function syncMetadata(sessionId: string | undefined, valid: () => boolean, inventory?: SessionRefreshOptions["inventory"]) {
    if (!valid() || isDisposed() || (sessionId && deletedSessions.has(sessionId))) return Promise.resolve(true)
    const sync = { ...new Deferred<boolean>(), valid }
    void requestRefresh(sessionId, { background: true, inventory }, 0, sync)
    return sync.promise
  }
  function requestRefresh(sessionId: string | undefined, options: SessionRefreshOptions | undefined, retryAttempt: number, sync?: SyncRead): Promise<void> {
    if (isDisposed() || (sessionId && deletedSessions.has(sessionId))) return Promise.resolve()
    // Central reads are scoped. Daemon hints share an inventory read, so keep
    // their original targets to avoid reopening an unrelated conversation.
    const key = api.history ? sessionId : undefined
    refreshRetries.cancel(key)
    const active = refreshes.get(key)
    if (active) {
      if (sync) active.sync.push(sync)
      active.pending = true
      active.background &&= options?.background === true
      active.retryAttempt = retryAttempt
      if (sync || !active.sync.length) active.inventory = options?.inventory
      active.targets.add(sessionId)
      return active.done
    }
    const entry = { sync: sync ? [sync] : [], pending: true, background: options?.background === true, retryAttempt, inventory: options?.inventory, targets: new Set([sessionId]), done: Promise.resolve() }
    refreshes.set(key, entry)
    const owned = () => !isDisposed() && refreshes.get(key) === entry
    entry.done = (async () => {
      let reader: Promise<void> | undefined
      try {
        while (entry.pending && owned()) {
          const attempt = ++latestRefresh
          const background = entry.background
          const reads = entry.sync.splice(0)
          const valid = () => owned() && (!reads.length || reads.some(request => request.valid()))
          entry.pending = false
          entry.background = true
          try {
            const result = await refreshList(key, attempt, background, valid, entry.inventory, !!reads.length)
            if (!valid()) continue
            for (const read of reads) read.resolve(result !== "missing")
            if (refreshFailed && refreshFailed.key === key) {
              refreshFailed = undefined
              error.value = null
              relayDeniedReason.value = undefined
            }
            // Absence may be real. Allow a short replication delay without
            // polling a deleted Session or reopening it on every retry.
            if (!reads.length && result === "missing" && !entry.pending && background) {
              if (entry.retryAttempt < 3) refreshRetries.schedule(key, entry.retryAttempt)
              if (entry.retryAttempt) continue
            }
          } catch (reason) {
            if (reads.length) {
              for (const read of reads) read.reject(reason)
              continue
            }
            if (!owned() || entry.pending) continue
            if (api.history && transientRefreshFailure(reason)) {
              refreshRetries.schedule(key, entry.retryAttempt)
              if (background && entry.retryAttempt < 3) continue
            }
            if (attempt === latestRefresh && state.value !== "error") {
              refreshFailed = { key }
              error.value = messageOf(reason)
              relayDeniedReason.value = reason instanceof RelayConnectionError ? reason.relayDeniedReason : undefined
            }
            if (entry.retryAttempt) continue
          } finally {
            // Superseded work may no longer own the registration.
            for (const read of reads) read.resolve(true)
          }
          // A stream of hints can keep the next list request pending. Do
          // not require that stream to fall silent before repairing a gap.
          if (!entry.pending || api.history) reader = refreshReader(entry.targets)
        }
        return reader
      } finally {
        for (const read of entry.sync) read.resolve(true)
        if (refreshes.get(key) === entry) refreshes.delete(key)
        // Other Sessions can be continuously busy. Release ordering state
        // as soon as neither of the two overlapping readers needs it.
        if (key === undefined) {
          for (const id of appliedRefresh.keys()) if (!refreshes.has(id)) appliedRefresh.delete(id)
        } else if (!refreshes.has(undefined)) appliedRefresh.delete(key)
      }
    })()
    return entry.done
  }

  return {
    refresh, syncMetadata, appliedRefresh,
    refreshing: (id?: string) => refreshes.has(id),
    cancelRefresh: (id: string) => refreshes.delete(id),
    cancelRetry: refreshRetries.cancel,
    clearRefreshError() { refreshFailed = undefined },
    resetRefreshes() {
      refreshes.clear()
      appliedRefresh.clear()
      refreshRetries.clear()
      refreshFailed = undefined
    },
  }
}
