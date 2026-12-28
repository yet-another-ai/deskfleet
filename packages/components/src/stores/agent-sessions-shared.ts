import type { AgentEvent, AgentMethod, AgentMethods, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import type { ComposerMention } from "../services/composer-mentions.ts"

export interface AgentSelection { provider: string; model?: string; reasoningEffort?: string; mode?: string; configValues?: Record<string, string | boolean> }

export interface SessionConversationPreview {
  snapshot: AgentSnapshot
  events: AgentEvent[]
  hasEarlier: boolean
}

export interface AgentSessionView {
  snapshot: AgentSnapshot | null
  /** Display history includes an ephemeral preview tail; cursors below are durable. */
  events: AgentEvent[]
  /** Mounted conversation panes keep the entire range they have read. */
  readers?: number
  loading: boolean
  syncing?: boolean
  error: string | null
  relayDeniedReason?: RelayDeniedReason
  /** A gap-free durable suffix (historyAfter, historySeq]. A detached reader
   * may be displaying older events while this suffix follows live commits. */
  historyAfter?: string
  historySeq: string
  hasEarlier?: boolean
  hasLater?: boolean
  paging?: boolean
  printing?: boolean
  pageError?: { message: string; direction?: "earlier" | "later" }
  /** Last contiguous event available while reading a lagging Central replica. */
  retainedThrough?: string
  snapshotSeq: string
}

/** An attached reader can show older pages before its contiguous live suffix. */
export function readerPrefixLength(view: AgentSessionView): number {
  const first = view.events[0]?.seq
  if (!first || !view.historyAfter || sequenceCompare(first, view.historyAfter) > 0) return 0
  return Number(BigInt(view.historyAfter) + 1n - BigInt(first))
}

export interface PendingAgentOperation {
  operationId: string
  sessionId?: string
  method: AgentMethod
  text?: string
  attachmentIds?: string[]
  mentionSnapshot?: string
  workspaceId?: string
  params: Record<string, unknown>
  error?: string
  result?: unknown
}
export interface SubmittedAgentDraft {
  mentions: readonly ComposerMention[]
  attachmentIds: readonly string[]
}

/** Methods sent through the Agent channel without tracking a pending operation. */
type AgentReadMethod = "_deskfleet/session/list" | "_deskfleet/session/subscribe" | "_deskfleet/session/unsubscribe" | "_deskfleet/session/history" | "_deskfleet/session/verify-history" | "_deskfleet/command/get" | "_deskfleet/agent/configuration" | "_deskfleet/agent/usage" | "_deskfleet/session-defaults/get" | "_deskfleet/session-defaults/set" | "_deskfleet/session-defaults/coordinator-options" | "_deskfleet/session/configuration" | "_deskfleet/git/branches" | "_deskfleet/git/prepare" | "_deskfleet/git/status" | "_deskfleet/git/diff" | "_deskfleet/git/stage" | "_deskfleet/git/unstage" | "_deskfleet/git/commit" | "_deskfleet/git/push" | "_deskfleet/git/log" | "_deskfleet/git/commit-detail" | "_deskfleet/git/commit-diff" | "_deskfleet/git/subscribe" | "_deskfleet/git/unsubscribe" | "_deskfleet/session/attend" | "_deskfleet/session/leave" | "_deskfleet/composer/references" | "_deskfleet/composer/resolve"
export type AgentMutationMethod = Exclude<AgentMethod, AgentReadMethod>
export type AgentCall = <M extends AgentMethod>(method: M, params: AgentMethods[M]["params"]) => Promise<AgentMethods[M]["result"]>
export type AgentMutation = <M extends AgentMutationMethod>(method: M, params: Omit<AgentMethods[M]["params"], "operationId">) => Promise<AgentMethods[M]["result"]>

export const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
export function sequenceCompare(left: string, right: string): number {
  const difference = BigInt(left) - BigInt(right)
  return difference < 0n ? -1 : difference > 0n ? 1 : 0
}
/** Follow a journal cursor, or the first retained preview row, up to the first hole.
 * A display-only preview never establishes a durable cursor. */
export function contiguousEvents(source: ReadonlyMap<string, AgentEvent>, after?: string): AgentEvent[] {
  const first = after === undefined ? source.keys().next().value : String(BigInt(after) + 1n)
  const events: AgentEvent[] = []
  let event = first === undefined ? undefined : source.get(first)
  while (event) {
    events.push(event)
    event = source.get(String(BigInt(event.seq) + 1n))
  }
  return events
}

export function contiguousThrough(after: string, committed: ReadonlyMap<string, AgentEvent>, staged?: ReadonlyMap<string, AgentEvent>): string {
  let sequence = BigInt(after)
  let next = (sequence + 1n).toString()
  while (committed.has(next) || staged?.has(next)) {
    sequence++
    next = (sequence + 1n).toString()
  }
  return sequence.toString()
}
export function maxSequence(...values: (string | undefined)[]): string | undefined {
  let best: string | undefined
  for (const value of values) {
    if (value === undefined) continue
    if (best === undefined || sequenceCompare(value, best) > 0) best = value
  }
  return best
}
export function replace<T>(values: T[], value: T, key: (value: T) => string | number): void {
  const index = values.findIndex(item => key(item) === key(value))
  if (index === -1) values.push(value)
  else values[index] = value
}
