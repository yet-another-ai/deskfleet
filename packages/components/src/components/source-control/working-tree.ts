import type { GitChangeKind, GitFileChange } from "@deskfleet/protocol/git"

export type GitWriteActivity = "stage" | "commit" | "push" | "fetch" | "pull" | "discard" | "abort"

export type WorkingTreeGroups = Record<Exclude<GitChangeKind, "branch"> | "conflicted", GitFileChange[]>

export function groupWorkingTreeChanges(changes: readonly GitFileChange[]): WorkingTreeGroups {
  const groups: WorkingTreeGroups = { conflicted: [], staged: [], unstaged: [], untracked: [] }
  for (const change of changes) {
    const kind = change.status === "conflicted" ? "conflicted" : change.kind
    if (kind !== "branch") groups[kind].push(change)
  }
  return groups
}
