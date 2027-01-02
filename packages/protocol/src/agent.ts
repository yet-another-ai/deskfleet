import type { ContentBlock, CreateElicitationRequest, CreateElicitationResponse, RequestPermissionRequest, SessionNotification, Usage } from "@agentclientprotocol/sdk/unstable"
import type {
  GitAbortRequest,
  GitAbortResult,
  GitBranchesSnapshot,
  GitChangesMode,
  GitCommitDetail,
  GitCommitDetailRequest,
  GitCommitFileDiff,
  GitCommitFileDiffRequest,
  GitCommitRequest,
  GitCommitResult,
  GitDiffRequest,
  GitDiscardRequest,
  GitFetchRequest,
  GitFetchResult,
  GitFileDiff,
  GitLogRequest,
  GitLogResult,
  GitPreparationResult,
  GitPreparedRevision,
  GitPullRequest,
  GitPullResult,
  GitPushRequest,
  GitPushResult,
  GitStageRequest,
  GitStatusSnapshot,
  GitUnstageRequest,
} from "./git.ts"
import type { ComposerReferenceResolve, ComposerReferenceResult, ComposerReferenceSearch } from "./composer-reference.ts"

import type { AgentConfiguration, AgentConfigurationParams, AgentConfigurationSelection, AgentPromptCapabilities, AgentQuotaItem } from "./agent-configuration.ts"
import type { SessionCoordinatorOptionsParams, SessionDefaultsSnapshot, SessionDefaultsUpdate } from "./session-defaults.ts"
import type { SuperCoordinatorOptions } from "./super-agent.ts"

export const AGENT_CHANNEL = "deskfleet-acp"
export const AGENT_CHUNK_BYTES = 16 * 1024
export const AGENT_MESSAGE_BYTES = 32 * 1024 * 1024
export const AGENT_HISTORY_MAX_EVENTS = 1000

export interface AgentActor {
  kind: "local_token" | "user" | "system"
  /** A Session Agent or Super Agent acted through MCP using this principal's authority. */
  via?: "mcp" | "super_agent_mcp"
  userId?: string
  sourceMachine?: { originId: string; id: string }
  deviceId?: string
}

export type AgentSessionContext = "worktree" | "directory"
export type TurnLimitCode = "turn_limit_reached" | "authority_unavailable"

export type SessionOriginKind = "delegated" | "fork"

/** Immutable lineage pointing to the parent or forked source Session. */
export interface SessionOrigin {
  kind: SessionOriginKind
  sessionId: string
  /** Source Machine ID when delegated across machines; absent for local or hosted Owner Agent sources. */
  machineId?: string
  /** True when the source Session is an Owner Agent conversation. */
  ownerAgent?: boolean
  /** Source Session journal sequence recorded when the child was created or forked. */
  sourceSeq?: string
}

export interface AgentSessionRecord {
  id: string
  /** Absent for machine-scoped Sessions started without a Workspace. */
  workspaceId?: string
  /** Stable ID of the configured provider on the executing machine. */
  provider: string
  providerSessionId?: string
  title: string
  /** A user rename takes precedence over later provider title updates. */
  titleCustomized?: boolean
  /** A generated worktree, or the Workspace's own directories used in place. */
  context: AgentSessionContext
  lifecycle: "provisioning" | "ready" | "provision_failed" | "deleting"
  /** Archiving blocks execution while resource closure is pending or failed. */
  archiveState: "active" | "archiving" | "archived"
  /** Immutable usage captured from the source Session at fork creation. */
  inheritedTurnCount?: number
  admissionGeneration?: string
  /** Only a confirmed turn_limit_reached pause can offer an upgrade. */
  turnLimitCode?: TurnLimitCode
  turnLimitReason?: string
  lastEventSeq: string
  /** Timestamp of the latest user input or assistant message; absent until a message is recorded. */
  lastMessageAt?: string
  /** Latest terminal turn event; absent until a turn finishes. */
  lastCompletedSeq?: string
  /** Shared watermark acknowledged by a person. An unread mark may rewind it to just before `lastCompletedSeq`. */
  lastReadSeq?: string
  /** Completion sequence explicitly marked unread by a person; cleared on read or a newer completion. */
  markedUnreadSeq?: string
  /** Journal sequence that began the current provider's configuration; earlier choices and commands belong to a previous Agent. */
  configurationSinceSeq?: string
  /** People who have opened this Session. */
  viewers?: { userId: string; seenAt: string }[]
  /** Whether this Session automatically approves permission requests on the daemon. */
  yolo?: boolean
  /** Actor that enabled YOLO mode for this Session, used for permission audit attribution. */
  yoloActor?: AgentActor
  /** Whether this Session acts as a Team Super Agent with cross-workspace delegation. */
  superAgent?: boolean
  /** Machine resource locks held by a busy MCP-dispatched Session. Absent or empty when none. */
  resourceLocks?: string[]
  /** Actor recorded with the creation command. Absent on older Sessions. */
  createdBy?: AgentActor
  /** Immutable parent or fork source captured at creation time. */
  origin?: SessionOrigin
  createdAt: string
  updatedAt: string
  capabilities?: { steering: boolean; resume: boolean; fork?: boolean; additionalDirectories?: boolean; promptCapabilities?: AgentPromptCapabilities }
  error?: string
}

export interface AgentRun {
  sessionId: string
  generation: number
  state: "starting" | "running" | "stopping" | "stopped" | "interrupted" | "failed"
  startedAt: string
  endedAt?: string
  error?: string
}

export interface AgentCommand {
  id: string
  operationId: string
  actor: AgentActor
  sessionId?: string
  workspaceId?: string
  method: string
  params: Record<string, unknown>
  isCanonical: boolean
  conflictingCommandId?: string
  status: "accepted" | "completed" | "rejected" | "failed" | "uncertain"
  result?: unknown
  error?: string
  receivedAt: string
  completedAt?: string
}

export interface AgentInput {
  id: string
  sessionId: string
  submissionCommandId: string
  author: AgentActor
  content: ContentBlock[]
  /** Compact viewer snapshots keep an outline label. Input history hydrates the body on demand. */
  contentPreview?: true
  acceptedSeq: string
  state: "pending" | "dispatching" | "delivered" | "failed" | "withdrawn" | "uncertain"
  requestedDelivery: "backlog" | "steer"
  requestedTurnId?: string
  dispatchCommandId?: string
  dispatcher?: AgentActor
  actualDelivery?: "turn_start" | "steer"
  turnId?: string
  createdAt: string
  deliveredAt?: string
  error?: string
}

/** A steer on the wire may still join this turn or fall back to its own turn. */
export function turnSteering(inputs: AgentInput[], turnId: string): "shared" | "pending" | undefined {
  if (inputs.some(input => input.turnId === turnId && input.actualDelivery === "steer")) return "shared"
  if (inputs.some(input => input.state === "dispatching" && input.requestedDelivery === "steer" && !input.turnId
    && (!input.requestedTurnId || input.requestedTurnId === turnId))) return "pending"
}

export interface AgentTurn {
  id: string
  sessionId: string
  initialInputId: string
  dispatchCommandId: string
  runGeneration: number
  state: "starting" | "running" | "cancelling" | "completed" | "cancelled" | "interrupted" | "failed"
  /** Persisted before calling the provider; false for confirmed unsent attempts. */
  consumed?: boolean
  startedAt: string
  endedAt?: string
  stopReason?: string
  /** Configured model when the turn started; not a breakdown of provider calls. */
  model?: { id: string; name: string }
  /** Provider-reported token usage for this turn; absent when not reported. */
  usage?: Usage
  error?: string
}

export interface AgentPermission {
  id: string
  sessionId: string
  runGeneration: number
  turnId?: string
  request: RequestPermissionRequest
  state: "pending" | "resolved" | "cancelled"
  decisionCommandId?: string
  optionId?: string
  actor?: AgentActor
  createdAt: string
  resolvedAt?: string
}

/** Metadata mutations update the catalog without replacing an open conversation. */
export interface AgentSessionUpdate {
  session: AgentSessionRecord
}

export interface AgentSnapshot extends AgentSessionUpdate {
  /** A compact subscription returns the latest run and previews of older inputs. */
  compact?: true
  runs: AgentRun[]
  inputs: AgentInput[]
  turns: AgentTurn[]
  permissions: AgentPermission[]
  elicitations: AgentElicitation[]
}

/**
 * Keep turn boundaries, delivery decisions and actionable inputs intact. Old
 * attachments and long prompts are recoverable from the immutable input events.
 * Never modify the daemon's snapshot or a committed event in place.
 */
export function compactConversationSnapshot(snapshot: AgentSnapshot): AgentSnapshot {
  const latest = snapshot.inputs.findLast(input => input.state !== "withdrawn")
  const inputs = snapshot.inputs.map((input, index): AgentInput => {
    if (input.contentPreview || (input.state !== "delivered" && input.state !== "withdrawn")) return input
    if ((index >= snapshot.inputs.length - 4 || input === latest) && JSON.stringify(input.content).length <= 64 * 1024) return input
    const first = input.content[0]
    if (input.content.length === 1 && first?.type === "text" && first.text.length <= 120 && Object.keys(first).length === 2) return input
    let label = ""
    for (const block of input.content) {
      if (block.type === "text") label = block.text
      else if (block.type === "resource" && "text" in block.resource) label = block.resource.text
      if (label) break
    }
    // Copy a bounded prefix by code point, without retaining a slice of the full backing string.
    const text = Array.from(label.slice(0, 240)).slice(0, 120).join("")
    return { ...input, contentPreview: true, content: text ? [{ type: "text", text }] : [] }
  })
  return { ...snapshot, compact: true, runs: snapshot.runs.slice(-1), inputs }
}

/** A shared user question whose live provider callback belongs to the daemon. */
export interface AgentElicitation {
  id: string
  sessionId: string
  runGeneration: number
  turnId?: string
  request: CreateElicitationRequest
  state: "pending" | "resolved" | "cancelled"
  response?: CreateElicitationResponse
  decisionCommandId?: string
  actor?: AgentActor
  createdAt: string
  resolvedAt?: string
  /** URL interaction completion is independent of the user's consent. */
  completedAt?: string
}

export interface AgentEvent {
  sessionId: string
  seq: string
  /** Display-only page of a large event. The journal always keeps the original. */
  historyPart?: { index: number; count: number; requiresSnapshot?: true }
  kind: "session" | "run" | "input" | "turn" | "permission" | "elicitation" | "acp" | "command"
  payload: AgentSessionRecord | AgentRun | AgentInput | AgentTurn | AgentPermission | AgentElicitation | AgentCommand | SessionNotification
  createdAt: string
  turnId?: string
  inputId?: string
  commandId?: string
  runGeneration?: number
}

export type AgentEventDraft = Omit<AgentEvent, "seq">

/** An uncommitted text tail. Its offsets never advance a durable history cursor. */
export interface AgentPreview {
  sessionId: string
  streamId: string
  baseSeq: string
  offset: number
  events: AgentEventDraft[]
}

/** One native transaction; omitted row collections remain unchanged. */
export interface AgentCommit {
  sessionId?: string
  expectedSeq?: string
  session?: AgentSessionRecord
  runs?: AgentRun[]
  inputs?: AgentInput[]
  turns?: AgentTurn[]
  permissions?: AgentPermission[]
  elicitations?: AgentElicitation[]
  command?: AgentCommand
  events?: AgentEventDraft[]
}

export interface AgentReceipt { operationId: string; commandId: string; inputId?: string; sessionId: string }
export interface AgentMutation { sessionId: string; operationId: string }
export interface AgentMethods {
  "_deskfleet/agent/configuration": { params: AgentConfigurationParams; result: AgentConfiguration | null }
  "_deskfleet/agent/usage": { params: { provider: string }; result: AgentQuotaItem[] }
  "_deskfleet/session-defaults/get": { params: Record<string, never>; result: SessionDefaultsSnapshot }
  "_deskfleet/session-defaults/set": { params: SessionDefaultsUpdate; result: SessionDefaultsSnapshot }
  "_deskfleet/session-defaults/coordinator-options": { params: SessionCoordinatorOptionsParams; result: SuperCoordinatorOptions }
  "_deskfleet/session/configuration": { params: { sessionId: string; composer?: boolean }; result: AgentConfiguration }
  "_deskfleet/composer/references": { params: ComposerReferenceSearch; result: ComposerReferenceResult }
  "_deskfleet/composer/resolve": { params: ComposerReferenceResolve; result: ContentBlock[] }
  "_deskfleet/session/configure": { params: AgentMutation & AgentConfigurationSelection; result: AgentConfiguration }
  "_deskfleet/session/switch-agent": { params: AgentMutation & { provider: string }; result: AgentSnapshot }
  "_deskfleet/session/list": { params: Record<string, never>; result: AgentSessionRecord[] }
  "_deskfleet/session/create": { params: { workspaceId?: string; operationId: string; title?: string; provider: string; context: AgentSessionContext; /** Absolute directory used as the Session's primary cwd; only with `directory` context. */ cwd?: string; baseBranch?: string; baseRevisions?: GitPreparedRevision[]; deferStartup?: boolean; yolo?: boolean; superAgent?: boolean; origin?: SessionOrigin } & AgentConfigurationSelection; result: AgentSnapshot }
  "_deskfleet/session/fork": { params: AgentMutation & { context: AgentSessionContext; title?: string }; result: AgentSnapshot }
  /** Request compact snapshots only when the daemon advertises historyRanges. */
  "_deskfleet/session/subscribe": { params: { sessionId: string; responseEncoding?: "gzip"; compact?: boolean }; result: AgentSnapshot }
  /** Release this channel's Session subscription, or stop transcript streaming while keeping control updates. */
  "_deskfleet/session/unsubscribe": { params: { sessionId: string; mode?: "all" | "transcript" }; result: null }
  "_deskfleet/session/history": { params: { sessionId: string; afterSeq: string; limit?: number; pageBytes?: number; responseEncoding?: "gzip"; contentPage?: number; tail?: boolean }; result: AgentEvent[] }
  "_deskfleet/session/verify-history": { params: { sessionId: string; throughSeq: string; digest: string }; result: boolean }
  "_deskfleet/session/read": { params: AgentMutation & { throughSeq: string }; result: AgentSessionUpdate }
  "_deskfleet/session/unread": { params: AgentMutation; result: AgentSessionUpdate }
  "_deskfleet/git/branches": { params: { workspaceId: string }; result: GitBranchesSnapshot }
  "_deskfleet/git/prepare": { params: { workspaceId: string; context: AgentSessionContext; confirmationToken?: string }; result: GitPreparationResult }
  "_deskfleet/git/status": { params: { sessionId: string; force?: boolean; mode?: GitChangesMode }; result: GitStatusSnapshot }
  "_deskfleet/git/diff": { params: GitDiffRequest; result: GitFileDiff }
  "_deskfleet/git/stage": { params: GitStageRequest; result: null }
  "_deskfleet/git/unstage": { params: GitUnstageRequest; result: null }
  "_deskfleet/git/commit": { params: GitCommitRequest; result: GitCommitResult }
  "_deskfleet/git/push": { params: GitPushRequest; result: GitPushResult }
  "_deskfleet/git/fetch": { params: GitFetchRequest; result: GitFetchResult }
  "_deskfleet/git/pull": { params: GitPullRequest; result: GitPullResult }
  "_deskfleet/git/discard": { params: GitDiscardRequest; result: null }
  "_deskfleet/git/abort": { params: GitAbortRequest; result: GitAbortResult }
  "_deskfleet/git/log": { params: GitLogRequest; result: GitLogResult }
  "_deskfleet/git/commit-detail": { params: GitCommitDetailRequest; result: GitCommitDetail }
  "_deskfleet/git/commit-diff": { params: GitCommitFileDiffRequest; result: GitCommitFileDiff }
  /** Viewer-owned, transient subscriptions; never written to the Session journal. */
  "_deskfleet/git/subscribe": { params: { sessionId: string; subscriptionId: string }; result: null }
  "_deskfleet/git/unsubscribe": { params: { subscriptionId: string }; result: null }
  /** The caller is looking at this Session. Repeat calls keep the first visit. */
  "_deskfleet/session/attend": { params: { sessionId: string }; result: null }
  "_deskfleet/session/leave": { params: { sessionId: string }; result: null }
  "_deskfleet/input/submit": { params: AgentMutation & { content: ContentBlock[]; delivery: "backlog" | "steer"; turnId?: string }; result: AgentReceipt }
  "_deskfleet/input/steer": { params: AgentMutation & { inputId: string; turnId: string }; result: AgentReceipt }
  "_deskfleet/input/withdraw": { params: AgentMutation & { inputId: string }; result: AgentReceipt }
  "_deskfleet/input/retry": { params: AgentMutation & { inputId: string }; result: AgentReceipt }
  "_deskfleet/turn/cancel": { params: AgentMutation & { turnId: string; requireUnshared?: boolean }; result: AgentReceipt }
  "_deskfleet/permission/respond": { params: AgentMutation & { permissionId: string; optionId: string }; result: AgentPermission }
  "_deskfleet/elicitation/respond": { params: AgentMutation & { elicitationId: string; response: CreateElicitationResponse }; result: AgentElicitation }
  "_deskfleet/session/resume": { params: AgentMutation; result: AgentSnapshot }
  "_deskfleet/session/stop": { params: AgentMutation; result: AgentSnapshot }
  "_deskfleet/session/archive": { params: AgentMutation; result: AgentSessionUpdate }
  "_deskfleet/session/restore": { params: AgentMutation; result: AgentSessionUpdate }
  "_deskfleet/session/rename": { params: AgentMutation & { title: string }; result: AgentSessionUpdate }
  "_deskfleet/session/yolo": { params: AgentMutation & { enabled: boolean }; result: AgentSnapshot }
  /** Internal maintenance only; not exposed by the client DataChannel facade. */
  "_deskfleet/session/delete": { params: AgentMutation; result: null }
  "_deskfleet/command/get": { params: { operationId: string }; result: AgentCommand | null }
}

export type AgentMethod = keyof AgentMethods

export function autoApproveOption(options: readonly RequestPermissionRequest["options"][number][]) {
  return options.find(option => option.kind === "allow_once") ?? options.find(option => option.kind === "allow_always")
}

export function autoApprovePermission(
  permission: AgentPermission,
  resolvedAt: string,
  attribution: { actor?: AgentActor; decisionCommandId?: string } = {},
): AgentPermission | undefined {
  if (permission.state !== "pending" || permission.request._meta?.["deskfleet/requireManualApproval"] === true) return undefined
  const option = autoApproveOption(permission.request.options)
  if (!option) return undefined
  return {
    ...permission,
    state: "resolved",
    optionId: option.optionId,
    ...(attribution.decisionCommandId ? { decisionCommandId: attribution.decisionCommandId } : {}),
    ...(attribution.actor ? { actor: attribution.actor } : {}),
    resolvedAt,
  }
}
