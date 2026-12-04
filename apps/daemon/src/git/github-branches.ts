import { watch, type FSWatcher } from "node:fs"
import { access, realpath } from "node:fs/promises"
import { join } from "node:path"
import type { GitPolicyPreflight } from "@deskfleet/native"
import type { CatalogDirectory, CatalogSnapshot, GitHubBranch, SessionGitHubBranches } from "@deskfleet/protocol/catalog"
import { tryGitText } from "./client.ts"
import { checkoutRoot, inspectGitPolicy } from "./execution.ts"

/** Parse public GitHub remote syntax without retaining embedded credentials. */
export function githubRepository(remote: string): string | undefined {
  const scp = /^(?:[^@/:]+@)?github\.com:([^?#]+)$/iu.exec(remote)
  let path = scp?.[1]
  if (!path) {
    try {
      const url = new URL(remote)
      if (url.hostname.toLowerCase() !== "github.com" || !["https:", "ssh:", "git:"].includes(url.protocol) || url.port || url.search || url.hash) return
      path = url.pathname.replace(/^\//u, "")
    } catch { return }
  }
  const repository = path.replace(/\.git\/?$/iu, "").replace(/\/$/u, "")
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u.test(repository) || repository.endsWith("/.") || repository.endsWith("/..")) return
  return repository.toLowerCase()
}

interface CheckoutMetadata {
  repositories: string[]
  branches: GitHubBranch[]
}

async function metadataFromPreflight(root: string, preflight: GitPolicyPreflight): Promise<CheckoutMetadata> {
  const remotes = new Map<string, string>()
  const pushRepositories = new Map<string, string>()
  for (const remote of preflight.remotes) {
    const fetchRepo = remote.url ? githubRepository(remote.url) : undefined
    const pushRepo = remote.pushUrl ? githubRepository(remote.pushUrl) : undefined
    if (fetchRepo) remotes.set(remote.name, fetchRepo)
    if (pushRepo) pushRepositories.set(remote.name, pushRepo)
  }
  const repositories = [...new Set([...remotes.values(), ...pushRepositories.values()])].sort()
  const reference = preflight.refStorage === "reftable"
    ? (await tryGitText(root, ["symbolic-ref", "--quiet", "HEAD"])) ?? ""
    : preflight.headRef ?? ""
  if (!reference.startsWith("refs/heads/")) return { repositories, branches: [] }
  const branch = reference.slice("refs/heads/".length)
  const branchConfig = preflight.branchConfigs.find(entry => entry.name === branch)
  const upstream = branchConfig?.remote
  const pushRemote = branchConfig?.pushRemote ?? preflight.remotePushDefault
  const headRemote = pushRemote ?? (upstream && remotes.has(upstream) ? upstream : undefined)
    ?? (remotes.has("origin") ? "origin" : remotes.keys().next().value)
  const headRepository = headRemote && (pushRepositories.get(headRemote) ?? remotes.get(headRemote))
  if (!headRepository) return { repositories, branches: [] }
  const merge = branchConfig?.merge
  const pushesCurrentName = ["current", "matching"].includes(preflight.pushDefault ?? "")
  const headBranch = !pushesCurrentName && headRemote === upstream && merge?.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : branch
  return { repositories, branches: [...new Set(remotes.values())].sort().map(repository => ({ repository, headRepository, branch: headBranch })) }
}

/** Read current branch identity for the candidate checkouts immediately before a merged-PR cleanup. */
export async function checkoutGithubBranches(paths: string[]): Promise<GitHubBranch[]> {
  const branches = new Map<string, GitHubBranch>()
  for (const path of paths) {
    const preflight = await inspectGitPolicy(path)
    for (const branch of (await metadataFromPreflight(preflight.workdir ?? path, preflight)).branches) {
      branches.set(JSON.stringify(branch), branch)
    }
  }
  return [...branches.values()]
}

interface Checkout {
  root: string
  watchers: Map<string, FSWatcher>
  metadata: CheckoutMetadata
  pending?: Promise<void>
  timer?: ReturnType<typeof setTimeout>
  again: boolean
  /** Latched across coalesced refreshes so a notify=true waiter is not dropped. */
  notify: boolean
  closed: boolean
}

/** Observe GitHub remotes and branch identity without scanning working files. */
export class GitHubBranches {
  readonly #checkouts = new Map<string, Checkout>()
  readonly #changed: () => void
  #closed = false

  constructor(changed: () => void) { this.#changed = changed }

  async snapshot(catalog: Pick<CatalogSnapshot, "workspaces" | "sessions">, inactive = new Set<string>()) {
    const worktrees = [...catalog.sessions, ...catalog.workspaces.flatMap(workspace => workspace.worktrees)]
      .filter(worktree => worktree.sessionId && !inactive.has(worktree.sessionId))
    const used = new Set<string>()
    const resolved = new Map<string, Promise<Checkout | undefined>>()
    const metadataFor = async (directories: CatalogDirectory[]) => {
      const metadata: CheckoutMetadata[] = []
      for (const directory of directories) {
        let pending = resolved.get(directory.path)
        if (!pending) {
          pending = this.#checkout(directory.path)
          resolved.set(directory.path, pending)
        }
        const checkout = await pending
        if (!checkout) continue
        used.add(checkout.root)
        await checkout.pending
        metadata.push(checkout.metadata)
      }
      return metadata
    }
    const workspaceGithubRepositories: NonNullable<CatalogSnapshot["workspaceGithubRepositories"]> = []
    for (const workspace of catalog.workspaces) {
      const main = workspace.worktrees.find(worktree => !worktree.sessionId)
      if (!main) continue
      const metadata = await metadataFor(main.directories)
      const repositories = [...new Set(metadata.flatMap(entry => entry.repositories))]
      if (repositories.length) workspaceGithubRepositories.push({ workspaceId: workspace.id, repositories })
    }
    const githubBranches: SessionGitHubBranches[] = []
    for (const worktree of worktrees) {
      const repositories = new Map<string, GitHubBranch>()
      for (const checkout of await metadataFor(worktree.directories)) {
        for (const branch of checkout.branches) repositories.set(JSON.stringify(branch), branch)
      }
      if (repositories.size) githubBranches.push({ sessionId: worktree.sessionId!, repositories: [...repositories.values()] })
    }
    for (const [root, checkout] of this.#checkouts) if (!used.has(root)) {
      this.#release(checkout)
      this.#checkouts.delete(root)
    }
    return { githubBranches, workspaceGithubRepositories }
  }

  async #checkout(path: string): Promise<Checkout | undefined> {
    if (this.#closed) return
    let root: string
    try {
      const directory = await realpath(path)
      root = await checkoutRoot(directory).catch(() => directory)
    } catch { return }
    // Snapshot reads must self-heal when an inotify event for git init, remote
    // edits, or .git removal is delayed or dropped under load. Retry when a
    // concurrent snapshot releases the checkout mid-refresh so owned directories
    // keep remotes and watchers instead of returning a permanent hole.
    for (let attempt = 0; attempt < 3 && !this.#closed; attempt++) {
      const existing = this.#checkouts.get(root)
      if (existing && !existing.closed) {
        await this.#refresh(existing, true)
        if (!existing.closed) return existing
        continue
      }
      const checkout: Checkout = { root, watchers: new Map(), metadata: { repositories: [], branches: [] }, again: false, notify: false, closed: false }
      this.#checkouts.set(root, checkout)
      await this.#refresh(checkout, false)
      if (!checkout.closed) return checkout
    }
  }

  #schedule(checkout: Checkout): void {
    if (checkout.closed || this.#closed) return
    if (checkout.pending) { checkout.again = true; checkout.notify = true; return }
    clearTimeout(checkout.timer)
    checkout.timer = setTimeout(() => { checkout.timer = undefined; void this.#refresh(checkout, true) }, 100)
    checkout.timer.unref()
  }

  #refresh(checkout: Checkout, notify: boolean): Promise<void> {
    if (notify) checkout.notify = true
    if (checkout.pending) {
      checkout.again = true
      return checkout.pending
    }
    checkout.pending = (async () => {
      let changed = false
      do {
        checkout.again = false
        const directories = new Set([checkout.root])
        let preflight: GitPolicyPreflight | undefined
        try {
          // A plain Workspace directory only needs a watch for a future git init.
          await access(join(checkout.root, ".git"))
          preflight = await inspectGitPolicy(checkout.root)
          directories.add(preflight.gitDirectory)
          directories.add(preflight.commonDirectory)
          if (preflight.refStorage === "reftable") directories.add(join(preflight.gitDirectory, "reftable"))
        } catch { /* A directory Session can acquire a repository later. */ }
        if (checkout.closed || this.#closed) return
        for (const [path, watcher] of checkout.watchers) if (!directories.has(path)) {
          watcher.close(); checkout.watchers.delete(path)
        }
        for (const path of directories) if (!checkout.watchers.has(path)) {
          try {
            const watcher = watch(path, (_event, filename) => {
              const name = filename?.toString()
              if (!name || (path === checkout.root ? name === ".git" : path.endsWith("reftable") || ["HEAD", "config", "config.worktree", "commondir", "reftable"].includes(name))) {
                this.#schedule(checkout)
              }
            })
            watcher.on("error", () => {
              watcher.close(); checkout.watchers.delete(path)
              this.#schedule(checkout)
            })
            checkout.watchers.set(path, watcher)
          } catch { /* Missing checkout metadata is represented by no locator. */ }
        }
        const metadata = preflight ? await metadataFromPreflight(checkout.root, preflight).catch(() => undefined) : undefined
        const next = metadata ?? { repositories: [], branches: [] }
        if (checkout.closed || this.#closed) return
        if (JSON.stringify(next) !== JSON.stringify(checkout.metadata)) {
          checkout.metadata = next
          changed = true
        }
      } while (checkout.again && !checkout.closed && !this.#closed)
      // Emit once for the coalesced refresh so a notify=true waiter is not lost
      // when an earlier iteration updated metadata under notify=false.
      if (changed && checkout.notify && !checkout.closed && !this.#closed) {
        checkout.notify = false
        this.#changed()
      }
    })().finally(() => { checkout.pending = undefined })
    return checkout.pending
  }

  #release(checkout: Checkout): void {
    checkout.closed = true
    clearTimeout(checkout.timer)
    for (const watcher of checkout.watchers.values()) watcher.close()
    checkout.watchers.clear()
  }

  close(): void {
    this.#closed = true
    for (const checkout of this.#checkouts.values()) this.#release(checkout)
    this.#checkouts.clear()
  }
}
