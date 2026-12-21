/** Live Git inspection is transient and scoped to a Session's captured directories. */
export type GitChangesMode = "base" | "uncommitted"
export type GitChangeKind = "branch" | "staged" | "unstaged" | "untracked"
export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted" | "typeChanged"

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
  /** Resolved base branch when inspecting in `base` mode; null when unavailable. */
  baseBranch?: string | null
  changes: GitFileChange[]
  error?: string
}

export interface GitStatusSnapshot {
  sessionId: string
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
