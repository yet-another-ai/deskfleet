import { countLines, type ComposerAttachment, type LineCommentSelection } from "../../services/composer-attachments.ts"
import { normalizeLineSelection, selectedCommentLineIndices, syncLineCommentAttachments } from "../../composables/useInlineComments.ts"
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

export const diffCommentTargetKey = (diff: Pick<GitFileDiff, "path" | "kind">) => `git-diff:${diff.kind}:${diff.path}`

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

/** Build a composer attachment for selected diff lines. */
export function createDiffAttachment(
  diff: Pick<GitFileDiff, "path" | "kind"> & Partial<Pick<GitFileDiff, "repositoryId">>,
  lines: readonly GitDiffLine[],
  selection: GitDiffLineSelection,
  id: string = crypto.randomUUID(),
): Extract<ComposerAttachment, { kind: "pasted_text" }> {
  const selected = lines.slice(selection.startIndex, selection.endIndex + 1).filter(isCommentableDiffLine)
  const range = formatDiffSelectionLabel(lines, selection)
  const label = range ? `${diff.path} · ${range}` : diff.path
  const text = [`@@ ${diff.path} (${diff.kind}${range ? `, ${range}` : ""}) @@`, ...selected.map(line => line.text)].join("\n")
  return {
    id,
    kind: "pasted_text",
    label,
    uri: `deskfleet://git-diff/${encodeURIComponent(label)}`,
    text,
    lines: countLines(text),
    comment: {
      kind: "lines",
      targetKey: diffCommentTargetKey(diff),
      ...(diff.repositoryId && { origin: { kind: "git-diff" as const, repositoryId: diff.repositoryId, path: diff.path, changeKind: diff.kind } }),
      startIndex: selection.startIndex,
      endIndex: selection.endIndex,
    },
  }
}

/** Collect all line indices already attached for `(diff.path, diff.kind)`. */
export function selectedDiffLineIndices(
  current: readonly ComposerAttachment[],
  diff: Pick<GitFileDiff, "path" | "kind">,
  lines: readonly GitDiffLine[],
): Set<number> {
  return selectedCommentLineIndices(current, diffCommentTargetKey(diff), lines.length)
}

/** Sync composer attachments for `(diff.path, diff.kind)` to match contiguous ranges in `indices`. */
export function syncDiffAttachments(
  current: readonly ComposerAttachment[],
  diff: Pick<GitFileDiff, "path" | "kind"> & Partial<Pick<GitFileDiff, "repositoryId">>,
  lines: readonly GitDiffLine[],
  indices: Iterable<number>,
): ComposerAttachment[] {
  return syncLineCommentAttachments({
    current,
    targetKey: diffCommentTargetKey(diff),
    lineCount: lines.length,
    indices,
    isCommentable: index => isCommentableDiffLine(lines[index]),
    buildAttachment: (selection, id) => createDiffAttachment(diff, lines, selection, id),
  })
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
