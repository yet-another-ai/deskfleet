import { execFile } from "node:child_process"
import { lstat, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, sep } from "node:path"
import { promisify } from "node:util"
import { validateRemovableArtifacts } from "@deskfleet/protocol/worktree-preferences"

const execFileAsync = promisify(execFile)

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
  /** Return true when the repository-relative artifact path is Git-ignored. */
  isPathIgnored?: (worktreeReal: string, artifactPath: string) => Promise<boolean>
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

async function gitStdout(cwd: string, args: string[]): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    })
    return { stdout: stdout.replace(/\r?\n$/u, ""), code: 0 }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: number | string; stdout?: string }
    if (typeof err.code === "number") {
      return { stdout: typeof err.stdout === "string" ? err.stdout.replace(/\r?\n$/u, "") : "", code: err.code }
    }
    throw error
  }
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

/**
 * Remove only listed build artifacts that Git reports as ignored.
 * Authorization requires both an explicit removableArtifacts entry and Git-ignore
 * consent; untracked user files and tracked changes are never deleted.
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

  const porcelain = options.gitStatusPorcelain
    ? await options.gitStatusPorcelain(worktreeReal)
    : (await gitStdout(worktreeReal, [
      "status", "--porcelain=v1", "-z",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none",
    ])).stdout
  const status = parsePorcelainStatusPaths(porcelain)
  const tracked = status.trackedChanges.map(norm)
  const untracked = status.untracked.map(norm)

  const isIgnored = options.isPathIgnored ?? (async (cwd, path) =>
    (await gitStdout(cwd, ["check-ignore", "-q", "--", path])).code === 0)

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
    if (!(await isIgnored(worktreeReal, artifactPath))) {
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
