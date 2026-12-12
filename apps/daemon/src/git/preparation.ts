import { isProtectedRoot, optionalGitExit1, resolveCheckoutRoot, selectDefaultRemote } from "./client.ts"
import { executeGit, GitPolicyError, GitTimeoutError, inspectGitPolicy } from "./execution.ts"
import { inspectCleanupFile, removeConfirmedFile, type CleanupFile } from "./preparation-cleanup.ts"
import { createHash } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { relative, resolve, sep } from "node:path"
import type { GitPreparationResult, GitPreparationSnapshot, GitPreparationTimeout } from "@deskfleet/protocol/git"

const GIT_TIMEOUT_MS = 20_000
// The Agent RPC waits 60s. Include queueing and all repositories, leaving
// time to apply verified directory changes and respond.
const PREPARATION_BUDGET_MS = 50_000

type Context = "worktree" | "directory"
interface Repository {
  root: string
  remote: string
  branch: string
  revision: string
  localRevision: string | null
  head: string
  changes: string[]
  cleanup: CleanupFile[]
  fingerprint: string
}

async function git(root: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  try {
    return (await executeGit(["-C", root, ...args], {
      timeout, maxBuffer: 16 * 1024 * 1024,
    })).stdout.replace(/\r?\n$/u, "")
  } catch (reason) {
    if (reason instanceof GitTimeoutError) throw new GitTimeoutError(`${root}: git ${args[0]} timed out`)
    const error = reason as Error & { stderr?: string; code?: string | number; signal?: string }
    const detail = error.signal ? `git ${args[0]} stopped (${error.signal})`
      : typeof error.code === "number" ? `git ${args[0]} exited with code ${error.code}` : error.message
    const message = `${root}: ${error.stderr?.trim() || detail}`
    if (reason instanceof GitPolicyError) throw new GitPolicyError(message)
    throw new Error(message)
  }
}

async function revision(root: string, ref: string): Promise<string | null> {
  try { return await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) }
  catch { return null }
}

function changedPaths(status: string) {
  const fields = status.split("\0")
  const paths = new Set<string>()
  const untracked = new Set<string>()
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!
    if (!field || field.startsWith("!!")) continue
    if (field.startsWith("??")) { untracked.add(field.slice(3)); continue }
    paths.add(field.slice(3))
    if (/[RC]/u.test(field.slice(0, 2))) paths.add(fields[++index]!)
  }
  return { changes: [...paths], untracked }
}

async function remoteGit(
  root: string, remote: string, deadline: number, args: ["ls-remote" | "fetch", ...string[]],
): Promise<string | GitPreparationTimeout> {
  const operation = args[0]
  // Retry only the read-only HEAD query. Never replay a fetch, checkout or
  // discard confirmation, or retry a permission or policy failure.
  const limits = operation === "ls-remote" ? [GIT_TIMEOUT_MS, 10_000] : [GIT_TIMEOUT_MS]
  for (const limit of limits) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { status: "preparation_timeout" }
    try { return await git(root, args, Math.min(limit, Math.ceil(remaining))) }
    catch (error) {
      if (!(error instanceof GitTimeoutError)) throw error
      // Only blame the remote when every attempt had its full time limit.
      if (remaining < limit) return { status: "preparation_timeout" }
    }
  }
  return { status: "remote_timeout", root, remote, operation }
}

async function fetchDefault(root: string, deadline: number): Promise<Repository | GitPreparationTimeout> {
  const preflight = await inspectGitPolicy(root)
  const remote = selectDefaultRemote(preflight.remotes.map(entry => entry.name))
  if (!remote || remote.startsWith("-")) throw new Error(`${root}: choose an origin remote or configure exactly one remote to prepare the default branch`)
  const advertised = await remoteGit(root, remote, deadline, ["ls-remote", "--symref", "--", remote, "HEAD"])
  if (typeof advertised !== "string") return advertised
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(advertised)?.[1]
  if (!branch) throw new Error(`${root}: the remote does not advertise a default branch`)
  await git(root, ["check-ref-format", "--branch", branch])
  const remoteRef = `refs/remotes/${remote}/${branch}`
  // Avoid a second connection only when this live advertisement verifies
  // the exact commit already available at the matching remote-tracking ref.
  const advertisedHead = /^([0-9a-f]+)\tHEAD$/mu.exec(advertised)?.[1]
  let fetched = await revision(root, remoteRef)
  if (fetched !== advertisedHead) {
    const result = await remoteGit(root, remote, deadline, ["fetch", "--no-tags", "--", remote, `+refs/heads/${branch}:${remoteRef}`])
    if (typeof result !== "string") return result
    fetched = await revision(root, remoteRef)
  }
  if (!fetched) throw new Error(`${root}: the default branch has no committed HEAD`)
  return {
    root, remote, branch, revision: fetched, localRevision: await revision(root, `refs/heads/${branch}`),
    head: "", changes: [], cleanup: [], fingerprint: "",
  }
}

async function inspectDirectory(repository: Repository): Promise<void> {
  const { root, branch, revision: target, localRevision } = repository
  repository.head = await git(root, ["rev-parse", "--verify", "HEAD"])
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    const path = resolve(root, await git(root, ["rev-parse", "--git-path", marker]))
    if (await stat(path).then(() => true, () => false)) throw new Error(`${root}: finish the current Git operation before preparing the directory`)
  }
  if (localRevision) {
    try { await git(root, ["merge-base", "--is-ancestor", localRevision, target]) }
    catch { throw new Error(`${root}: ${branch} has local commits that cannot be updated by fast-forward`) }
    const worktrees = (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0")
    for (const worktree of worktrees) {
      const lines = worktree.split("\0")
      if (!lines.includes(`branch refs/heads/${branch}`)) continue
      const path = lines.find(line => line.startsWith("worktree "))?.slice(9)
      if (path && await realpath(path) !== root) throw new Error(`${root}: ${branch} is checked out in another worktree`)
    }
  }
  const status = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  const { changes, untracked } = changedPaths(status)
  repository.changes = changes
  for (const path of await conflictingFiles(repository, untracked)) {
    repository.cleanup.push(await inspectCleanupFile(root, path))
  }
  const staged = await git(root, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--"])
  const unstaged = await git(root, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--"])
  const currentBranch = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")
  repository.fingerprint = createHash("sha256").update(JSON.stringify([
    repository.head, currentBranch, status, staged, unstaged, repository.cleanup,
  ])).digest("hex")
}

async function conflictingFiles(repository: Repository, untracked: Set<string>): Promise<string[]> {
  const { root, head, revision, localRevision } = repository
  // Include ignored paths in the obstruction check. --killed also finds a
  // directory that replaced an indexed file, which --others alone can omit.
  const others = ["ls-files", "--others", "--killed", "-z"]
  const paths = new Set((await git(root, [...others, "--directory", "--no-empty-directory"])).split("\0").filter(Boolean))
  if (!paths.size) return []
  const ignoreCase = await optionalGitExit1(root, ["config", "--bool", "--get", "core.ignorecase"]) === "true"
  const normalized = (path: string) => ignoreCase ? path.toLowerCase() : path
  const tracked = new Set<string>()
  const parents = new Set<string>()
  for (const ref of new Set([head, revision, ...(localRevision ? [localRevision] : [])])) {
    for (const value of (await git(root, ["ls-tree", "-r", "--name-only", "-z", ref])).split("\0").filter(Boolean)) {
      const path = normalized(value)
      tracked.add(path)
      for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) parents.add(path.slice(0, end))
    }
  }
  const overlapsTrackedPath = (value: string): boolean => {
    const path = normalized(value.replace(/\/$/u, ""))
    if (tracked.has(path) || parents.has(path)) return true
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      if (tracked.has(path.slice(0, end))) return true
    }
    return false
  }
  const conflicts = new Set<string>()
  for (const path of paths) {
    if (!overlapsTrackedPath(path)) continue
    // Expand only potentially obstructing directories. Never offer a directory
    // itself for deletion, even if it contains some conflicting files.
    const candidates = path.endsWith("/")
      ? (await git(root, ["--literal-pathspecs", ...others, "--", path])).split("\0").filter(Boolean)
      : [path]
    for (const candidate of candidates) {
      if (!overlapsTrackedPath(candidate)) continue
      // Only explicit ?? entries are eligible. An unexpanded directory may
      // be an entire nested checkout. Ignored files never appear as ??.
      if (candidate.endsWith("/") || !untracked.has(candidate)) {
        throw new Error(`${root}: protected file or nested repository ${candidate} would be overwritten; move it before preparing the directory`)
      }
      conflicts.add(candidate)
    }
  }
  return [...conflicts]
}

async function removeObstructions(repository: Repository): Promise<void> {
  const { root, cleanup } = repository
  const { untracked } = changedPaths(await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
  if (cleanup.some(file => !untracked.has(file.path))) throw new Error(`${root}: untracked files changed. Review them again.`)
  for (const file of cleanup) await removeConfirmedFile(root, file)
  repository.cleanup = []
}

async function prepare(workspaceId: string, directories: { path: string }[], context: Context, deadline: number, confirmationToken?: string): Promise<GitPreparationResult> {
  const roots = new Map<string, Repository>()
  const bindings: { path: string; root: string }[] = []
  for (const directory of directories) {
    let root: string | null
    try { root = await resolveCheckoutRoot(directory.path) }
    catch (error) {
      if (context === "worktree" || error instanceof GitPolicyError) throw error
      continue
    }
    if (!root) {
      if (context === "worktree") throw new Error(`${directory.path}: not a git repository`)
      continue
    }
    if (!roots.has(root)) {
      if (context === "directory" && await isProtectedRoot(root)) throw new Error(`${root}: refusing to prepare a home or filesystem root`)
      const repository = await fetchDefault(root, deadline)
      if (!("revision" in repository)) return repository
      roots.set(root, repository)
    }
    const subdirectory = relative(root, await realpath(directory.path)).split(sep).join("/")
    if (subdirectory) {
      const kind = await git(root, ["cat-file", "-t", `${roots.get(root)!.revision}:${subdirectory}`]).catch(() => "")
      if (kind !== "tree") throw new Error(`${directory.path}: the directory is absent from the default branch`)
    }
    bindings.push({ path: directory.path, root })
  }
  if (!roots.size) throw new Error("The Workspace has no Git repositories to prepare")
  const repositories = [...roots.values()]
  const snapshot = (): GitPreparationSnapshot => ({
    workspaceId, context, status: "ready",
    repositories: repositories.map(({ root, branch, changes, cleanup }) => ({
      root, branch, changes, ...(cleanup.length ? { untrackedToDelete: cleanup.map(file => file.path) } : {}),
    })),
  })
  if (context === "worktree") return {
    ...snapshot(), baseRevisions: bindings.map(binding => ({ path: binding.path, revision: roots.get(binding.root)!.revision })),
  }
  // Preflight every repository before modifying any source directory.
  for (const repository of repositories) await inspectDirectory(repository)
  const token = createHash("sha256").update(JSON.stringify({ workspaceId, context, directories,
    repositories: repositories.map(({ root, branch, revision, localRevision, fingerprint }) => ({ root, branch, revision, localRevision, fingerprint })),
  })).digest("hex")
  const cleanup = repositories.some(repository => repository.cleanup.length)
  if ((cleanup || repositories.some(repository => repository.changes.length)) && token !== confirmationToken) {
    return { ...snapshot(), status: cleanup ? "cleanup_required" : "confirmation_required", confirmationToken: token }
  }
  // Don't start a late cleanup, reset or switch. Once started, finish the sequence.
  if (performance.now() >= deadline) return { status: "preparation_timeout" }
  for (const repository of repositories) {
    const { root, branch, revision: target, localRevision } = repository
    if (repository.cleanup.length) await removeObstructions(repository)
    if (repository.changes.length) {
      // reset --hard can overwrite newly created files, including ignored ones.
      // No remaining obstruction is covered by the earlier confirmation.
      await conflictingFiles(repository, new Set())
      await git(root, ["reset", "--hard", "HEAD"])
    }
    if (localRevision) await git(root, ["switch", "--no-overwrite-ignore", branch])
    else await git(root, ["switch", "--no-overwrite-ignore", "--create", branch, "--track", `${repository.remote}/${branch}`])
    await git(root, ["merge", "--ff-only", "--no-overwrite-ignore", target])
    repository.changes = []
  }
  return snapshot()
}

// Preparation can touch shared workspace directories. Serialize requests from
// this daemon so another viewer cannot interleave a second reset/switch sequence.
let preparing: Promise<unknown> = Promise.resolve()
export function prepareGitWorkspace(workspaceId: string, directories: { path: string }[], context: Context, confirmationToken?: string): Promise<GitPreparationResult> {
  const deadline = performance.now() + PREPARATION_BUDGET_MS
  const pending = preparing.catch(() => {}).then(() => prepare(workspaceId, directories, context, deadline, confirmationToken))
  preparing = pending
  return pending
}
