import type { LineCommentSelection } from "../../services/composer-attachments.ts"
import type { CommentThread, CreateCommentThreadInput } from "../../services/inline-comments.ts"
import { normalizeLineSelection } from "../../composables/useInlineComments.ts"
import type { GitFileDiff } from "@deskfleet/protocol/git"

export interface GitDiffLine {
  text: string
  kind: "meta" | "hunk" | "context" | "added" | "deleted"
  before?: number
  after?: number
}

export type GitDiffLineSelection = LineCommentSelection

/** Whether a parsed diff line can be selected for an inline comment. */
export function isCommentableDiffLine(line: GitDiffLine | undefined): boolean {
  return Boolean(line && line.kind !== "meta" && line.kind !== "hunk")
}

/** Normalize an anchor/focus selection range onto commentable diff lines. */
export function normalizeDiffSelection(lines: readonly GitDiffLine[], anchorIndex: number, focusIndex: number): GitDiffLineSelection | null {
  return normalizeLineSelection(lines.length, anchorIndex, focusIndex, index => isCommentableDiffLine(lines[index]))
}

/** Format a line range label such as `L10` or `L10-L15` for selected diff lines. */
export function formatDiffSelectionLabel(lines: readonly GitDiffLine[], selection: GitDiffLineSelection): string {
  const picked = lines.slice(selection.startIndex, selection.endIndex + 1).filter(isCommentableDiffLine)
  const first = picked[0]?.after ?? picked[0]?.before
  const last = picked.at(-1)?.after ?? picked.at(-1)?.before
  return first === undefined || last === undefined ? "" : first === last ? `L${first}` : `L${first}-L${last}`
}

export const diffCommentTargetKey = (diff: Pick<GitFileDiff, "repositoryId" | "path" | "kind">) =>
  `git-diff:${encodeURIComponent(diff.repositoryId)}:${diff.kind}:${diff.path}`

const METADATA_LINE = /^(?:old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files )/u

/**
 * Prepare a Git patch for the diff renderer: drop raw `diff --git`, index, and
 * file header lines while keeping hunks and user-relevant metadata.
 */
export function prepareGitDiff(patch: string | undefined): { patch: string; metadata: string[] } {
  if (!patch) return { patch: "", metadata: [] }
  const source = patch.split("\n")
  const firstHunk = source.findIndex(line => line.startsWith("@@ "))
  const header = firstHunk < 0 ? source : source.slice(0, firstHunk)
  const metadata = header.filter(line => METADATA_LINE.test(line))
  if (source.includes("\\ No newline at end of file")) metadata.push("\\ No newline at end of file")
  if (firstHunk < 0) return { patch: "", metadata }
  return { patch: `--- a/file\n+++ b/file\n${source.slice(firstHunk).join("\n")}`, metadata }
}

/** Map old/new line numbers from a patch to their selectable unified line index. */
export function indexDiffLines(lines: readonly GitDiffLine[]): { old: Map<number, number>; new: Map<number, number> } {
  const old = new Map<number, number>()
  const next = new Map<number, number>()
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (!isCommentableDiffLine(line)) continue
    if (line.before !== undefined) old.set(line.before, index)
    if (line.after !== undefined) next.set(line.after, index)
  }
  return { old, new: next }
}

/** Build an inline comment thread input for selected diff lines. */
export function buildDiffThreadInput(
  diff: Pick<GitFileDiff, "sessionId" | "repositoryId" | "path" | "kind">,
  lines: readonly GitDiffLine[],
  selection: GitDiffLineSelection,
): CreateCommentThreadInput {
  const selected = lines.slice(selection.startIndex, selection.endIndex + 1).filter(isCommentableDiffLine)
  const range = formatDiffSelectionLabel(lines, selection)
  const label = range ? `${diff.path} · ${range}` : diff.path
  const quote = [`@@ ${diff.path} (${diff.kind}${range ? `, ${range}` : ""}) @@`, ...selected.map(line => line.text)].join("\n")
  return {
    sessionId: diff.sessionId,
    label,
    uri: `deskfleet://git-diff/${encodeURIComponent(diff.repositoryId)}/${encodeURIComponent(label)}`,
    quote,
    anchor: {
      kind: "lines",
      targetKey: diffCommentTargetKey(diff),
      origin: { kind: "git-diff", repositoryId: diff.repositoryId, path: diff.path, changeKind: diff.kind },
      startIndex: selection.startIndex,
      endIndex: selection.endIndex,
    },
  }
}

/** Line indices covered by active (non-resolved) comment threads for this diff. */
export function selectedDiffThreadIndices(
  threads: readonly CommentThread[],
  diff: Pick<GitFileDiff, "repositoryId" | "path" | "kind">,
  lineCount: number,
): Set<number> {
  const targetKey = diffCommentTargetKey(diff)
  const indices = new Set<number>()
  for (const thread of threads) {
    if (thread.status === "resolved" || thread.anchor.kind !== "lines" || thread.anchor.targetKey !== targetKey) continue
    for (let index = Math.max(0, thread.anchor.startIndex); index <= Math.min(lineCount - 1, thread.anchor.endIndex); index++) indices.add(index)
  }
  return indices
}

/** Anchor the inline comment widget after the last selected diff line. */
export function diffLineWidgetAnchor(lines: readonly GitDiffLine[], endIndex: number): { side: "old" | "new"; lineNumber: number } | null {
  for (let index = Math.min(endIndex, lines.length - 1); index >= 0; index--) {
    const line = lines[index]
    if (!line || !isCommentableDiffLine(line)) continue
    if (line.after !== undefined) return { side: "new", lineNumber: line.after }
    if (line.before !== undefined) return { side: "old", lineNumber: line.before }
  }
  return null
}

/** Find an existing lines thread for a selection, including saved comments (not only empty drafts). */
export function findDiffThreadForSelection(
  threads: readonly CommentThread[],
  selection: GitDiffLineSelection,
): CommentThread | undefined {
  const lineThreads = threads.filter(thread => thread.anchor.kind === "lines")
  const exact = lineThreads.find(thread =>
    thread.anchor.kind === "lines"
    && thread.anchor.startIndex === selection.startIndex
    && thread.anchor.endIndex === selection.endIndex,
  )
  if (exact) return exact
  if (selection.startIndex !== selection.endIndex) return undefined
  return lineThreads.find(thread =>
    thread.anchor.kind === "lines"
    && selection.startIndex >= thread.anchor.startIndex
    && selection.startIndex <= thread.anchor.endIndex,
  )
}

/** Group visible diff threads into DiffView extendData keyed by old/new line numbers. */
export function buildDiffThreadExtendData(
  threads: readonly CommentThread[],
  lines: readonly GitDiffLine[],
): { oldFile?: Record<string, { data: { threads: CommentThread[] } }>; newFile?: Record<string, { data: { threads: CommentThread[] } }> } {
  const oldFile: Record<string, { data: { threads: CommentThread[] } }> = {}
  const newFile: Record<string, { data: { threads: CommentThread[] } }> = {}
  for (const thread of threads) {
    if (thread.anchor.kind !== "lines") continue
    const anchor = diffLineWidgetAnchor(lines, thread.anchor.endIndex)
    if (!anchor) continue
    const bucket = anchor.side === "old" ? oldFile : newFile
    const key = String(anchor.lineNumber)
    const existing = bucket[key]
    if (existing) existing.data.threads.push(thread)
    else bucket[key] = { data: { threads: [thread] } }
  }
  return {
    ...(Object.keys(oldFile).length ? { oldFile } : {}),
    ...(Object.keys(newFile).length ? { newFile } : {}),
  }
}

/** Assign old and new line numbers for a unified diff patch. */
export function parseGitDiffLines(patch: string | undefined): GitDiffLine[] {
  if (!patch) return []
  const result: GitDiffLine[] = []
  let before = 0
  let after = 0
  let beforeLeft = 0
  let afterLeft = 0
  const source = patch.split("\n")
  if (source.at(-1) === "") source.pop()
  for (const text of source) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text)
    if (hunk) {
      before = Number(hunk[1])
      after = Number(hunk[3])
      beforeLeft = Number(hunk[2] ?? 1)
      afterLeft = Number(hunk[4] ?? 1)
      result.push({ text, kind: "hunk" })
    } else if (beforeLeft > 0 && text.startsWith("-")) {
      result.push({ text, kind: "deleted", before: before++ })
      beforeLeft--
    } else if (afterLeft > 0 && text.startsWith("+")) {
      result.push({ text, kind: "added", after: after++ })
      afterLeft--
    } else if (beforeLeft > 0 && afterLeft > 0 && text.startsWith(" ")) {
      result.push({ text, kind: "context", before: before++, after: after++ })
      beforeLeft--
      afterLeft--
    } else result.push({ text, kind: "meta" })
  }
  return result
}
