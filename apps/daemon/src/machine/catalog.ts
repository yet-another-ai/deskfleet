import { mkdir, stat } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { openCatalog, type NativeCatalog } from "@deskfleet/native"
import type { AgentSessionContext, AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { CatalogDirectory, CatalogEvent, CatalogMethods, CatalogRequest, CatalogSnapshot } from "@deskfleet/protocol/catalog"
import { resolveCheckoutRoot } from "../git/client.ts"
import { checkoutGithubBranches, GitHubBranches } from "../git/github-branches.ts"
import type { GitPreparedRevision } from "@deskfleet/protocol/git"
import { SessionAttachments } from "../agent/attachments.ts"
import { ManagedSessionWorktrees } from "../worktrees/session-worktrees.ts"
import { readEffectiveWorktreePreferences, readWorktreeRoot } from "./host-settings.ts"
import type { LocalChangesProtection } from "@deskfleet/protocol/worktree-preferences"

/** The daemon owns this machine's persistent catalog, independently of its clients. */
export class DaemonCatalog {
  readonly attachments: SessionAttachments
  readonly registrationDirectory: string
  readonly #hostDirectory: string
  readonly #hostWorkspaceDirectory: string
  readonly #listeners = new Set<(event: CatalogEvent) => void>()
  readonly #releasing = new Set<(worktreeId: string) => Promise<void>>()
  readonly #github = new GitHubBranches(() => this.changed())
  #snapshotRevision = 0
  #catalog: NativeCatalog | undefined
  #sessions: ManagedSessionWorktrees | undefined

  constructor(directory: string, hostDirectory = directory, hostWorkspaceDirectory = hostDirectory) {
    this.registrationDirectory = directory
    this.#hostDirectory = hostDirectory
    this.#hostWorkspaceDirectory = hostWorkspaceDirectory
    const attachmentDirectory = hostWorkspaceDirectory === hostDirectory
      ? directory
      : resolve(hostWorkspaceDirectory, relative(hostDirectory, directory))
    this.attachments = new SessionAttachments(attachmentDirectory, attachmentDirectory === directory ? undefined : directory)
  }

  // Called only after this daemon has acquired its discovery record.
  async init(open: typeof openCatalog = openCatalog): Promise<void> {
    this.#catalog = await open(join(this.registrationDirectory, "catalog.db"), hostname())
    const { originId } = JSON.parse(await this.#catalog.agentIdentity()) as { originId: string }
    const defaultRoot = this.#hostWorkspaceDirectory === this.#hostDirectory
      ? null
      : join(this.#hostWorkspaceDirectory, "worktrees")
    this.#sessions = new ManagedSessionWorktrees(this.#catalog, this.registrationDirectory, {
      originId,
      root: async () => {
        const configured = await readWorktreeRoot(this.#hostDirectory)
        if (configured !== null || !defaultRoot) return configured
        await mkdir(defaultRoot, { recursive: true, mode: 0o700 })
        return defaultRoot
      },
    })
  }

  onChange(listener: (event: CatalogEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Resources owned by a Session's Worktree, such as its terminals, end before the Worktree is removed. */
  onSessionRelease(listener: (worktreeId: string) => Promise<void>): () => void {
    this.#releasing.add(listener)
    return () => this.#releasing.delete(listener)
  }

  /** The Worktree a Session owns, if its context was provisioned. */
  async sessionWorktree(sessionId: string) {
    const snapshot = await this.native.snapshot()
    return snapshot.workspaces.flatMap(workspace => workspace.worktrees).find(worktree => worktree.sessionId === sessionId)
      ?? snapshot.sessions.find(worktree => worktree.sessionId === sessionId)
  }

  /**
   * Resolve Git trust and hook policy for a Session (or one specific target checkout).
   *
   * - Untrusted Workspace-owned Sessions (`worktree.workspaceId !== undefined` and
   *   `!owningWorkspace.trusted`) return `workspaceTrusted: false, allowWrite: false`
   *   so commits/pushes prompt for Workspace trust.
   * - Trusted Workspace-owned Sessions always keep `workspaceTrusted: true` and
   *   `allowWrite: true` (even when paired with non-Git directories or external `cwd`s),
   *   while evaluating `allowHooks` per checkout root.
   * - Local hooks and project config (`allowHooks`) are trusted ONLY for Git checkouts
   *   whose canonical `resolveCheckoutRoot(...)` equals a generated Session worktree
   *   of that trusted Workspace or a configured main directory's checkout root in a
   *   `trusted: true` Workspace on this registration. Nested repositories inside a
   *   trusted directory and prepended external `cwd` checkouts stay hookless
   *   (`allowWrite: true, allowHooks: false`).
   */
  async resolveSessionGitTrust(
    sessionId: string,
    targetDirectory?: string,
  ): Promise<{ workspaceTrusted: boolean; allowWrite: boolean; allowHooks: boolean }> {
    const snapshot = await this.native.snapshot()
    const ownedWorktree = snapshot.workspaces.flatMap(workspace => workspace.worktrees).find(entry => entry.sessionId === sessionId)
    const owningWorkspace = ownedWorktree?.workspaceId
      ? snapshot.workspaces.find(entry => entry.id === ownedWorktree.workspaceId)
      : undefined
    if (ownedWorktree?.workspaceId && !owningWorkspace?.trusted) {
      return { workspaceTrusted: false, allowWrite: false, allowHooks: false }
    }

    const trustedRoots = await collectTrustedCheckoutRoots(
      snapshot.workspaces,
      owningWorkspace?.trusted && this.#sessions ? await this.#sessions.generatedWorktreePaths(sessionId) : [],
    )
    const isTrustedCheckout = async (directoryPath: string): Promise<boolean> => {
      if (!trustedRoots.size) return false
      const root = await resolveCheckoutRoot(directoryPath).catch(() => null)
      return Boolean(root && trustedRoots.has(normalizeCheckoutKey(root)))
    }

    if (targetDirectory !== undefined) {
      const hooksTrusted = await isTrustedCheckout(targetDirectory)
      return { workspaceTrusted: owningWorkspace ? true : hooksTrusted, allowWrite: true, allowHooks: hooksTrusted }
    }

    const sessionWorktree = ownedWorktree ?? snapshot.sessions.find(entry => entry.sessionId === sessionId)
    const directories = sessionWorktree?.directories ?? []
    const allHooksTrusted = directories.length > 0 && (await Promise.all(directories.map(dir => isTrustedCheckout(dir.path)))).every(Boolean)
    return { workspaceTrusted: owningWorkspace ? true : allHooksTrusted, allowWrite: true, allowHooks: allHooksTrusted }
  }

  /** Whether the Session (or a specific checkout directory in it) trusts local Git hooks and project config. */
  async isSessionWorkspaceTrusted(sessionId: string, targetDirectory?: string): Promise<boolean> {
    return (await this.resolveSessionGitTrust(sessionId, targetDirectory)).allowHooks
  }

  /** A Session-owned Worktree by its catalog ID, including machine-scoped Sessions without a Workspace. */
  async sessionWorktreeById(worktreeId: string) {
    const snapshot = await this.native.snapshot()
    const worktree = snapshot.workspaces.flatMap(workspace => workspace.worktrees).find(value => value.id === worktreeId)
      ?? snapshot.sessions.find(value => value.id === worktreeId)
    return worktree?.sessionId ? worktree : undefined
  }

  get native(): NativeCatalog {
    if (!this.#catalog) throw new Error("Local catalog is not available")
    return this.#catalog
  }

  async snapshot(): Promise<CatalogSnapshot> {
    const revision = ++this.#snapshotRevision
    const [snapshot, records] = await Promise.all([this.native.snapshot(), this.native.agentList()])
    const sessions = JSON.parse(records) as AgentSessionRecord[]
    const inactive = new Set(sessions
      .filter(session => session.archiveState !== "active" || session.lifecycle !== "ready").map(session => session.id))
    const sessionArchiveStates: NonNullable<CatalogSnapshot["sessionArchiveStates"]> = {}
    for (const session of sessions) {
      if (session.lifecycle === "deleting") continue
      sessionArchiveStates[session.id] = { archiveState: session.archiveState, lastEventSeq: session.lastEventSeq }
    }
    return {
      ...snapshot,
      sessionIds: sessions.map(session => session.id),
      sessionArchiveStates,
      ...this.#github.snapshot(snapshot, inactive, revision),
    }
  }

  async provisionSession(id: string, workspaceId: string | undefined, context: AgentSessionContext, baseBranch?: string, baseRevisions?: GitPreparedRevision[], cwd?: string): Promise<void> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    if (cwd !== undefined) await checkDirectories([{ path: cwd }])
    if (!workspaceId) {
      if (context !== "directory") throw new Error("Sessions without a workspace use the home directory")
      await this.native.attachSessionWorktree(id, [{ path: cwd ?? homedir() }])
    } else {
      const machineId = (await this.native.snapshot()).machineId
      const allocated = { id, machineId, workspaceId }
      if (context === "directory") await this.#sessions.useDirectories(allocated, cwd)
      else await this.#sessions.create(workspaceId, allocated, baseBranch, baseRevisions)
    }
    this.changed()
  }

  /** Retain recoverable commits before closing Session admission. */
  async prepareSessionWorktreeArchive(sessionId: string): Promise<void> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    await this.#sessions.prepareArchive(sessionId)
  }

  checkoutGithubBranches = checkoutGithubBranches

  getWorktreePreferences(projectDirectory?: string, options?: { workspaceTrusted?: boolean }) {
    return readEffectiveWorktreePreferences(this.#hostDirectory, projectDirectory, options)
  }

  async sessionWorktreePreferences(sessionId: string) {
    const worktree = await this.sessionWorktree(sessionId)
    const primary = worktree?.directories[0]?.path
    const workspaceTrusted = await this.isSessionWorkspaceTrusted(sessionId, primary)
    return this.getWorktreePreferences(primary, { workspaceTrusted })
  }

  async inspectSessionWorktreeCleanup(sessionId: string, protection: LocalChangesProtection) {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    return this.#sessions.inspectCleanup(sessionId, protection)
  }

  async cleanupSessionWorktree(sessionId: string, protection: LocalChangesProtection, expectedGit?: string): Promise<boolean> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    return this.#sessions.cleanup(sessionId, protection, expectedGit)
  }

  async refreshSessionWorktreeDefaults(sessionId: string): Promise<void> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    await this.#sessions.refreshCleanupDefaults(sessionId)
  }

  /** Release generated files while retaining the Session's catalog and history. */
  async archiveSessionWorktree(sessionId: string): Promise<void> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    const { cleanup } = await this.sessionWorktreePreferences(sessionId)
    if (cleanup.archived) {
      await this.#sessions.prepareArchive(sessionId)
      if (await this.#sessions.cleanup(sessionId, cleanup.keepLocalChanges)) return
    }
    await this.#sessions.retainArchive(sessionId)
    if (cleanup.archived) {
      const results = await this.#sessions.cleanupRemovableArtifacts(sessionId, async worktreePath => {
        const workspaceTrusted = await this.isSessionWorkspaceTrusted(sessionId, worktreePath)
        const effective = await this.getWorktreePreferences(worktreePath, { workspaceTrusted })
        return effective.cleanup.archived ? effective.cleanup.removableArtifacts : []
      })
      for (const result of results) {
        for (const failure of result.failed) {
          console.warn(`Could not remove artifact ${failure.path} in Session ${sessionId}: ${failure.error}`)
        }
      }
    }
  }

  async restoreSessionWorktree(sessionId: string): Promise<void> {
    if (!this.#sessions) throw new Error("Local catalog is not available")
    await this.#sessions.retainArchive(sessionId)
    await this.#sessions.restore(sessionId)
  }

  changed(): void {
    for (const listener of this.#listeners) listener({ kind: "catalogChanged" })
  }

  async handle(request: CatalogRequest): Promise<CatalogMethods[keyof CatalogMethods]["result"]> {
    const catalog = this.#catalog
    if (!catalog || !this.#sessions) throw new Error("Local catalog is not available")
    let result: CatalogMethods[keyof CatalogMethods]["result"]
    switch (request.method) {
      case "catalogList":
        return this.snapshot()
      case "workspaceCreate":
        await checkDirectories(request.params.directories)
        result = await catalog.createWorkspace(request.params.name, request.params.directories, request.params.trusted)
        break
      case "workspaceUpdate":
        await checkDirectories(request.params.directories)
        result = await catalog.updateWorkspace(request.params.workspaceId, request.params.name, request.params.directories, request.params.trusted)
        break
      case "workspaceDelete":
        await catalog.deleteWorkspace(request.params.workspaceId)
        result = null
        break
      case "workspaceSessionCreate":
        result = await this.#sessions.create(request.params.workspaceId)
        break
      case "workspaceSessionDestroy": {
        const worktree = await this.sessionWorktree(request.params.sessionId)
        if (worktree) for (const release of this.#releasing) await release(worktree.id)
        await this.#sessions.destroy(request.params.sessionId)
        await this.attachments.destroy(request.params.sessionId)
        result = null
        break
      }
    }
    this.changed()
    return result
  }

  async close(): Promise<void> {
    this.#github.close()
    const catalog = this.#catalog
    this.#catalog = undefined
    this.#sessions = undefined
    this.#listeners.clear()
    this.#releasing.clear()
    await catalog?.close()
  }
}

function normalizeCheckoutKey(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path
}

async function collectTrustedCheckoutRoots(
  workspaces: readonly { trusted?: boolean; worktrees: readonly { sessionId?: string; directories: readonly CatalogDirectory[] }[] }[],
  generatedSessionWorktrees: readonly string[],
): Promise<Set<string>> {
  const candidates: string[] = [...generatedSessionWorktrees]
  for (const workspace of workspaces) {
    if (!workspace.trusted) continue
    const main = workspace.worktrees.find(worktree => worktree.sessionId === undefined)
    for (const dir of main?.directories ?? []) candidates.push(dir.path)
  }
  const roots = new Set<string>()
  for (const candidate of candidates) {
    const root = await resolveCheckoutRoot(candidate).catch(() => null)
    if (root) roots.add(normalizeCheckoutKey(root))
  }
  return roots
}

async function checkDirectories(directories: CatalogDirectory[]): Promise<void> {
  for (const directory of directories) {
    if (!isAbsolute(directory.path)) throw new Error(`Directory must use an absolute path: ${directory.path}`)
    let info
    try { info = await stat(directory.path) }
    catch (error) {
      throw new Error(`Cannot access directory: ${directory.path}`, { cause: error })
    }
    if (!info.isDirectory()) throw new Error(`Not a directory: ${directory.path}`)
  }
}
