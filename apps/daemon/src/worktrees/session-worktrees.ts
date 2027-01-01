import { assertValidBranchName, resolveCommitRevision } from "../git/client.ts"
import { executeGit, GitPolicyError, inspectGitPolicy } from "../git/execution.ts"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { CatalogDirectory, CatalogSnapshot, CatalogWorktree, CatalogWorkspaceSession } from "@deskfleet/native"
import type { GitPreparedRevision } from "@deskfleet/protocol/git"
import { cleanupWorktreeArtifacts, type CleanupWorktreeArtifactsOptions, type WorktreeArtifactCleanupResult } from "./artifact-cleanup.ts"
import { inspectWorktreeCleanup, refreshWorktreeCleanupDefaults, worktreeCleanupFingerprint, type WorktreeCleanupInspection, type WorktreeLocalChanges } from "./cleanup-inspection.ts"

const remove = (() => {
  if (process.versions.electron) {
    try {
      const original = createRequire(import.meta.url)("original-fs") as { promises?: { rm?: typeof rm } }
      if (typeof original.promises?.rm === "function") return original.promises.rm
    } catch { /* Non-Electron or restricted hosts use node:fs/promises. */ }
  }
  return rm
})()

export interface ManagedSessionCatalog {
  snapshot(): Promise<CatalogSnapshot>
  createWorkspaceSession(workspaceId: string): Promise<CatalogWorkspaceSession>
  attachSessionWorktree(sessionId: string, directories: CatalogDirectory[]): Promise<CatalogWorktree>
  deleteWorkspaceSession(sessionId: string): Promise<void>
}

export interface ManagedWorkspaceSession extends CatalogWorkspaceSession {
  worktree: CatalogWorktree
}

interface SourceDirectory {
  repository: string
  revision: string
  relativePath: string
}
interface OwnedWorktree { path: string; repository: string; revision?: string; reference?: string; restored?: boolean }
interface Manifest {
  sessionId: string
  directory?: string
  state?: "archiving" | "archived" | "restoring"
  worktrees: OwnedWorktree[]
}

interface WorktreeStorage {
  originId: string
  root(): Promise<string | null>
}

async function git(args: string[], timeout?: number): Promise<string> {
  return (await executeGit(args, { maxBuffer: 1024 * 1024, ...(timeout ? { timeout } : {}) })).stdout.replace(/\r?\n$/u, "")
}

/** Git for Windows prints worktree paths with forward slashes and its own casing. */
function pathsMatch(left: string, right: string): boolean {
  if (process.platform !== "win32") return left === right
  return left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase()
}

async function resolveBranchRevision(root: string, branch: string): Promise<string | null> {
  assertValidBranchName(branch)
  for (const prefix of ["refs/heads/", "refs/remotes/"]) {
    const resolved = await resolveCommitRevision(root, `${prefix}${branch}`)
    if (resolved) return resolved
  }
  return null
}

async function sourceDirectory(path: string, baseBranch?: string, primaryRepository?: string, preparedRevision?: string): Promise<SourceDirectory> {
  const directory = await realpath(path)
  let root: string
  let repository: string
  let head: string
  try {
    const preflight = await inspectGitPolicy(directory)
    if (!preflight.workdir) throw new Error("not a git worktree")
    root = preflight.workdir
    repository = preflight.commonDirectory
    head = await git(["-C", root, "rev-parse", "--verify", "HEAD"])
  } catch (error) {
    if (error instanceof GitPolicyError) throw error
    throw new Error(`Cannot isolate ${path}: a Git working tree with a committed HEAD is required`, { cause: error })
  }
  let revision = head
  if (preparedRevision !== undefined) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(preparedRevision)) throw new Error("Invalid prepared Git revision")
    revision = await git(["-C", root, "rev-parse", "--verify", `${preparedRevision}^{commit}`])
  } else if (baseBranch !== undefined) {
    const resolved = await resolveBranchRevision(root, baseBranch)
    if (resolved) revision = resolved
    else if (!primaryRepository || repository === primaryRepository) {
      throw new Error(`Cannot isolate ${path}: branch ${baseBranch} was not found`)
    }
  }
  const relativePath = relative(root, directory)
  if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`Directory is outside its Git worktree: ${path}`)
  }
  return { repository, revision, relativePath }
}

/** Resolve sources without allocating a Session, for both provisioning and saved schedules. */
export async function resolveWorktreeSources(directories: CatalogDirectory[], baseBranch?: string, baseRevisions?: GitPreparedRevision[]) {
  if (!directories.length) throw new Error("Workspace has no main directories")
  const sources: SourceDirectory[] = []
  for (const [index, directory] of directories.entries()) {
    sources.push(await sourceDirectory(directory.path, baseBranch, sources[0]?.repository, baseRevisions?.[index]?.revision))
  }
  return sources
}

/** Temporary Git checkouts belong to a workspace Session, independently of clients. */
export class ManagedSessionWorktrees {
  readonly #catalog: ManagedSessionCatalog
  readonly #directory: string
  readonly #storage: WorktreeStorage | undefined
  readonly #destroying = new Map<string, Promise<void>>()

  constructor(catalog: ManagedSessionCatalog, directory: string, storage?: WorktreeStorage) {
    this.#catalog = catalog
    this.#directory = resolve(directory, "session-worktrees")
    this.#storage = storage
  }

  async create(workspaceId: string, allocated?: CatalogWorkspaceSession, baseBranch?: string, baseRevisions?: GitPreparedRevision[]): Promise<ManagedWorkspaceSession> {
    const workspace = (await this.#catalog.snapshot()).workspaces.find(value => value.id === workspaceId)
    const main = workspace?.worktrees.find(worktree => !worktree.sessionId)
    if (!main || main.directories.length === 0) throw new Error("Workspace has no main directories")
    if (baseRevisions && (baseBranch !== undefined || baseRevisions.length !== main.directories.length
      || baseRevisions.some((value, index) => value.path !== main.directories[index]!.path))) {
      throw new Error("Workspace directories changed; prepare the starting point again")
    }
    // Resolve all sources before allocating anything; non-Git workspaces remain
    // usable for terminals but cannot supply isolated agent sessions.
    const sources = await resolveWorktreeSources(main.directories, baseBranch, baseRevisions)
    // A settings change affects the next Session, never an in-flight creation.
    const root = await this.#storage?.root()
    const physicalRoot = root ? await realpath(root) : undefined
    if (physicalRoot && !(await stat(physicalRoot)).isDirectory()) throw new Error("Worktree root must be a directory")
    if (allocated && allocated.workspaceId !== workspaceId) throw new Error("Session belongs to a different workspace")
    const session = allocated ?? await this.#catalog.createWorkspaceSession(workspaceId)
    const directory = this.#sessionDirectory(session.id)
    const manifest: Manifest = { sessionId: session.id, worktrees: [] }
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      let physicalDirectory = await realpath(directory)
      if (physicalRoot) {
        const parent = join(physicalRoot, this.#storage!.originId)
        await mkdir(parent, { recursive: true, mode: 0o700 })
        const target = join(await realpath(parent), session.id)
        this.#checkStorageDirectory(target, session.id)
        // Do not take ownership of an existing directory in a shared root.
        await mkdir(target, { mode: 0o700 })
        manifest.directory = target
        physicalDirectory = target
        await this.#save(manifest)
      }
      const groups = new Map<string, string>()
      const directories: CatalogDirectory[] = []
      for (const source of sources) {
        const key = `${source.repository}\0${source.revision}`
        let target = groups.get(key)
        if (!target) {
          target = join(physicalDirectory, `repo-${manifest.worktrees.length}`)
          manifest.worktrees.push({ path: target, repository: source.repository, revision: source.revision })
          // Persist ownership before Git creates files so interrupted creation
          // can be explicitly destroyed after a daemon restart.
          await this.#save(manifest)
          await git(["--git-dir", source.repository, "worktree", "add", "--detach", target, source.revision])
          groups.set(key, target)
        }
        const path = join(target, source.relativePath)
        if (!(await stat(path)).isDirectory()) throw new Error(`Session directory is not present in the committed Git tree: ${path}`)
        directories.push({ path })
      }
      const worktree = await this.#catalog.attachSessionWorktree(session.id, directories)
      return { ...session, worktree }
    } catch (error) {
      try {
        await this.#removeOwned(manifest)
        if (!allocated) await this.#catalog.deleteWorkspaceSession(session.id)
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], `Session ${session.id} creation failed and cleanup is incomplete`, { cause: error })
      }
      throw error
    }
  }

  /**
   * Records the Workspace's current directories as the Session's execution
   * context without generating checkouts; the agent works in those directories.
   * An optional primary path becomes directories[0]; a path outside the Workspace
   * is prepended and the Workspace directories remain additionalDirectories.
   */
  async useDirectories(allocated: CatalogWorkspaceSession, primary?: string): Promise<ManagedWorkspaceSession> {
    if (!allocated.workspaceId) throw new Error("Session has no workspace")
    const workspace = (await this.#catalog.snapshot()).workspaces.find(value => value.id === allocated.workspaceId)
    const main = workspace?.worktrees.find(worktree => !worktree.sessionId)
    if (!main || main.directories.length === 0) throw new Error("Workspace has no main directories")
    let directories = main.directories.map(({ path }) => ({ path }))
    if (primary) {
      const index = directories.findIndex(directory => directory.path === primary)
      if (index > 0) {
        const [chosen] = directories.splice(index, 1)
        directories.unshift(chosen!)
      } else if (index === -1) {
        directories = [{ path: primary }, ...directories]
      }
    }
    for (const { path } of directories) {
      let info
      try { info = await stat(path) }
      catch (error) { throw new Error(`Cannot access directory: ${path}`, { cause: error }) }
      if (!info.isDirectory()) throw new Error(`Not a directory: ${path}`)
    }
    const worktree = await this.#catalog.attachSessionWorktree(allocated.id, directories)
    return { ...allocated, worktree }
  }

  /** Establish recoverable revisions before the Session starts archiving. */
  async prepareArchive(sessionId: string): Promise<void> {
    await this.#prepareArchive(sessionId)
  }

  async #prepareArchive(sessionId: string): Promise<Manifest | undefined> {
    const manifest = await this.#load(sessionId)
    if (!manifest) return undefined
    for (const worktree of manifest.worktrees) {
      const registration = await this.#registration(worktree)
      // Git can retain registration after an interrupted removal has already
      // deleted the checkout directory. Its HEAD remains available here.
      if (registration?.revision) worktree.revision = registration.revision
      if (!worktree.revision) throw new Error(`Cannot archive ${worktree.path}: its original Git revision is unavailable; repair the checkout before retrying`)
      worktree.reference ??= `refs/deskfleet/sessions/${randomUUID()}`
    }
    // Capture every repository before changing archive state or deleting any
    // files, and persist ref ownership before pinning the detached commits.
    await this.#save(manifest)
    for (const worktree of manifest.worktrees) {
      await git(["--git-dir", worktree.repository, "update-ref", worktree.reference!, worktree.revision!])
    }
    return manifest
  }

  /** Reclaim generated checkouts, retaining only committed revisions and ownership. */
  async archive(sessionId: string): Promise<void> {
    // The Agent may have committed after the admission preflight. Capture its
    // final HEADs after shutdown, while retaining the earlier durable fallback.
    const manifest = await this.#prepareArchive(sessionId)
    if (!manifest) return
    await this.#archive(manifest)
  }

  async #archive(manifest: Manifest): Promise<void> {
    manifest.state = "archiving"
    for (const worktree of manifest.worktrees) delete worktree.restored
    await this.#save(manifest)
    for (const worktree of manifest.worktrees) {
      await this.#removeCheckout(worktree, await this.#registered(worktree))
    }
    if (manifest.directory) await remove(manifest.directory, { recursive: true, force: true })
    manifest.state = "archived"
    await this.#save(manifest)
  }

  /** Read only daemon-owned paths; directory Sessions have no ownership manifest. */
  async inspectCleanup(sessionId: string, protection: WorktreeLocalChanges): Promise<WorktreeCleanupInspection | undefined> {
    const manifest = await this.#load(sessionId)
    if (!manifest) return undefined
    return inspectWorktreeCleanup(manifest.worktrees.map(worktree => worktree.path), protection)
  }

  async refreshCleanupDefaults(sessionId: string): Promise<void> {
    const manifest = await this.#load(sessionId)
    if (manifest) await refreshWorktreeCleanupDefaults(manifest.worktrees.map(worktree => worktree.path))
  }

  /** The caller stops Session resources and serializes this with Session commands. */
  async cleanup(sessionId: string, protection: WorktreeLocalChanges, expectedGit?: string): Promise<boolean> {
    const manifest = await this.#load(sessionId)
    if (!manifest || manifest.state === "archived" || manifest.state === "restoring") return false
    const inspection = await inspectWorktreeCleanup(manifest.worktrees.map(worktree => worktree.path), protection)
    if (inspection.protected || expectedGit !== undefined && worktreeCleanupFingerprint(inspection) !== expectedGit) return false
    const prepared = await this.#prepareArchive(sessionId)
    if (!prepared) return false
    // Capture commits first, then check every repository again before deleting
    // any files. An external editor can change a checkout during preparation.
    const checked = await inspectWorktreeCleanup(prepared.worktrees.map(worktree => worktree.path), protection)
    if (checked.protected || expectedGit !== undefined && worktreeCleanupFingerprint(checked) !== expectedGit) return false
    await this.#archive(prepared)
    return true
  }

  /**
   * Remove explicitly authorized build artifacts inside a retained generated
   * worktree. Directory Sessions have no ownership manifest and are untouched.
   */
  async cleanupRemovableArtifacts(
    sessionId: string,
    artifacts: readonly string[] | ((worktreePath: string) => Promise<readonly string[]>),
    options?: CleanupWorktreeArtifactsOptions,
  ): Promise<WorktreeArtifactCleanupResult[]> {
    const manifest = await this.#load(sessionId)
    if (!manifest || manifest.state) return []
    const results: WorktreeArtifactCleanupResult[] = []
    for (const worktree of manifest.worktrees) {
      const list = typeof artifacts === "function" ? await artifacts(worktree.path) : artifacts
      if (list.length === 0) continue
      results.push(await cleanupWorktreeArtifacts(worktree.path, list, options))
    }
    return results
  }

  /** Keep an archived Session usable when cleanup is disabled or protects edits. */
  async retainArchive(sessionId: string): Promise<void> {
    const manifest = await this.#load(sessionId)
    if (!manifest || !manifest.state || manifest.state === "archived") return
    if (manifest.state === "restoring") { await this.restore(sessionId); return }
    const retained = new Set<OwnedWorktree>()
    const stale: OwnedWorktree[] = []
    // Validate all surviving directories before changing any recovery state.
    for (const worktree of manifest.worktrees) {
      const registered = await this.#registered(worktree)
      const info = await stat(worktree.path).catch(error => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (!info || info.isDirectory() && (await readdir(worktree.path)).length === 0) {
        if (registered) stale.push(worktree)
        continue
      }
      if (!info.isDirectory() || !registered) {
        throw new Error(`Cannot retain archived checkout ${worktree.path}: move the unregistered files out of this owned path, then retry archive`)
      }
      try {
        const [top, repository] = (await git(["-C", worktree.path, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split(/\r?\n/u)
        if (!top || !repository || !pathsMatch(await realpath(top), await realpath(worktree.path))
          || !pathsMatch(await realpath(repository), await realpath(worktree.repository))) throw new Error("Git ownership differs")
      } catch (error) {
        throw new Error(`Cannot retain archived checkout ${worktree.path}: repair its Git registration or move its remaining files before retrying archive`, { cause: error })
      }
      retained.add(worktree)
    }
    for (const worktree of stale) {
      // Target this ownership entry only. Without --force, files arriving after
      // preflight cannot be discarded to make the recovery fit.
      try { await git(["--git-dir", worktree.repository, "worktree", "remove", worktree.path]) }
      catch (error) {
        throw new Error(`Cannot retain archived checkout ${worktree.path}: unlock or repair its missing Git worktree before retrying archive`, { cause: error })
      }
      if (await this.#registered(worktree)) throw new Error(`Cannot retain archived checkout ${worktree.path}: unlock or repair its missing Git worktree before retrying archive`)
    }
    for (const worktree of manifest.worktrees) {
      if (retained.has(worktree)) worktree.restored = true
      else delete worktree.restored
    }
    manifest.state = "restoring"
    await this.#save(manifest)
    await this.restore(sessionId)
  }

  /** Restore captured paths and committed HEADs without consulting the Workspace. */
  async restore(sessionId: string): Promise<void> {
    const manifest = await this.#load(sessionId)
    if (!manifest || !manifest.state) return
    if (manifest.state === "archiving") throw new Error("Finish archiving the Session checkout before restoring it")
    manifest.state = "restoring"
    await this.#save(manifest)
    if (manifest.directory) await mkdir(manifest.directory, { recursive: true, mode: 0o700 })
    for (const worktree of manifest.worktrees) {
      // A previous attempt may have already restored this repository. Do not
      // reset its files when retrying the rest of a multi-repository Session.
      const registered = await this.#registered(worktree)
      if (registered && worktree.restored) continue
      if (!worktree.revision) throw new Error("Session checkout has no retained revision")
      if (!registered) await git(["--git-dir", worktree.repository, "worktree", "add", "--detach", "--no-checkout", worktree.path, worktree.revision])
      // Registration precedes checkout; completing it separately also recovers
      // a daemon interruption while Git was populating the working files.
      await git(["-C", worktree.path, "reset", "--hard", worktree.revision])
      worktree.restored = true
      await this.#save(manifest)
    }
    delete manifest.state
    await this.#save(manifest)
  }

  destroy(sessionId: string): Promise<void> {
    const pending = this.#destroying.get(sessionId)
    if (pending) return pending
    const removing = this.#destroy(sessionId).finally(() => this.#destroying.delete(sessionId))
    this.#destroying.set(sessionId, removing)
    return removing
  }

  async #destroy(sessionId: string): Promise<void> {
    const manifest = await this.#load(sessionId)
    if (manifest) await this.#removeOwned(manifest)
    // Directory Sessions own no files. This also covers an allocation that
    // stopped before creating its ownership manifest.
    await this.#catalog.deleteWorkspaceSession(sessionId)
  }

  async generatedWorktreePaths(sessionId: string): Promise<string[]> {
    if (!/^[1-9][0-9]*$/u.test(sessionId)) return []
    return (await this.#load(sessionId))?.worktrees.map(worktree => worktree.path) ?? []
  }

  async #load(sessionId: string): Promise<Manifest | undefined> {
    const directory = this.#sessionDirectory(sessionId)
    let manifest: Manifest
    try { manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as Manifest }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      return undefined
    }
    if (manifest.sessionId !== sessionId || !Array.isArray(manifest.worktrees)) throw new Error("Invalid session worktree ownership manifest")
    if (manifest.state !== undefined && !["archiving", "archived", "restoring"].includes(manifest.state)) throw new Error("Invalid session worktree ownership manifest")
    const physicalDirectory = manifest.directory ?? await realpath(directory)
    if (manifest.directory !== undefined) this.#checkStorageDirectory(manifest.directory, sessionId)
    for (const [index, worktree] of manifest.worktrees.entries()) {
      if (!worktree || worktree.path !== join(physicalDirectory, `repo-${index}`) || typeof worktree.repository !== "string" || !isAbsolute(worktree.repository)) {
        throw new Error("Invalid session worktree ownership manifest")
      }
      if (worktree.revision !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(worktree.revision)
        || worktree.reference !== undefined && !/^refs\/deskfleet\/sessions\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(worktree.reference)
        || worktree.restored !== undefined && typeof worktree.restored !== "boolean") {
        throw new Error("Invalid session worktree ownership manifest")
      }
    }
    return manifest
  }

  #sessionDirectory(sessionId: string): string {
    if (!/^[1-9][0-9]*$/u.test(sessionId)) throw new Error("Invalid workspace session ID")
    return join(this.#directory, sessionId)
  }

  #checkStorageDirectory(directory: string, sessionId: string): void {
    if (!this.#storage || typeof directory !== "string" || !isAbsolute(directory) || resolve(directory) !== directory
      || basename(directory) !== sessionId || basename(dirname(directory)) !== this.#storage.originId) {
      throw new Error("Invalid session worktree ownership manifest")
    }
  }

  async #save(manifest: Manifest): Promise<void> {
    const directory = this.#sessionDirectory(manifest.sessionId)
    const temporary = join(directory, "manifest.tmp")
    await writeFile(temporary, JSON.stringify(manifest), { mode: 0o600 })
    await rename(temporary, join(directory, "manifest.json"))
  }

  async #removeOwned(manifest: Manifest): Promise<void> {
    // Remove from the end, preserving positional ownership names on retries.
    while (manifest.worktrees.length) {
      const worktree = manifest.worktrees[manifest.worktrees.length - 1]!
      let repositoryExists = true
      try { await stat(worktree.repository) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        // An archived checkout no longer registers with Git, so its source may
        // have been moved or deleted before the retained Session is deleted.
        repositoryExists = false
      }
      await this.#removeCheckout(worktree, repositoryExists && await this.#registered(worktree))
      if (repositoryExists && worktree.reference) await git(["--git-dir", worktree.repository, "update-ref", "-d", worktree.reference])
      manifest.worktrees.pop()
      await this.#save(manifest)
    }
    if (manifest.directory) await remove(manifest.directory, { recursive: true, force: true })
    await remove(this.#sessionDirectory(manifest.sessionId), { recursive: true, force: true })
  }

  async #registered(worktree: OwnedWorktree): Promise<boolean> {
    return await this.#registration(worktree) !== undefined
  }

  async #registration(worktree: OwnedWorktree): Promise<{ revision: string | undefined } | undefined> {
    const listing = await git(["--git-dir", worktree.repository, "worktree", "list", "--porcelain", "-z"])
    const records = listing.split("\0\0").map(entry => entry.split("\0")).find(entry =>
      entry[0]?.startsWith("worktree ") && pathsMatch(entry[0].slice("worktree ".length), worktree.path))
    return records ? { revision: records.find(record => record.startsWith("HEAD "))?.slice("HEAD ".length) } : undefined
  }

  async #removeCheckout(worktree: OwnedWorktree, registered: boolean): Promise<void> {
    if (registered) {
      try {
        await git(["--git-dir", worktree.repository, "worktree", "remove", "--force", worktree.path], 120_000)
        return
      } catch (error) {
        if (error instanceof GitPolicyError || /\blocked\b/iu.test(error instanceof Error ? error.message : String(error))) throw error
      }
    }
    await remove(worktree.path, { recursive: true, force: true })
    if (registered && await this.#registered(worktree)) {
      await git(["--git-dir", worktree.repository, "worktree", "prune"])
    }
  }
}
