import type { CatalogSnapshot } from "@deskfleet/native"
import type { AgentActor, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { GithubPullRequest, GithubPullRequestQuery } from "@deskfleet/client/central"
import type { SuperWorkerRequest, SuperWorkspace, SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import type { FollowUpMetricsSnapshot, FollowUpSourceKind } from "@deskfleet/protocol/super-agent-follow-up"
import type { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import type { LocalFollowUpStore } from "./follow-up-store.ts"
import type { SuperStateStore } from "./state.ts"
import type { TriageModel } from "./triage.ts"
import type { SuperWorkers } from "./worker.ts"

export interface FollowUpServiceDeps {
  followUpStore: LocalFollowUpStore
  superStore: SuperStateStore
  agents: SuperWorkers
  schedules?: Pick<ScheduledTasks, "snapshot" | "inspectTask" | "pendingPrivateEvents" | "ackPrivateEvents" | "onPrivateEvent" | "setSubscriberCheck" | "setAutoAdoptCheck"> & {
    isScheduleSession?: (sessionId: string, createOperationId?: string) => boolean
    isScheduleRunInput?: (sessionId: string, inputId?: string, inputOperationId?: string) => boolean
  }
  authorize: (actor: AgentActor) => Promise<AgentActor>
  workspaces: (userId: string, includeDefaultWorker?: boolean) => Promise<SuperWorkspace[]>
  historyCatalog?: () => Promise<CatalogSnapshot>
  onCatalogChanged?: (listener: () => void) => () => void
  triageModel?: (userId: string) => TriageModel | undefined
  githubPullRequest?: (actor: AgentActor, query: GithubPullRequestQuery) => Promise<{ pullRequest: GithubPullRequest | null }>
  isInteractiveBusy?: (userId: string, workspaceId: SuperWorkspaceId) => boolean
  /** Notifies active room feedback subscribers after durable background follow-up state settles. */
  onRoomChanged?: (userId: string, workspaceId: SuperWorkspaceId, sourceMessageId?: string) => void
  now?: () => Date
  retryBaseMs?: number
  retryMaxMs?: number
  historyPageSize?: number
  historyMaxPages?: number
  /** Idle duration without new journal events before a running ordinary Worker triggers quiet recheck / stall alert (default 10m). */
  stallThresholdMs?: number
  /** Periodic sweep interval for silently stalled ordinary Workers (default 60s; 0 disables background timer). */
  stallCheckIntervalMs?: number
}

export type PendingFollowUpRequest = SuperWorkerRequest & {
  ticketId: string
  sourceKind?: FollowUpSourceKind
  sourceId?: string
  sourceTitle?: string
}

export interface FollowUpProcessorContext {
  deps: FollowUpServiceDeps
  metrics: FollowUpMetricsSnapshot
  now: () => Date
  nowIso: () => string
  bump: (map: Record<string, number>, key: string) => void
  isAuthorized: (userId: string) => boolean
  isTakeoverActive: (userId: string) => boolean
  isStopped?: () => boolean
  resolveSessionWorkspace: (userId: string, snapshot: AgentSnapshot) => Promise<string | undefined>
  syncScheduleSessionRequests?: (sessionId: string) => Promise<void>
  waitForTakeoverSync?: () => Promise<void>
  lastSessionActivityMs?: (sessionId: string) => number | undefined
  authVersion: (userId: string) => number
  runBoundedTriage: <T>(userId: string, workspaceId: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>
  pendingRequests: Map<string, PendingFollowUpRequest[]>
}
