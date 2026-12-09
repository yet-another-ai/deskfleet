import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { Ref } from "vue"
import type { SessionActivity } from "../services/agent-conversation.ts"
import { fetchAuthoritativeSessionArchiveStates } from "../services/session-archive-reconciliation.ts"
import { maxSequence, sequenceCompare, type AgentSessionView } from "./agent-sessions-shared.ts"

interface AgentSessionArchiveOptions {
  api: AgentSignalingApi
  sessions: Ref<Record<string, AgentSessionRecord>>
  activity: Ref<Record<string, { seq: string; working: SessionActivity | false }>>
  views: Ref<Record<string, AgentSessionView>>
  deletedSessions: ReadonlySet<string>
  isDisposed(): boolean
}

/** Session record metadata, reconciled with authoritative archive/restore confirmations. */
export function useAgentSessionArchive({ api, sessions, activity, views, deletedSessions, isDisposed }: AgentSessionArchiveOptions) {
  // Authoritative daemon archive/restore confirmations (with explicit lastEventSeq)
  // can arrive before Central history sync advances past the prior sequence.
  const archiveOverrides = new Map<string, { seq: string; archiveState: AgentSessionRecord["archiveState"] }>()

  function updateSession(record: AgentSessionRecord): void {
    const override = archiveOverrides.get(record.id)
    if (override) {
      if (sequenceCompare(record.lastEventSeq, override.seq) > 0) archiveOverrides.delete(record.id)
      else record = { ...record, archiveState: override.archiveState }
    }
    if (record.archiveState === "archived") delete activity.value[record.id]
    const current = sessions.value[record.id]
    // Keep metadata separate from immutable journal payloads. Updating just the
    // cursor must not invalidate consumers of title, ownership or unread state.
    if (!current) { sessions.value[record.id] = { ...record }; return }
    const lastMessageAt = record.lastMessageAt ?? current.lastMessageAt
    for (const key of Object.keys(current)) if (!(key in record)) Reflect.deleteProperty(current, key)
    Object.assign(current, record)
    if (lastMessageAt !== undefined) current.lastMessageAt = lastMessageAt
  }
  /** The archive state a listed record has once newer authoritative confirmations are applied. */
  function effectiveArchiveState(record: AgentSessionRecord): AgentSessionRecord["archiveState"] {
    const override = archiveOverrides.get(record.id)
    return override && sequenceCompare(record.lastEventSeq, override.seq) <= 0
      ? override.archiveState
      : record.archiveState
  }
  function applyArchiveState(
    sessionId: string,
    archiveState: AgentSessionRecord["archiveState"],
    lastEventSeq: string,
  ): void {
    if (deletedSessions.has(sessionId) || !/^\d+$/u.test(lastEventSeq)) return
    const current = sessions.value[sessionId]
    const knownSeq = maxSequence(current?.lastEventSeq, views.value[sessionId]?.snapshot?.session.lastEventSeq, archiveOverrides.get(sessionId)?.seq)
    if (knownSeq !== undefined && sequenceCompare(lastEventSeq, knownSeq) < 0) return
    archiveOverrides.set(sessionId, { seq: lastEventSeq, archiveState })
    if (current && current.archiveState !== archiveState) current.archiveState = archiveState
    if (archiveState === "archived") delete activity.value[sessionId]
  }
  function reconcileArchiveStates(
    states: Readonly<Record<string, { archiveState: AgentSessionRecord["archiveState"]; lastEventSeq: string }>>,
  ): void {
    for (const [sessionId, state] of Object.entries(states)) {
      applyArchiveState(sessionId, state.archiveState, state.lastEventSeq)
    }
  }
  async function fetchAuthoritativeArchiveStates(): Promise<boolean> {
    const states = await fetchAuthoritativeSessionArchiveStates({
      api,
      isDisposed,
    })
    if (!states || isDisposed()) return false
    reconcileArchiveStates(states)
    return true
  }
  function forgetArchiveOverride(sessionId: string): void {
    archiveOverrides.delete(sessionId)
  }
  return { updateSession, effectiveArchiveState, applyArchiveState, reconcileArchiveStates, fetchAuthoritativeArchiveStates, forgetArchiveOverride }
}
