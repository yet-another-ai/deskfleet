import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"

export type SessionArchiveStateEntry = {
  archiveState: AgentSessionRecord["archiveState"]
  lastEventSeq: string
}

export function archiveStatesFromRecords(records: readonly AgentSessionRecord[]): Record<string, SessionArchiveStateEntry> {
  const states: Record<string, SessionArchiveStateEntry> = {}
  for (const record of records) {
    if (record.lifecycle === "deleting") continue
    states[record.id] = { archiveState: record.archiveState, lastEventSeq: record.lastEventSeq }
  }
  return states
}

export interface AuthoritativeArchiveFetchOptions {
  api: AgentSignalingApi
  isDisposed: () => boolean
}

/**
 * Fetches authoritative daemon archive states for an online history-backed machine via Central
 * management RPC `_deskfleet/session/list` without opening any Worker session detail.
 */
export async function fetchAuthoritativeSessionArchiveStates(
  options: AuthoritativeArchiveFetchOptions,
): Promise<Record<string, SessionArchiveStateEntry> | undefined> {
  const { api, isDisposed } = options
  const isLiveReady = () => !!api.history?.available() && (!api.history.liveReady || api.history.liveReady())
  if (!isLiveReady() || !api.control) return undefined

  try {
    const pending = api.control("_deskfleet/session/list", {})
    if (!pending) return undefined
    const records = await pending as AgentSessionRecord[]
    if (isDisposed()) return undefined
    return archiveStatesFromRecords(records)
  } catch {
    return undefined
  }
}
