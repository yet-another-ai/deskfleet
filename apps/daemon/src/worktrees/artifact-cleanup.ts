import { lstat, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, sep } from "node:path"
import { validateRemovableArtifacts } from "@deskfleet/protocol/worktree-preferences"
import { gitText } from "../git/client.ts"

const remove = (() => {
  if (process.versions.electron) {
    try {
      const original = createRequire(import.meta.url)("original-fs") as { promises?: { rm?: typeof rm } }
      if (typeof original.promises?.rm === "function") return original.promises.rm
    } catch { /* Non-Electron hosts use node:fs/promises. */ }
  }
  return rm
})()

export type ArtifactCleanupSkipReason = "missing" | "symlink" | "escapes-worktree" | "tracked-changes"
export interface WorktreeArtifactCleanupResult {
  removed: string[]
  skipped: Array<{ path: string; reason: ArtifactCleanupSkipReason }>
  failed: Array<{ path: string; error: string }>
}
export interface CleanupWorktreeArtifactsOptions {
  gitStatusPorcelain?: (worktreeReal: string) => Promise<string>
}

const norm = (value: string) => {
  const posix = value.replaceAll("\\", "/")
  return process.platform === "win32" || process.platform === "darwin" ? posix.toLowerCase() : posix
}

export function parseTrackedChangedPaths(porcelainZ: string): string[] {
  const tokens = porcelainZ.split("\0")
  const paths: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const path = token.slice(3).replaceAll("\\", "/")
    if (path) paths.push(path)
    if (/[RC]/u.test(token.slice(0, 2))) {
      const orig = tokens[++i]?.replaceAll("\\", "/")
      if (orig) paths.push(orig)
    }
  }
  return paths
}

async function resolveSafeTarget(worktreeReal: string, artifactPath: string): Promise<string | Exclude<ArtifactCleanupSkipReason, "tracked-changes">> {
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

/** Remove only explicitly authorized artifacts in a generated worktree; never uses .gitignore as consent. */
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
    : await gitText(worktreeReal, ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=none"])
  const tracked = parseTrackedChangedPaths(porcelain).map(norm)

  for (const artifactPath of validated) {
    const target = norm(artifactPath)
    if (tracked.some(c => c === target || c.startsWith(`${target}/`) || target.startsWith(`${c}/`))) {
      result.skipped.push({ path: artifactPath, reason: "tracked-changes" })
      continue
    }
    const resolved = await resolveSafeTarget(worktreeReal, artifactPath)
    if (resolved === "missing" || resolved === "symlink" || resolved === "escapes-worktree") {
      result.skipped.push({ path: artifactPath, reason: resolved })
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
