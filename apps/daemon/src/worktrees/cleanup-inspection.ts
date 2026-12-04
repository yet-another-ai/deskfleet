import { stat } from "node:fs/promises"
import { join } from "node:path"
import { gitWatchState } from "@deskfleet/native"
import { gitText, optionalGitExit1, resolveDefaultReference, selectDefaultRemote } from "../git/client.ts"
import { inspectGitPolicy } from "../git/execution.ts"

export type WorktreeLocalChanges = "uncommitted" | "all" | "none"

export interface WorktreeCleanupRepository {
  path: string
  revision?: string
  branch?: string
  defaultBranch?: string
  defaultRevision?: string
  includedInDefault: boolean
}

export interface WorktreeCleanupInspection {
  hasCheckouts: boolean
  protected: boolean
  repositories: WorktreeCleanupRepository[]
}

/** Stable Git identity carried from eligibility checks through final removal. */
export function worktreeCleanupFingerprint(inspection: WorktreeCleanupInspection): string {
  return JSON.stringify(inspection.repositories.map(repository => [
    repository.path, repository.revision ?? null, repository.branch ?? null,
    repository.defaultBranch ?? null, repository.defaultRevision ?? null,
  ]))
}

async function hasLocalChanges(path: string, protection: WorktreeLocalChanges): Promise<boolean> {
  if (protection === "none") return false
  const status = await gitText(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none",
    ...(protection === "all" ? ["--ignored=matching"] : [])])
  if (status) return true
  if (protection !== "all") return false
  // The parent status reports submodule edits, but not ignored files inside it.
  const state = await gitWatchState(path)
  for (const relativeSubmodule of state?.submodules ?? []) {
    const submodule = join(path, relativeSubmodule)
    if (await stat(join(submodule, ".git")).then(() => true, error => {
      if (error.code === "ENOENT") return false
      throw error
    }) && await hasLocalChanges(submodule, protection)) return true
  }
  return false
}

/** Refresh only the advertised default ref; never switch or reset a checkout. */
export async function refreshWorktreeCleanupDefaults(paths: string[]): Promise<void> {
  for (const path of paths) {
    const preflight = await inspectGitPolicy(path)
    const remotes = preflight.remotes.map(entry => entry.name)
    if (!remotes.length) continue
    const remote = selectDefaultRemote(remotes)
    if (!remote || remote.startsWith("-")) throw new Error(`${path}: default remote is ambiguous`)
    const advertised = await gitText(path, ["ls-remote", "--symref", "--", remote, "HEAD"])
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(advertised)?.[1]
    if (!branch) throw new Error(`${path}: remote does not advertise a default branch`)
    await gitText(path, ["check-ref-format", `refs/heads/${branch}`])
    const reference = `refs/remotes/${remote}/${branch}`
    await gitText(path, ["fetch", "--no-tags", "--", remote, `+refs/heads/${branch}:${reference}`])
    await gitText(path, ["symbolic-ref", `refs/remotes/${remote}/HEAD`, reference])
  }
}

/** Missing, unreadable, or unrecognized Git state never implies a clean tree. */
export async function inspectWorktreeCleanup(paths: string[], protection: WorktreeLocalChanges): Promise<WorktreeCleanupInspection> {
  const inspection: WorktreeCleanupInspection = { hasCheckouts: false, protected: false, repositories: [] }
  for (const path of paths) {
    const exists = await stat(path).then(() => true, error => {
      if (error.code === "ENOENT") return false
      throw error
    })
    if (!exists) {
      inspection.repositories.push({ path, includedInDefault: false })
      continue
    }
    inspection.hasCheckouts = true
    inspection.protected ||= await hasLocalChanges(path, protection)
    const reference = await optionalGitExit1(path, ["symbolic-ref", "--quiet", "HEAD"])
    const revision = await gitText(path, ["rev-parse", "--verify", "HEAD"])
    const defaultRef = await resolveDefaultReference(path)
    const includedInDefault = defaultRef !== undefined
      && await optionalGitExit1(path, ["merge-base", "--is-ancestor", revision, defaultRef.revision]) !== undefined
    inspection.repositories.push({
      path, revision,
      ...(reference?.startsWith("refs/heads/") ? { branch: reference.slice("refs/heads/".length) } : {}),
      ...(defaultRef ? { defaultBranch: defaultRef.name.replace(/^refs\/(heads|remotes)\//u, ""), defaultRevision: defaultRef.revision } : {}),
      includedInDefault,
    })
  }
  return inspection
}
