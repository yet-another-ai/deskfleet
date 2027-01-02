/** Live Git inspection is transient and scoped to a Session's captured directories. */
export type GitChangesMode = "base" | "uncommitted"
export type GitChangeKind = "branch" | "staged" | "unstaged" | "untracked"
export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted" | "typeChanged"
export type GitOperationState = "merge" | "rebase" | "cherry-pick" | "revert"
export type GitLogScope = "head" | "all"
export type GitCommitRefKind = "head" | "local" | "remote" | "tag"

export const GIT_WORKSPACE_UNTRUSTED_CODE = "GIT_WORKSPACE_UNTRUSTED"
export const GIT_CONFLICTS_UNRESOLVED_CODE = "GIT_CONFLICTS_UNRESOLVED"

export interface GitFileChange {
  path: string
  previousPath?: string
  kind: GitChangeKind
  status: GitFileStatus
  /** Null for binary files or unavailable counts. */
  additions: number | null
  deletions: number | null
}

export interface GitRepositoryStatus {
  id: string
  root: string
  branch: string | null
  head: string | null
  /** Upstream tracking branch (e.g. `origin/main`), null when none is configured. */
  upstream?: string | null
  /** Local commits ahead of upstream. */
  ahead?: number
  /** Remote commits behind upstream. */
  behind?: number
  /** Active multi-step Git operation in progress, if any. */
  operationState?: GitOperationState | null
  /** Resolved base branch when inspecting in `base` mode; null when unavailable. */
  baseBranch?: string | null
  /** Whether local Git hooks are trusted for this checkout root. */
  hooksTrusted?: boolean
  changes: GitFileChange[]
  /** True when `changes` is empty or truncated due to a status failure or entry limit. */
  changesIncomplete?: boolean
  error?: string
}

export interface GitStatusSnapshot {
  sessionId: string
  /** Whether the Session's owning Workspace trusts local Git hooks on this machine. */
  workspaceTrusted?: boolean
  repositories: GitRepositoryStatus[]
  /** Multiple bindings may refer to one checkout. Null means a non-Git directory. */
  directories: { path: string; repositoryId: string | null; error?: string }[]
}

export interface GitBranchesSnapshot {
  workspaceId: string
  currentBranch: string | null
  branches: string[]
}

/** Pinned commits correspond to the Workspace's ordered directory bindings. */
export interface GitPreparedRevision { path: string; revision: string }

export interface GitPreparationSnapshot {
  workspaceId: string
  context: "worktree" | "directory"
  status: "ready" | "confirmation_required" | "cleanup_required"
  repositories: { root: string; branch: string; changes: string[]; untrackedToDelete?: string[] }[]
  confirmationToken?: string
  baseRevisions?: GitPreparedRevision[]
}

export type GitPreparationTimeout =
  | { status: "preparation_timeout" }
  | { status: "remote_timeout"; root: string; remote: string; operation: "ls-remote" | "fetch" }

export type GitPreparationResult = GitPreparationSnapshot | GitPreparationTimeout

export interface GitChangedNotification {
  sessionId: string
  subscriptionId: string
  error?: string
}

export interface GitDiffRequest {
  sessionId: string
  repositoryId: string
  path: string
  kind: GitChangeKind
  mode?: GitChangesMode
  /** Ignore whitespace-only changes, matching `git diff -w`. */
  ignoreWhitespace?: boolean
  /** Include before/after text for hunk context expansion. */
  includeContext?: boolean
}

export interface GitFileDiff extends GitDiffRequest {
  patch: string
  binary: boolean
  truncated: boolean
  /** Before-side file text when `includeContext` is true and the file is text. */
  oldContent?: string
  /** After-side file text when `includeContext` is true and the file is text. */
  newContent?: string
  /** True when file context was requested but exceeded the context read limit. */
  contextTruncated?: boolean
}

/** Commit intents also pin the operation, which can change without moving HEAD. */
export type GitCheckout = Pick<GitRepositoryStatus, "branch" | "head" | "operationState">

interface GitWriteRequest {
  sessionId: string
  repositoryId: string
  expectedCheckout?: GitCheckout
}

export interface GitStageRequest extends GitWriteRequest {
  paths?: string[]
  all?: boolean
}

export type GitUnstageRequest = GitStageRequest

export interface GitCommitRequest extends GitWriteRequest {
  message: string
  amend?: boolean
}

export interface GitCommitResult {
  /** Null if the commit succeeded but Git could not read back its ID. */
  oid: string | null
  summary: string
  output?: string
}

export interface GitPushRequest extends GitWriteRequest {
  remote?: string
  branch?: string
  setUpstream?: boolean
}

export interface GitPushResult {
  remote: string
  branch: string
  output?: string
}

export interface GitFetchRequest extends GitWriteRequest {
  remote?: string
}

export interface GitFetchResult {
  remote: string
  output?: string
}

export interface GitPullRequest extends GitWriteRequest {
  remote?: string
}

export interface GitPullResult {
  remote: string
  branch: string
  head: string
  output?: string
}

export interface GitDiscardRequest extends GitWriteRequest {
  path: string
  kind: "unstaged" | "untracked"
}

export type GitAbortRequest = GitWriteRequest

export interface GitAbortResult {
  operation: GitOperationState
  output?: string
}

export interface GitCommitRef {
  kind: GitCommitRefKind
  name: string
}

export interface GitCommitNode {
  oid: string
  parents: string[]
  authorName: string
  authorEmail: string
  /** Unix timestamp in seconds. */
  authoredAt: number
  subject: string
  refs: GitCommitRef[]
}

export interface GitLogRequest {
  sessionId: string
  repositoryId: string
  limit?: number
  skip?: number
  scope?: GitLogScope
}

export interface GitLogResult {
  repositoryId: string
  scope: GitLogScope
  head: string | null
  commits: GitCommitNode[]
  hasMore: boolean
}

export interface GitCommitFileChange {
  path: string
  previousPath?: string
  status: GitFileStatus
  additions: number | null
  deletions: number | null
}

export interface GitCommitDetailRequest {
  sessionId: string
  repositoryId: string
  oid: string
}

export interface GitCommitDetail {
  repositoryId: string
  oid: string
  parents: string[]
  authorName: string
  authorEmail: string
  authoredAt: number
  subject: string
  body: string
  files: GitCommitFileChange[]
}

export interface GitCommitFileDiffRequest {
  sessionId: string
  repositoryId: string
  oid: string
  path: string
  previousPath?: string
  ignoreWhitespace?: boolean
}

export interface GitCommitFileDiff {
  repositoryId: string
  oid: string
  path: string
  patch: string
  binary: boolean
  truncated: boolean
}
