import { sessionIdPages, type AgentCleanupState } from "../agent/store.ts"
import type { AgentSessions } from "../agent/sessions.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentActor, AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { GithubPullRequestQuery, GithubPullRequest } from "@deskfleet/client/central"
import type { WorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { cleanupGitEligible, cleanupSessionIdle, cleanupTimeReason } from "./cleanup-policy.ts"
import { worktreeCleanupFingerprint } from "./cleanup-inspection.ts"

const hasAnyCleanup = (cleanup: WorktreePreferences["cleanup"]) =>
  cleanup.archived || cleanup.inactive || cleanup.settled || cleanup.merged || cleanup.unchanged

const hasActiveCleanup = (cleanup: WorktreePreferences["cleanup"]) =>
  cleanup.inactive || cleanup.settled || cleanup.merged || cleanup.unchanged

interface CleanupOptions {
  agents: AgentSessions
  catalog: DaemonCatalog
  pullRequest(actor: AgentActor, query: GithubPullRequestQuery): Promise<{ pullRequest: GithubPullRequest | null }>
  now?: () => number
  report?: (sessionId: string, error: unknown) => void
}

/** Each Team registration scans only its own journal and ownership manifests. */
export class WorktreeCleanup {
  readonly #options: CleanupOptions
  #timer?: ReturnType<typeof setTimeout>
  #pending?: Promise<void>
  #closed = false

  constructor(options: CleanupOptions) { this.#options = options }

  start(): void {
    if (this.#timer || this.#closed) return
    this.#schedule(60_000)
  }

  #schedule(delay: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.run().catch(error => this.#report("settings", error)).finally(() => {
        if (!this.#closed) this.#schedule(15 * 60_000)
      })
    }, delay)
    this.#timer.unref()
  }

  #report(sessionId: string, error: unknown): void {
    if (this.#options.report) this.#options.report(sessionId, error)
    else console.error(`Could not clean up Session ${sessionId} worktree`, error)
  }

  run(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    return this.#pending ??= this.#run().finally(() => { this.#pending = undefined })
  }

  async #run(): Promise<void> {
    const { agents, catalog } = this.#options
    await agents.resumeArchiving()
    const watched = new Set(agents.presence().filter(presence => presence.userIds.length > 0).map(presence => presence.sessionId))
    const candidates = (await agents.journal.list()).filter(session =>
      session.context === "worktree"
      && session.archiveState !== "archiving"
      && (session.lifecycle === "ready" || (session.archiveState === "archived" && session.lifecycle === "provision_failed"))
      && !watched.has(session.id))
    if (candidates.length === 0) return

    const hasSessionPreferences = typeof catalog.sessionWorktreePreferences === "function"
    const hostCleanup = hasSessionPreferences ? undefined : (await catalog.getWorktreePreferences()).cleanup
    if (hostCleanup && !hasAnyCleanup(hostCleanup)) return

    const archivedCandidates: { session: AgentSessionRecord; cleanup: WorktreePreferences["cleanup"] }[] = []
    const activeCleanupById = new Map<string, WorktreePreferences["cleanup"]>()
    for (const session of candidates) {
      if (this.#closed) return
      let cleanup: WorktreePreferences["cleanup"]
      try {
        cleanup = hostCleanup ?? (await catalog.sessionWorktreePreferences(session.id)).cleanup
      } catch (error) {
        this.#report(session.id, error)
        continue
      }
      if (session.archiveState === "archived") {
        if (cleanup.archived) archivedCandidates.push({ session, cleanup })
      } else if (session.archiveState === "active" && hasActiveCleanup(cleanup)) {
        activeCleanupById.set(session.id, cleanup)
      }
    }

    for (const { session, cleanup } of archivedCandidates) {
      if (this.#closed) return
      try {
        if (agents.presence().some(presence => presence.sessionId === session.id && presence.userIds.length)) continue
        const inspection = await catalog.inspectSessionWorktreeCleanup(session.id, cleanup.keepLocalChanges)
        if (!inspection?.hasCheckouts || inspection.protected) continue
        if (this.#closed) return
        await agents.cleanupWorktree(session.id, session.lastEventSeq, cleanup)
      } catch (error) { this.#report(session.id, error) }
    }

    const activeIds = [...activeCleanupById.keys()]
    if (activeIds.length === 0) return
    for (const page of sessionIdPages(activeIds)) {
      if (this.#closed) return
      const states = await this.#loadCleanupStates(page)
      for (const state of states) {
        if (this.#closed) return
        const { session } = state
        const cleanup = activeCleanupById.get(session.id)
        if (!cleanup) continue
        try {
          if (!cleanupSessionIdle(state) || agents.presence().some(presence => presence.sessionId === session.id && presence.userIds.length)) continue
          const now = (this.#options.now ?? Date.now)()
          const timed = cleanupTimeReason(state, cleanup, now)
          const gitEligible = cleanupGitEligible(state, now) && (cleanup.unchanged || cleanup.merged)
          if (!timed && !gitEligible) continue
          if (!timed) await catalog.refreshSessionWorktreeDefaults(session.id)
          const inspection = await catalog.inspectSessionWorktreeCleanup(session.id, cleanup.keepLocalChanges)
          if (!inspection?.hasCheckouts || inspection.protected) continue
          const included = inspection.repositories.length > 0 && inspection.repositories.every(repository => repository.includedInDefault)
          if (!timed && !(included && (cleanup.unchanged || cleanup.merged && await this.#merged(state, inspection.repositories.map(repo => repo.path))))) continue
          if (this.#closed) return
          await agents.cleanupWorktree(session.id, session.lastEventSeq, cleanup, timed ? undefined : worktreeCleanupFingerprint(inspection))
        } catch (error) { this.#report(session.id, error) }
      }
    }
  }

  async #loadCleanupStates(page: string[]): Promise<AgentCleanupState[]> {
    const { agents } = this.#options
    try {
      return await agents.journal.cleanupStates(page)
    } catch {
      // A damaged row must not prevent cleanup for the rest of the registration.
      const states: AgentCleanupState[] = []
      for (const id of page) {
        if (this.#closed) return states
        try { states.push(...await agents.journal.cleanupStates([id])) } catch (error) { this.#report(id, error) }
      }
      return states
    }
  }

  async #merged(state: AgentCleanupState, paths: string[]): Promise<boolean> {
    const actor = state.firstUserActor
    if (!actor || actor.kind !== "user" || !actor.userId) return false
    const branches = await this.#options.catalog.checkoutGithubBranches(paths)
    if (!branches.length) return false
    const groups = new Map<string, typeof branches>()
    for (const branch of branches) {
      const key = `${branch.headRepository}\0${branch.branch}`
      groups.set(key, [...groups.get(key) ?? [], branch])
    }
    for (const group of groups.values()) {
      let merged = false
      for (const branch of group) {
        const [owner, repo] = branch.repository.split("/")
        const headOwner = branch.headRepository.split("/")[0]
        if (!owner || !repo || !headOwner) continue
        const result = await this.#options.pullRequest(actor, { owner, repo, headOwner, branch: branch.branch })
        if (result.pullRequest?.state === "merged") { merged = true; break }
      }
      if (!merged) return false
    }
    return true
  }

  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    await this.#pending
  }
}
