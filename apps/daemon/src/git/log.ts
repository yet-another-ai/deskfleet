import { isAbsolute, resolve } from "node:path"
import type {
  GitCommitDetail,
  GitCommitDetailRequest,
  GitCommitFileChange,
  GitCommitFileDiff,
  GitCommitFileDiffRequest,
  GitCommitNode,
  GitCommitRef,
  GitFileStatus,
  GitLogRequest,
  GitLogResult,
  GitLogScope,
} from "@deskfleet/protocol/git"
import { resolveCommitRevision } from "./client.ts"
import { executeGit } from "./execution.ts"
import { resolveDirectories, within } from "./inspection.ts"

const LOG_BYTES = 2 * 1024 * 1024
const PATCH_BYTES = 1024 * 1024
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const OID_PATTERN = /^[0-9a-f]{4,64}$/iu

const statuses: Record<string, GitFileStatus> = {
  M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", T: "typeChanged", U: "conflicted",
}
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--ignore-submodules=none"]

type CommandError = Error & { code?: string | number; stdout?: string; stderr?: string; gitCommandOutput?: boolean }

async function gitRead(root: string, args: string[], limit = LOG_BYTES, allowTruncation = false): Promise<{ text: string; truncated: boolean }> {
  try {
    const result = await executeGit(["-C", root, ...args], {
      optionalLocks: false, literalPaths: true, maxBuffer: limit, timeout: 15_000,
    })
    return { text: result.stdout, truncated: false }
  } catch (reason) {
    const error = reason as CommandError
    if (allowTruncation && error.gitCommandOutput && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.stdout) {
      return { text: error.stdout, truncated: true }
    }
    throw new Error(error.stderr?.trim() || (reason instanceof Error ? reason.message : String(reason)))
  }
}

function assertValidOid(oid: string): void {
  if (!OID_PATTERN.test(oid)) throw new Error("Invalid Git commit OID")
}

export function parseDecorations(raw: string): GitCommitRef[] {
  if (!raw.trim()) return []
  const refs: GitCommitRef[] = []
  for (const part of raw.split(", ")) {
    const item = part.trim()
    if (!item) continue
    if (item === "HEAD") {
      refs.push({ kind: "head", name: "HEAD" })
      continue
    }
    if (item.startsWith("HEAD -> ")) {
      refs.push({ kind: "head", name: "HEAD" })
      const target = item.slice("HEAD -> ".length)
      if (target.startsWith("refs/heads/")) {
        refs.push({ kind: "local", name: target.slice("refs/heads/".length) })
      } else if (target) {
        refs.push({ kind: "local", name: target })
      }
      continue
    }
    if (item.startsWith("tag: ")) {
      const target = item.slice("tag: ".length)
      refs.push({ kind: "tag", name: target.startsWith("refs/tags/") ? target.slice("refs/tags/".length) : target })
      continue
    }
    if (item.startsWith("refs/heads/")) {
      refs.push({ kind: "local", name: item.slice("refs/heads/".length) })
      continue
    }
    if (item.startsWith("refs/remotes/")) {
      const name = item.slice("refs/remotes/".length)
      if (!name.endsWith("/HEAD")) refs.push({ kind: "remote", name })
      continue
    }
    if (item.startsWith("refs/tags/")) {
      refs.push({ kind: "tag", name: item.slice("refs/tags/".length) })
    }
  }
  return refs
}

export function parseGitLogOutput(text: string): GitCommitNode[] {
  const records = text.split("\x1e")
  const commits: GitCommitNode[] = []
  for (const record of records) {
    const trimmed = record.replace(/^\r?\n/u, "")
    if (!trimmed) continue
    const [oid = "", parentsRaw = "", authorName = "", authorEmail = "", authoredAtRaw = "0", decorations = "", subject = ""] = trimmed.split("\0")
    if (!oid) continue
    const authoredAt = Number(authoredAtRaw)
    commits.push({
      oid,
      parents: parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [],
      authorName,
      authorEmail,
      authoredAt: Number.isFinite(authoredAt) ? authoredAt : 0,
      subject,
      refs: parseDecorations(decorations),
    })
  }
  return commits
}

function parseCommitNameStatus(text: string): GitCommitFileChange[] {
  const fields = text.split("\0")
  const files: GitCommitFileChange[] = []
  for (let index = 0; index < fields.length; index++) {
    const token = fields[index]
    const code = token?.[0]
    if (!code) continue
    const previousPath = code === "R" || code === "C" ? fields[++index] : undefined
    const path = fields[++index]
    if (path === undefined) break
    files.push({
      path,
      ...(previousPath ? { previousPath } : {}),
      status: statuses[code] ?? "modified",
      additions: null,
      deletions: null,
    })
  }
  return files
}

function parseCommitNumstat(text: string): Map<string, { additions: number | null; deletions: number | null }> {
  const fields = text.split("\0")
  const counts = new Map<string, { additions: number | null; deletions: number | null }>()
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (!field) continue
    const first = field.indexOf("\t")
    const second = field.indexOf("\t", first + 1)
    if (first < 0 || second < 0) continue
    let path = field.slice(second + 1)
    if (!path) {
      index++
      path = fields[++index] ?? ""
      if (!path) break
    }
    const added = field.slice(0, first)
    const deleted = field.slice(first + 1, second)
    counts.set(path, {
      additions: added === "-" ? null : Number(added),
      deletions: deleted === "-" ? null : Number(deleted),
    })
  }
  return counts
}

async function resolveRoot(repositoryId: string, sessionDirectories: string[]): Promise<string> {
  const { roots } = await resolveDirectories(sessionDirectories)
  const root = roots.get(repositoryId)
  if (!root) throw new Error("Repository does not belong to this Session")
  return root
}

export async function readGitLog(request: GitLogRequest, sessionDirectories: string[]): Promise<GitLogResult> {
  const root = await resolveRoot(request.repositoryId, sessionDirectories)
  const scope: GitLogScope = request.scope ?? "head"
  const limit = Math.min(MAX_LIMIT, Math.max(1, request.limit ?? DEFAULT_LIMIT))
  const skip = Math.max(0, request.skip ?? 0)
  const head = await resolveCommitRevision(root, "HEAD")
  if (!head && scope === "head") {
    return { repositoryId: request.repositoryId, scope, head: null, commits: [], hasMore: false }
  }
  const args = [
    "log",
    "--topo-order",
    "--decorate=full",
    `--max-count=${limit + 1}`,
    `--skip=${skip}`,
    "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%D%x00%s%x1e",
    ...(scope === "all" ? ["--all"] : ["HEAD"]),
  ]
  try {
    const output = await gitRead(root, args, LOG_BYTES)
    const parsed = parseGitLogOutput(output.text)
    const hasMore = parsed.length > limit
    return {
      repositoryId: request.repositoryId,
      scope,
      head,
      commits: hasMore ? parsed.slice(0, limit) : parsed,
      hasMore,
    }
  } catch (error) {
    if (!head) return { repositoryId: request.repositoryId, scope, head: null, commits: [], hasMore: false }
    throw error
  }
}

export async function readCommitDetail(request: GitCommitDetailRequest, sessionDirectories: string[]): Promise<GitCommitDetail> {
  assertValidOid(request.oid)
  const root = await resolveRoot(request.repositoryId, sessionDirectories)
  const [meta, nameStatus, numstat] = await Promise.all([
    gitRead(root, ["show", "-s", "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b", request.oid]),
    gitRead(root, ["show", "--format=", "-m", "--first-parent", "-M", "--name-status", "-z", request.oid]),
    gitRead(root, ["show", "--format=", "-m", "--first-parent", "-M", "--numstat", "-z", request.oid]),
  ])
  const [oid = request.oid, parentsRaw = "", authorName = "", authorEmail = "", authoredAtRaw = "0", subject = "", body = ""] = meta.text.split("\0")
  const files = parseCommitNameStatus(nameStatus.text)
  const counts = parseCommitNumstat(numstat.text)
  for (const file of files) Object.assign(file, counts.get(file.path))
  const authoredAt = Number(authoredAtRaw)
  return {
    repositoryId: request.repositoryId,
    oid,
    parents: parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [],
    authorName,
    authorEmail,
    authoredAt: Number.isFinite(authoredAt) ? authoredAt : 0,
    subject,
    body: body.replace(/\r?\n$/u, ""),
    files,
  }
}

export async function readCommitFileDiff(request: GitCommitFileDiffRequest, sessionDirectories: string[]): Promise<GitCommitFileDiff> {
  assertValidOid(request.oid)
  const root = await resolveRoot(request.repositoryId, sessionDirectories)
  const pathsToCheck = request.previousPath && request.previousPath !== request.path
    ? [request.path, request.previousPath]
    : [request.path]
  for (const filePath of pathsToCheck) {
    if (!filePath || filePath.includes("\0") || isAbsolute(filePath) || !within(root, resolve(root, filePath))) {
      throw new Error("Invalid Git file path")
    }
  }
  const args = [
    "show", "-p", "--format=", "-m", "--first-parent",
    ...diffOptions,
    "--unified=3", "--src-prefix=a/", "--dst-prefix=b/",
    ...(request.ignoreWhitespace ? ["-w"] : []),
    request.oid, "--", ...pathsToCheck,
  ]
  const output = await gitRead(root, args, PATCH_BYTES, true)
  return {
    repositoryId: request.repositoryId,
    oid: request.oid,
    path: request.path,
    patch: output.text,
    binary: /^Binary files .* differ$/mu.test(output.text),
    truncated: output.truncated,
  }
}
