import { lstat, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, sep } from "node:path"
import { validateRemovableArtifacts } from "@deskfleet/protocol/worktree-preferences"
import { checkIgnoredPaths, gitText } from "../git/client.ts"

const remove = (() => {
  if (process.versions.electron) {
    try {
      const original = createRequire(import.meta.url)("original-fs") as { promises?: { rm?: typeof rm } }
      if (typeof original.promises?.rm === "function") return original.promises.rm
    } catch { /* Non-Electron hosts use node:fs/promises. */ }
  }
  return rm
})()

export type ArtifactCleanupSkipReason = "missing" | "symlink" | "escapes-worktree" | "tracked-changes" | "not-ignored"
export interface WorktreeArtifactCleanupResult {
  removed: string[]
  skipped: Array<{ path: string; reason: ArtifactCleanupSkipReason }>
  failed: Array<{ path: string; error: string }>
}
export interface CleanupWorktreeArtifactsOptions {
  gitStatusPorcelain?: (worktreeReal: string) => Promise<string>
  /** Return true when the resolved absolute artifact path is Git-ignored. */
  isPathIgnored?: (worktreeReal: string, absolutePath: string) => Promise<boolean>
  /** Return true when any tracked file exists at or under the artifact path. */
  hasTrackedFiles?: (worktreeReal: string, artifactPath: string) => Promise<boolean>
}

const norm = (value: string) => {
  const posix = value.replaceAll("\\", "/")
  return process.platform === "win32" || process.platform === "darwin" ? posix.toLowerCase() : posix
}

export interface PorcelainStatusPaths {
  trackedChanges: string[]
  untracked: string[]
  ignored: string[]
}

/** Parse `git status --porcelain=v1 -z` including untracked (`??`) and ignored (`!!`) entries. */
export function parsePorcelainStatusPaths(porcelainZ: string): PorcelainStatusPaths {
  const tokens = porcelainZ.split("\0")
  const trackedChanges: string[] = []
  const untracked: string[] = []
  const ignored: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const code = token.slice(0, 2)
    const path = token.slice(3).replaceAll("\\", "/")
    if (!path) continue
    if (code === "!!") {
      ignored.push(path)
      continue
    }
    if (code === "??") {
      untracked.push(path)
      continue
    }
    trackedChanges.push(path)
    if (/[RC]/u.test(code)) {
      const orig = tokens[++i]?.replaceAll("\\", "/")
      if (orig) trackedChanges.push(orig)
    }
  }
  return { trackedChanges, untracked, ignored }
}

export function parseTrackedChangedPaths(porcelainZ: string): string[] {
  return parsePorcelainStatusPaths(porcelainZ).trackedChanges
}

function pathOverlaps(candidate: string, target: string): boolean {
  return candidate === target || candidate.startsWith(`${target}/`) || target.startsWith(`${candidate}/`)
}

async function resolveSafeTarget(worktreeReal: string, artifactPath: string): Promise<string | Exclude<ArtifactCleanupSkipReason, "tracked-changes" | "not-ignored">> {
  let current = worktreeReal
  for (const segment of artifactPath.split("/")) {
    current = join(current, segment)
    const info = await lstat(current).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e)))
    if (!info) return "missing"
    if (info.isSymbolicLink()) return "symlink"
  }
  const targetReal = await realpath(current).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)))
  if (!targetReal) return "missing"
  const rel = relative(worktreeReal, targetReal)
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? targetReal : "escapes-worktree"
}

async function pathIsIgnored(worktreeReal: string, absolutePath: string): Promise<boolean> {
  const ignored = await checkIgnoredPaths(worktreeReal, [absolutePath])
  return ignored.has(absolutePath)
}

function canUseIcasePathspec(artifactPath: string): boolean {
  // Removable artifacts already forbid globs; also require no pathspec magic for :(icase).
  return !artifactPath.includes(":")
}

/** Build `git ls-files` argv for the tracked-file probe (exported for tests). */
export function trackedFilesLsFilesArgs(
  artifactPath: string,
  platform: NodeJS.Platform = process.platform,
): { args: string[], literalPaths: boolean } {
  const caseInsensitive = platform === "win32" || platform === "darwin"
  if (caseInsensitive && canUseIcasePathspec(artifactPath)) {
    // icase + literal: fold case without treating [], *, ? as globs (realpath
    // spelling can introduce brackets that validated config paths forbid).
    // A bare pathspec still lists tracked files under that directory prefix.
    return {
      args: ["ls-files", "-z", "--", `:(icase,literal)${artifactPath}`],
      literalPaths: false,
    }
  }
  return { args: ["ls-files", "-z", "--", artifactPath], literalPaths: true }
}

/** True when the index still tracks any path at or under the artifact (clean or dirty). */
async function pathHasTrackedFiles(worktreeReal: string, artifactPath: string): Promise<boolean> {
  // Small buffer: we only need existence. Overflow is treated as tracked presence by the caller.
  const { args, literalPaths } = trackedFilesLsFilesArgs(artifactPath)
  const listed = await gitText(worktreeReal, args, { literalPaths, maxBuffer: 64 * 1024 })
  return listed.split("\0").some(entry => entry.length > 0)
}

function isTrackedProbeOverflow(error: unknown): boolean {
  const err = error as { code?: string | number; gitCommandOutput?: boolean }
  return err.gitCommandOutput === true && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
}

/**
 * Remove only listed build artifacts that Git reports as ignored.
 * Authorization requires an explicit removableArtifacts entry, Git-ignore consent,
 * and zero tracked / non-ignored untracked entries underneath.
 */
export async function cleanupWorktreeArtifacts(
  worktreePath: string,
  removableArtifacts: readonly string[],
  options: CleanupWorktreeArtifactsOptions = {},
): Promise<WorktreeArtifactCleanupResult> {
  const validated = validateRemovableArtifacts(removableArtifacts)
  const result: WorktreeArtifactCleanupResult = { removed: [], skipped: [], failed: [] }
  if (validated.length === 0) return result

  const worktreeReal = await realpath(worktreePath).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)))
  if (!worktreeReal) return result

  // gitText fails closed on non-zero status; never treat a failed status as an empty tree.
  const porcelain = options.gitStatusPorcelain
    ? await options.gitStatusPorcelain(worktreeReal)
    : await gitText(worktreeReal, [
      "status", "--porcelain=v1", "-z",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none",
    ])
  const status = parsePorcelainStatusPaths(porcelain)
  const tracked = status.trackedChanges.map(norm)
  const untracked = status.untracked.map(norm)
  const isIgnored = options.isPathIgnored ?? pathIsIgnored
  const hasTracked = options.hasTrackedFiles ?? pathHasTrackedFiles

  for (const artifactPath of validated) {
    const target = norm(artifactPath)
    if (tracked.some(c => pathOverlaps(c, target))) {
      result.skipped.push({ path: artifactPath, reason: "tracked-changes" })
      continue
    }
    const resolved = await resolveSafeTarget(worktreeReal, artifactPath)
    if (resolved === "missing" || resolved === "symlink" || resolved === "escapes-worktree") {
      result.skipped.push({ path: artifactPath, reason: resolved })
      continue
    }
    if (untracked.some(c => pathOverlaps(c, target))) {
      result.skipped.push({ path: artifactPath, reason: "not-ignored" })
      continue
    }
    // Prefer the on-disk spelling; pathHasTrackedFiles case-folds on win/darwin.
    const repoRelative = relative(worktreeReal, resolved).replaceAll("\\", "/")
    // checkIgnoredPaths is --no-index; reject any indexed path underneath as well.
    let trackedPresent: boolean
    try {
      trackedPresent = await hasTracked(worktreeReal, repoRelative)
    } catch (error) {
      if (!isTrackedProbeOverflow(error)) throw error
      trackedPresent = true
    }
    if (trackedPresent) {
      result.skipped.push({ path: artifactPath, reason: "not-ignored" })
      continue
    }
    if (!(await isIgnored(worktreeReal, resolved))) {
      result.skipped.push({ path: artifactPath, reason: "not-ignored" })
      continue
    }
    try {
      await remove(resolved, { recursive: true, force: true })
      result.removed.push(artifactPath)
    } catch (error) {
      result.failed.push({ path: artifactPath, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}
