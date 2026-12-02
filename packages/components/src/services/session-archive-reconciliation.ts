import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { CatalogApi } from "@deskfleet/client/catalog"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { AgentClient } from "./agent-client.ts"

export type SessionArchiveStateEntry = {
  archiveState: AgentSessionRecord["archiveState"]
  lastEventSeq: string
}

export function archiveStatesFromRecords(records: readonly AgentSessionRecord[]): Record<string, SessionArchiveStateEntry> {
  const states: Record<string, SessionArchiveStateEntry> = {}
  for (const record of records) {
    if (!record || typeof record.id !== "string" || record.lifecycle === "deleting") continue
    if (record.archiveState !== "active" && record.archiveState !== "archiving" && record.archiveState !== "archived") continue
    if (typeof record.lastEventSeq !== "string" || !/^\d+$/u.test(record.lastEventSeq)) continue
    states[record.id] = { archiveState: record.archiveState, lastEventSeq: record.lastEventSeq }
  }
  return states
}

export interface AuthoritativeArchiveFetchOptions {
  api: AgentSignalingApi
  catalog: Pick<CatalogApi, "list">
  connected: () => boolean
  listOverConnectedClient: () => Promise<AgentSessionRecord[]>
  isDisposed: () => boolean
  controlUnsupported: { value: boolean }
}

/**
 * Fetches authoritative daemon archive states for an online history-backed machine without opening
 * any Worker session detail. Falls back across:
 * 1. Central management RPC `_deskfleet/session/list` (when supported by the server),
 * 2. Live daemon `catalogList` RPC (already allowlisted on deployed Central servers),
 * 3. Direct daemon AgentChannel `_deskfleet/session/list` when `connectChannel` is available.
 */
export async function fetchAuthoritativeSessionArchiveStates(
  options: AuthoritativeArchiveFetchOptions,
): Promise<Record<string, SessionArchiveStateEntry> | undefined> {
  const { api, catalog, connected, listOverConnectedClient, isDisposed, controlUnsupported } = options
  const isLiveReady = () => !!api.history?.available() && (!api.history.liveReady || api.history.liveReady())
  if (!isLiveReady()) return undefined

  let shouldFallback = !api.control || controlUnsupported.value
  if (api.control && !controlUnsupported.value) {
    const pending = api.control("_deskfleet/session/list", {})
    if (!pending) return undefined
    try {
      const records = await pending
      if (isDisposed()) return undefined
      if (Array.isArray(records)) return archiveStatesFromRecords(records)
    } catch (reason) {
      if (isDisposed()) return undefined
      shouldFallback = true
      const message = reason instanceof Error ? reason.message : String(reason)
      if (/unsupported management method/iu.test(message)) controlUnsupported.value = true
    }
  }
  if (!shouldFallback || !isLiveReady()) return undefined

  if (api.control) {
    try {
      const liveCatalog = await catalog.list({ live: true, background: true })
      if (isDisposed()) return undefined
      if (liveCatalog.sessionArchiveStates) return liveCatalog.sessionArchiveStates
    } catch { /* Fall through to direct agent channel if available. */ }
  }

  if (!isLiveReady()) return undefined

  if (api.connectChannel) {
    if (connected()) {
      try {
        const records = await listOverConnectedClient()
        if (isDisposed()) return undefined
        if (Array.isArray(records)) return archiveStatesFromRecords(records)
      } catch { /* Non-fatal fallback failure. */ }
      return undefined
    }
    const probe = new AgentClient(api, () => {}, () => {})
    try {
      await probe.connect()
      if (isDisposed()) return undefined
      await probe.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "deskfleet", title: "DeskFleet", version: "0.24.0" },
        clientCapabilities: {},
      })
      if (isDisposed()) return undefined
      const records = await probe.call<AgentSessionRecord[]>("_deskfleet/session/list", {})
      if (isDisposed()) return undefined
      if (Array.isArray(records)) return archiveStatesFromRecords(records)
    } catch {
      // Non-fatal: keep Central records and allow SA summary / subsequent refreshes to reconcile.
    } finally {
      probe.close()
    }
  }

  return undefined
}
