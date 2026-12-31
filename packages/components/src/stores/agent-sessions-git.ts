import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import type {
  GitAbortRequest,
  GitChangedNotification,
  GitChangesMode,
  GitCommitDetailRequest,
  GitCommitFileDiffRequest,
  GitCommitRequest,
  GitDiffRequest,
  GitDiscardRequest,
  GitFetchRequest,
  GitLogRequest,
  GitPullRequest,
  GitPushRequest,
  GitStageRequest,
  GitUnstageRequest,
} from "@deskfleet/protocol/git"
import type { AgentCall } from "./agent-sessions-shared.ts"

interface AgentSessionGitOptions {
  call: AgentCall
  connectionGeneration(): number
  /** Whether a subscription made on `generation` can still be released on the current channel. */
  canUnsubscribe(generation: number): boolean
  /** Sends the release on the current channel without reconnecting. */
  unsubscribe(subscriptionId: string): Promise<unknown>
}

/** Git reads, writes, and change subscriptions scoped to the store's Agent connection. */
export function useAgentSessionGit({ call, connectionGeneration, canUnsubscribe, unsubscribe }: AgentSessionGitOptions) {
  const gitSubscriptions = new Map<string, { sessionId: string; listener(error?: string): void }>()
  const gitBranches = (workspaceId: string) => call("_deskfleet/git/branches", { workspaceId })
  const prepareGit = (workspaceId: string, context: AgentSessionContext, confirmationToken?: string) => call("_deskfleet/git/prepare", { workspaceId, context, ...(confirmationToken ? { confirmationToken } : {}) })
  const gitStatus = (sessionId: string, force = false, mode?: GitChangesMode) => call("_deskfleet/git/status", { sessionId, ...(force ? { force } : {}), ...(mode ? { mode } : {}) })
  const gitDiff = (request: GitDiffRequest) => call("_deskfleet/git/diff", request)
  const gitStage = (request: GitStageRequest) => call("_deskfleet/git/stage", request)
  const gitUnstage = (request: GitUnstageRequest) => call("_deskfleet/git/unstage", request)
  const gitCommit = (request: GitCommitRequest) => call("_deskfleet/git/commit", request)
  const gitPush = (request: GitPushRequest) => call("_deskfleet/git/push", request)
  const gitFetch = (request: GitFetchRequest) => call("_deskfleet/git/fetch", request)
  const gitPull = (request: GitPullRequest) => call("_deskfleet/git/pull", request)
  const gitDiscard = (request: GitDiscardRequest) => call("_deskfleet/git/discard", request)
  const gitAbort = (request: GitAbortRequest) => call("_deskfleet/git/abort", request)
  const gitLog = (request: GitLogRequest) => call("_deskfleet/git/log", request)
  const gitCommitDetail = (request: GitCommitDetailRequest) => call("_deskfleet/git/commit-detail", request)
  const gitCommitDiff = (request: GitCommitFileDiffRequest) => call("_deskfleet/git/commit-diff", request)
  function gitChanged(change: GitChangedNotification): void {
    const subscription = gitSubscriptions.get(change.subscriptionId)
    if (subscription?.sessionId === change.sessionId) subscription.listener(change.error)
  }
  function clearGitSubscriptions(): void {
    gitSubscriptions.clear()
  }
  async function watchGit(sessionId: string, listener: (error?: string) => void): Promise<() => void> {
    const subscriptionId = crypto.randomUUID()
    const generation = connectionGeneration()
    const subscription = { sessionId, listener }
    gitSubscriptions.set(subscriptionId, subscription)
    const stop = () => {
      if (gitSubscriptions.get(subscriptionId) !== subscription) return
      gitSubscriptions.delete(subscriptionId)
      // A released view must never reconnect merely to remove an old subscription.
      if (canUnsubscribe(generation)) {
        void unsubscribe(subscriptionId).catch(() => {})
      }
    }
    try {
      await call("_deskfleet/git/subscribe", { sessionId, subscriptionId })
      return stop
    } catch (reason) {
      stop()
      throw reason
    }
  }
  return {
    gitBranches, prepareGit, gitStatus, gitDiff,
    gitStage, gitUnstage, gitCommit, gitPush,
    gitFetch, gitPull, gitDiscard, gitAbort,
    gitLog, gitCommitDetail, gitCommitDiff,
    watchGit, gitChanged, clearGitSubscriptions,
  }
}
