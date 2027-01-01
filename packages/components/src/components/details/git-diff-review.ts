import type { FileResourceRequest, FileTarget } from "@deskfleet/client/files"
import type { GitFileChange, GitFileDiff } from "@deskfleet/protocol/git"

export const DIFF_STAT_BLOCKS = 5
// Even with syntax prepared off-thread, mounting hundreds of interactive
// rows or cloning tens of thousands of context rows can stall navigation.
export const LARGE_DIFF_LINES = 120
const MAX_AUTO_CONTEXT_LINES = 10_000

export type GitDiffCollapseReason = "large" | "generated" | "deleted"
export type DiffStatBlock = "addition" | "deletion" | "neutral"
export interface GitChangesSummary { files: number; additions: number; deletions: number }

const LOCKFILES = new Set([
  "bun.lock", "bun.lockb", "cargo.lock", "composer.lock", "flake.lock", "gemfile.lock", "go.sum",
  "npm-shrinkwrap.json", "package-lock.json", "pipfile.lock", "pnpm-lock.yaml", "poetry.lock", "yarn.lock",
])
const GENERATED_SEGMENTS = new Set(["build", "coverage", "dist", "generated", "node_modules", "out"])
const GENERATED_SUFFIX = /(?:\.min\.(?:js|css)|\.map|\.snap|\.generated\.[^/]+)$/iu

function isGeneratedPath(path: string): boolean {
  const segments = path.toLowerCase().split("/")
  const name = segments.pop() ?? ""
  return LOCKFILES.has(name) || GENERATED_SUFFIX.test(name) || segments.some(segment => GENERATED_SEGMENTS.has(segment))
}

export interface DiffCollapseCandidate {
  status: string
  path?: string
  additions?: number | null
  deletions?: number | null
}

/** Files whose diffs stay collapsed behind an explicit Load diff prompt. */
export function diffCollapseReason(change: DiffCollapseCandidate): GitDiffCollapseReason | undefined {
  if (change.status === "deleted") return "deleted"
  if (change.path && isGeneratedPath(change.path)) return "generated"
  const lines = (change.additions ?? 0) + (change.deletions ?? 0)
  return lines > LARGE_DIFF_LINES ? "large" : undefined
}

function exceedsLines(text: string | undefined, limit: number): boolean {
  if (!text || text.length <= limit) return false
  let offset = 0
  for (let i = 0; i < limit; i++) {
    const end = text.indexOf("\n", offset)
    if (end < 0) return false
    offset = end + 1
  }
  return offset < text.length
}

/** Numstat omits hunk context and unchanged file contents. */
export function largeDiffPayload(diff: GitFileDiff): boolean {
  return !diff.binary && (diff.truncated || exceedsLines(diff.patch, LARGE_DIFF_LINES + 10)
    || exceedsLines(diff.oldContent, MAX_AUTO_CONTEXT_LINES)
    || exceedsLines(diff.newContent, MAX_AUTO_CONTEXT_LINES))
}

/** Split the five review blocks between additions and deletions. */
export function diffStatBlocks(additions: number | null, deletions: number | null): DiffStatBlock[] {
  const added = Math.max(0, additions ?? 0)
  const removed = Math.max(0, deletions ?? 0)
  const total = added + removed
  if (total === 0) return Array<DiffStatBlock>(DIFF_STAT_BLOCKS).fill("neutral")
  let addCount = Math.round((added / total) * DIFF_STAT_BLOCKS)
  if (added > 0 && addCount === 0) addCount = 1
  if (removed > 0 && addCount === DIFF_STAT_BLOCKS) addCount = DIFF_STAT_BLOCKS - 1
  if (added === 0) addCount = 0
  if (removed === 0) addCount = DIFF_STAT_BLOCKS
  const blocks: DiffStatBlock[] = []
  for (let index = 0; index < DIFF_STAT_BLOCKS; index++) blocks.push(index < addCount ? "addition" : "deletion")
  return blocks
}

/** Reviewed state resets when the file's change summary changes. */
export function gitChangeFingerprint(change: GitFileChange): string {
  return [change.status, change.additions ?? "", change.deletions ?? "", change.previousPath ?? ""].join("\0")
}

/** Build the resource request for opening a changed file in Preview. */
export function gitFileResourceRequest(params: {
  repositoryRoot: string
  change: Pick<GitFileChange, "path">
  sessionId: string
  target: FileTarget
}): FileResourceRequest {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/iu.test(params.repositoryRoot)
  const separator = windows ? "\\" : "/"
  const rootSource = windows ? params.repositoryRoot.replaceAll("/", "\\") : params.repositoryRoot
  const root = rootSource.replace(/[\\/]+$/u, "")
  const drive = windows ? (/^[a-z]:/iu.exec(root)?.[0] ?? "") : ""
  const encodeSegments = (value: string) => value.split(separator).map(encodeURIComponent).join(separator)
  const encodedRoot = `${drive}${encodeSegments(root.slice(drive.length))}`
  const relative = params.change.path.split("/").join(separator)
  return { target: params.target, sessionId: params.sessionId, uri: `${encodedRoot}${separator}${encodeSegments(relative)}` }
}
