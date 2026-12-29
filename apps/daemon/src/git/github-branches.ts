import { access, readdir, readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import type { GitPolicyPreflight } from "@deskfleet/native"
import type { CatalogDirectory, CatalogSnapshot, GitHubBranch, SessionGitHubBranches } from "@deskfleet/protocol/catalog"
import { tryGitText } from "./client.ts"
import { checkoutRoot, inspectGitPolicy } from "./execution.ts"
import { GitHubBranchWatches, type WatchDirectory } from "./github-branch-watches.ts"

export interface GitHubRemoteOptions {
  /** Additional GitHub / GitHub Enterprise hostnames recognized alongside github.com. */
  hosts?: Iterable<string>
  /** Optional SSH host-alias resolver mapping an SSH Host alias to its configured HostName. */
  resolveSshHost?: (host: string) => string | undefined
}

interface SshHostRule {
  patterns: string[]
  guard?: string[]
  hostName: string
}

const MAX_SSH_INCLUDE_DEPTH = 4

function configuredGithubHosts(hosts?: Iterable<string>): Set<string> {
  const allowed = new Set<string>(["github.com"])
  for (const entry of hosts ?? (process.env.DESKFLEET_GITHUB_HOSTS?.split(/[\s,]+/u) ?? [])) {
    const normalized = entry.trim().toLowerCase().replace(/^https?:\/\//u, "").replace(/\/.*$/u, "")
    if (normalized && normalized !== "." && normalized !== ".." && /^[a-z0-9.-]+$/u.test(normalized)) allowed.add(normalized)
  }
  return allowed
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".")}$`, "iu")
}

function matchesHostPatterns(host: string, patterns: string[]): boolean {
  let matched = false
  for (const pattern of patterns) {
    if (!pattern) continue
    if (pattern.startsWith("!")) {
      if (globToRegExp(pattern.slice(1)).test(host)) return false
    } else if (globToRegExp(pattern).test(host)) {
      matched = true
    }
  }
  return matched
}

function tokenizeSshDirective(line: string): [string, string[]] | undefined {
  const match = /^\s*([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.*)$/u.exec(line)
  if (!match || line.trimStart().startsWith("#")) return undefined
  const args = Array.from(match[2]!.matchAll(/"([^"]*)"|(\S+)/gu), token => token[1] ?? token[2]!)
  return args.length ? [match[1]!.toLowerCase(), args] : undefined
}

function buildSshHostResolver(rules: SshHostRule[]): (host: string) => string | undefined {
  return (host: string) => {
    const target = host.toLowerCase()
    for (const rule of rules) {
      if (rule.guard && !matchesHostPatterns(target, rule.guard)) continue
      if (matchesHostPatterns(target, rule.patterns)) {
        return rule.hostName.replace(/%(%|h)/gu, (_, token: string) => token === "h" ? target : "%").toLowerCase()
      }
    }
    return undefined
  }
}

async function parseSshDirectives(
  content: string,
  rules: SshHostRule[],
  guard?: string[],
  onInclude?: (patterns: string[], nextGuard?: string[]) => Promise<void>,
): Promise<void> {
  let activePatterns: string[] | undefined = ["*"]
  for (const line of content.split(/\r?\n/u)) {
    const directive = tokenizeSshDirective(line)
    if (!directive) continue
    const [keyword, args] = directive
    if (keyword === "host") activePatterns = args
    else if (keyword === "match") activePatterns = undefined
    else if (keyword === "include" && activePatterns && onInclude) {
      await onInclude(args, activePatterns.length === 1 && activePatterns[0] === "*" ? guard : activePatterns)
    } else if (keyword === "hostname" && activePatterns && args[0]) {
      rules.push({ patterns: activePatterns, ...(guard ? { guard } : {}), hostName: args[0] })
    }
  }
}

/** Parse OpenSSH Host/HostName directives into a first-match-wins alias resolver. */
export function parseSshConfig(content: string): (host: string) => string | undefined {
  const rules: SshHostRule[] = []
  void parseSshDirectives(content, rules)
  return buildSshHostResolver(rules)
}

async function expandIncludePattern(pattern: string, sshDir: string): Promise<string[]> {
  const expanded = pattern.startsWith("~/") || pattern === "~"
    ? join(homedir(), pattern.slice(2))
    : isAbsolute(pattern) ? pattern : resolve(sshDir, pattern)
  if (!/[*?]/u.test(expanded)) return [expanded]
  const directory = dirname(expanded)
  if (/[*?]/u.test(directory)) return []
  const matcher = globToRegExp(basename(expanded))
  return (await readdir(directory).catch(() => [] as string[]))
    .filter(name => matcher.test(name)).sort().map(name => join(directory, name))
}

async function collectSshRules(
  filePath: string,
  sshDir: string,
  rules: SshHostRule[],
  visited: Set<string>,
  depth: number,
  guard?: string[],
): Promise<void> {
  if (depth > MAX_SSH_INCLUDE_DEPTH) return
  const canonical = await realpath(filePath).catch(() => undefined)
  if (!canonical || visited.has(canonical)) return
  visited.add(canonical)
  const content = await readFile(canonical, "utf8").catch(() => undefined)
  if (!content) return
  await parseSshDirectives(content, rules, guard, async (patterns, nextGuard) => {
    for (const pattern of patterns) {
      for (const target of await expandIncludePattern(pattern, sshDir)) {
        await collectSshRules(target, sshDir, rules, visited, depth + 1, nextGuard)
      }
    }
  })
}

/** Load OpenSSH Host/HostName mappings (including Include files) without spawning ssh. */
export async function loadSshHostResolver(configPath = join(homedir(), ".ssh", "config")): Promise<(host: string) => string | undefined> {
  const rules: SshHostRule[] = []
  await collectSshRules(configPath, dirname(configPath), rules, new Set(), 0)
  return buildSshHostResolver(rules)
}

function parseRemote(remote: string): { host: string; path: string; ssh: boolean } | undefined {
  if (remote.includes("://")) {
    try {
      const url = new URL(remote)
      if (!["https:", "ssh:", "git:"].includes(url.protocol) || url.search || url.hash) return
      if (url.protocol !== "ssh:" && url.port) return
      return { host: url.hostname.toLowerCase(), path: url.pathname.replace(/^\//u, ""), ssh: url.protocol === "ssh:" }
    } catch { return }
  }
  // SCP-style SSH syntax: [user@]host:path (reject single-character Windows drive letters).
  const scp = /^(?:[^@/:]+@)?([A-Za-z0-9._-]{2,}):([^?#]+)$/u.exec(remote)
  if (!scp) return
  return { host: scp[1]!.toLowerCase(), path: scp[2]!, ssh: true }
}

/** Parse GitHub / GHE remote syntax (including SSH config aliases) without retaining credentials. */
export function githubRepository(remote: string, options?: GitHubRemoteOptions): string | undefined {
  const parsed = parseRemote(remote)
  if (!parsed) return
  const hosts = configuredGithubHosts(options?.hosts)
  const isAllowedHost = (host: string) =>
    hosts.has(host) || (parsed.ssh && hosts.has("github.com") && host === "ssh.github.com")
  if (!isAllowedHost(parsed.host)) {
    const resolved = parsed.ssh ? options?.resolveSshHost?.(parsed.host)?.toLowerCase() : undefined
    if (!resolved || !isAllowedHost(resolved)) return
  }
  const repository = parsed.path.replace(/^\//u, "").replace(/\.git\/?$/iu, "").replace(/\/$/u, "")
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u.test(repository) || repository.endsWith("/.") || repository.endsWith("/..")) return
  return repository.toLowerCase()
}

interface CheckoutMetadata {
  repositories: string[]
  branches: GitHubBranch[]
}

async function metadataFromPreflight(
  root: string,
  preflight: GitPolicyPreflight,
  remoteOptions?: GitHubRemoteOptions,
): Promise<CheckoutMetadata> {
  const remotes = new Map<string, string>()
  const pushRepositories = new Map<string, string>()
  for (const remote of preflight.remotes) {
    const fetchRepo = remote.url ? githubRepository(remote.url, remoteOptions) : undefined
    const pushRepo = remote.pushUrl ? githubRepository(remote.pushUrl, remoteOptions) : undefined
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
export async function checkoutGithubBranches(
  paths: string[],
  options: { sshConfigPath?: string; githubHosts?: Iterable<string>; resolveSshHost?: (host: string) => string | undefined } = {},
): Promise<GitHubBranch[]> {
  const resolveSshHost = options.resolveSshHost ?? await loadSshHostResolver(options.sshConfigPath)
  const remoteOptions: GitHubRemoteOptions = {
    ...(options.githubHosts ? { hosts: options.githubHosts } : {}),
    resolveSshHost,
  }
  const branches = new Map<string, GitHubBranch>()
  for (const path of paths) {
    const preflight = await inspectGitPolicy(path)
    for (const branch of (await metadataFromPreflight(preflight.workdir ?? path, preflight, remoteOptions)).branches) {
      branches.set(JSON.stringify(branch), branch)
    }
  }
  return [...branches.values()]
}

interface Directory {
  path: string
  owners: Set<string>
  checkout?: Checkout
  running: boolean
  again: boolean
}

interface Checkout {
  root: string
  directories: Set<Directory>
  watches: GitHubBranchWatches
  metadata: CheckoutMetadata
  refreshing: boolean
  timer?: ReturnType<typeof setTimeout>
}

async function resolveRoot(path: string): Promise<string> {
  const directory = await realpath(path)
  return checkoutRoot(directory).catch(() => directory)
}

interface ObservationHooks {
  resolveRoot?: typeof resolveRoot
  watch?: WatchDirectory
  sshConfigPath?: string
  githubHosts?: Iterable<string>
  resolveSshHost?: (host: string) => string | undefined
}

const MAX_CONCURRENT_PROBES = 4
const EMPTY: CheckoutMetadata = { repositories: [], branches: [] }

/** Project only current catalog paths, without awaiting filesystem or Git discovery. */
export class GitHubBranches {
  readonly #directories = new Map<string, Directory>()
  readonly #checkouts = new Map<string, Checkout>()
  readonly #queue = new Set<Directory>()
  readonly #changed: () => void
  readonly #hooks: ObservationHooks
  readonly #dirty = new Set<Directory>()
  #notifyTimer?: ReturnType<typeof setTimeout>
  #running = 0
  #closed = false
  #revision = 0

  constructor(changed: () => void, hooks: ObservationHooks = {}) {
    this.#changed = changed
    this.#hooks = hooks
  }

  snapshot(catalog: Pick<CatalogSnapshot, "workspaces" | "sessions">, inactive = new Set<string>(), revision = this.#revision + 1) {
    // An older native catalog read may finish after a newer one removed a path.
    const reconcile = !this.#closed && revision > this.#revision
    if (reconcile) {
      this.#revision = revision
      for (const entry of this.#directories.values()) entry.owners.clear()
    }
    const worktrees = [...catalog.sessions, ...catalog.workspaces.flatMap(workspace => workspace.worktrees)]
      .filter(worktree => worktree.sessionId && !inactive.has(worktree.sessionId))
    const metadataFor = (owner: string, directories: CatalogDirectory[]) => directories.map(({ path }) => {
      let entry = this.#directories.get(path)
      if (!reconcile) return entry?.owners.has(owner) ? entry.checkout?.metadata ?? EMPTY : EMPTY
      if (!entry) {
        entry = { path, owners: new Set(), running: false, again: false }
        this.#directories.set(path, entry)
      }
      entry.owners.add(owner)
      return entry.checkout?.metadata ?? EMPTY
    })
    const workspaceGithubRepositories: NonNullable<CatalogSnapshot["workspaceGithubRepositories"]> = []
    for (const workspace of catalog.workspaces) {
      const main = workspace.worktrees.find(worktree => !worktree.sessionId)
      if (!main) continue
      const repositories = [...new Set(metadataFor(`workspace:${workspace.id}`, main.directories).flatMap(entry => entry.repositories))]
      if (repositories.length) workspaceGithubRepositories.push({ workspaceId: workspace.id, repositories })
    }
    const githubBranches: SessionGitHubBranches[] = []
    for (const worktree of worktrees) {
      const repositories = new Map<string, GitHubBranch>()
      for (const checkout of metadataFor(`session:${worktree.sessionId}`, worktree.directories)) {
        for (const branch of checkout.branches) repositories.set(JSON.stringify(branch), branch)
      }
      if (repositories.size) githubBranches.push({ sessionId: worktree.sessionId!, repositories: [...repositories.values()] })
    }
    if (reconcile) {
      for (const entry of this.#directories.values()) if (!entry.owners.size) this.#release(entry)
      // A new snapshot also reconciles missed git init, remote edits and .git removal.
      for (const entry of this.#directories.values()) this.#enqueue(entry)
    }
    return { githubBranches, workspaceGithubRepositories }
  }

  #enqueue(entry: Directory): void {
    if (entry.running) { entry.again = true; return }
    this.#queue.add(entry)
    this.#drain()
  }

  #drain(): void {
    while (this.#running < MAX_CONCURRENT_PROBES && this.#queue.size) {
      const entry = this.#queue.values().next().value!
      this.#queue.delete(entry)
      this.#running++
      entry.running = true
      void this.#probe(entry).catch(() => {
        // GitHub metadata is optional. A later snapshot can retry this checkout.
      }).finally(() => {
        this.#running--
        entry.running = false
        if (entry.again && this.#directories.get(entry.path) === entry) {
          entry.again = false
          this.#queue.add(entry)
        }
        this.#drain()
      })
    }
  }

  async #probe(entry: Directory): Promise<void> {
    const root = await (this.#hooks.resolveRoot ?? resolveRoot)(entry.path).catch(() => undefined)
    if (this.#directories.get(entry.path) !== entry) return
    if (entry.checkout?.root !== root) {
      const previous = entry.checkout?.metadata ?? EMPTY
      this.#detach(entry)
      if (root) {
        entry.checkout = this.#checkouts.get(root) ?? this.#create(root)
        entry.checkout.directories.add(entry)
      }
      if (JSON.stringify(previous) !== JSON.stringify(entry.checkout?.metadata ?? EMPTY)) this.#notify(entry)
    }
    const checkout = entry.checkout
    if (!checkout || checkout.refreshing) return
    checkout.refreshing = true
    try { await this.#refresh(checkout) } finally {
      checkout.refreshing = false
      // The directory carrying a coalesced refresh can disappear while another
      // directory still shares the same checkout. Hand off its missed invalidations.
      if (!checkout.directories.has(entry) && checkout.directories.size) {
        this.#enqueue(checkout.directories.values().next().value!)
      }
    }
  }

  #create(root: string): Checkout {
    const checkout: Checkout = {
      root, metadata: EMPTY, directories: new Set(), refreshing: false,
      watches: new GitHubBranchWatches(root, () => {
        if (checkout.timer) return
        checkout.timer = setTimeout(() => {
          checkout.timer = undefined
          for (const entry of checkout.directories) this.#enqueue(entry)
        }, 100)
        checkout.timer.unref()
      }, this.#hooks.watch),
    }
    this.#checkouts.set(root, checkout)
    return checkout
  }

  async #refresh(checkout: Checkout): Promise<void> {
    const paths = new Set([checkout.root])
    let preflight: GitPolicyPreflight | undefined
    try {
      // A plain Workspace directory only needs a watch for a future git init.
      await access(join(checkout.root, ".git"))
      preflight = await inspectGitPolicy(checkout.root)
      paths.add(preflight.gitDirectory)
      paths.add(preflight.commonDirectory)
      if (preflight.refStorage === "reftable") paths.add(join(preflight.gitDirectory, "reftable"))
    } catch { /* A directory Session can acquire a repository later. */ }
    if (!checkout.directories.size) return
    checkout.watches.update(paths)
    const remoteOptions: GitHubRemoteOptions | undefined = preflight ? {
      ...(this.#hooks.githubHosts ? { hosts: this.#hooks.githubHosts } : {}),
      resolveSshHost: this.#hooks.resolveSshHost ?? await loadSshHostResolver(this.#hooks.sshConfigPath),
    } : undefined
    const next = preflight ? await metadataFromPreflight(checkout.root, preflight, remoteOptions).catch(() => EMPTY) : EMPTY
    if (JSON.stringify(next) === JSON.stringify(checkout.metadata)) return
    checkout.metadata = next
    for (const entry of checkout.directories) this.#notify(entry)
  }

  #notify(entry: Directory): void {
    this.#dirty.add(entry)
    if (this.#notifyTimer) return
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined
      if (!this.#dirty.size) return
      this.#dirty.clear()
      this.#changed()
    }, 50)
    this.#notifyTimer.unref()
  }

  #detach(entry: Directory): void {
    const checkout = entry.checkout
    if (!checkout) return
    entry.checkout = undefined
    checkout.directories.delete(entry)
    if (checkout.directories.size) return
    clearTimeout(checkout.timer)
    checkout.watches.close()
    this.#checkouts.delete(checkout.root)
  }

  #release(entry: Directory): void {
    this.#directories.delete(entry.path)
    this.#queue.delete(entry)
    this.#dirty.delete(entry)
    this.#detach(entry)
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#notifyTimer)
    for (const entry of this.#directories.values()) this.#release(entry)
  }
}
