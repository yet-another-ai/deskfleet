import { watch, type FSWatcher } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { gitWatchState, type GitWatchState } from "@deskfleet/native"
import { checkIgnoredPaths } from "./client.ts"

const detail = (error: unknown) => error instanceof Error ? error.message : String(error)
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
const key = (path: string) => path.split(sep).join("/")
const within = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
const NATIVE_RECURSIVE_WATCH = process.platform === "darwin" || process.platform === "win32"
// Windows briefly denies `.git/config` while another Git process holds it (common
// during submodule add). Treat that as retryable contention, not a sticky failure.
const CONFIG_LOCK_RETRIES = 40
// Linux inotify lacks native recursive watching; cap per-directory non-recursive
// watches so an unignored tree cannot exhaust kernel watch quotas.
const MAX_DIRECTORIES = 2_048
const transientGitConfigLock = (error: unknown) => {
  const text = detail(error)
  return /unable to access .+config['"]?: Permission denied/iu.test(text)
}

export interface GitWatchHooks {
  recursive?: boolean
  watchState?: (root: string) => Promise<GitWatchState | null>
  ignoredPaths?: (root: string, paths: string[]) => Promise<Set<string>>
}

interface DirectoryWatch {
  watcher: FSWatcher
  recursive: boolean
  metadataRoot: string | undefined
}

/** OS notifications invalidate Git snapshots; Git still decides which files changed. */
export class GitWatch {
  readonly root: string
  readonly #changed: (error?: string) => void
  readonly #maxDirectories: number
  readonly #recursive: boolean
  readonly #watchState: (root: string) => Promise<GitWatchState | null>
  readonly #ignoredPaths: (root: string, paths: string[]) => Promise<Set<string>>
  readonly #directories = new Map<string, DirectoryWatch>()
  readonly #submodules = new Map<string, GitWatch>()
  readonly #nestedRepositories = new Set<string>()
  #declaredSubmodules = new Set<string>()
  #ignored = new Set<string>()
  #tracked = new Set<string>()
  #gitDirectories = new Set<string>()
  #externalIgnore: string | undefined
  #repository = false
  readonly #candidates = new Map<string, boolean>()
  #classifying = false
  readonly #closing = new AbortController()
  #timer: ReturnType<typeof setTimeout> | undefined
  #rebuilding: Promise<void> | undefined
  #again = false
  #started = false
  #error: string | undefined
  #configLockStreak = 0
  healthy = true

  constructor(root: string, changed: (error?: string) => void, maxDirectories = MAX_DIRECTORIES, hooks: GitWatchHooks = {}) {
    this.root = root
    this.#changed = changed
    this.#maxDirectories = maxDirectories
    this.#recursive = hooks.recursive ?? NATIVE_RECURSIVE_WATCH
    this.#watchState = hooks.watchState ?? gitWatchState
    this.#ignoredPaths = hooks.ignoredPaths ?? checkIgnoredPaths
  }

  get error(): string | undefined { return this.#error }
  get #closed(): boolean { return this.#closing.signal.aborted }

  async start(): Promise<void> {
    await this.#rebuild()
  }

  close(): void {
    this.#closing.abort()
    clearTimeout(this.#timer)
    for (const { watcher } of this.#directories.values()) watcher.close()
    this.#directories.clear()
    for (const watcher of this.#submodules.values()) watcher.close()
    this.#submodules.clear()
    this.#nestedRepositories.clear()
    this.#candidates.clear()
  }

  #failure(error: unknown): void {
    if (this.#closed) return
    this.healthy = false
    this.#error = `Could not watch Git changes: ${detail(error)}`
    this.#notify()
  }

  #notify(): void { if (!this.#closed) this.#changed(this.#error) }

  #schedule(): void {
    if (this.#closed) return
    if (this.#rebuilding) { this.#again = true; return }
    clearTimeout(this.#timer)
    // Only topology/ignore changes rebuild directory subscriptions, not file writes.
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.#rebuild() }, 50)
    this.#timer.unref()
  }

  /** Retry a transient config lock without reporting a sticky watcher failure. */
  async #deferConfigLock(): Promise<boolean> {
    if (this.#closed) return false
    this.#configLockStreak++
    if (this.#configLockStreak > CONFIG_LOCK_RETRIES) {
      this.#configLockStreak = 0
      return false
    }
    const delayMs = Math.min(50 * this.#configLockStreak, 500)
    return delay(delayMs, undefined, { signal: this.#closing.signal }).then(() => !this.#closed, () => false)
  }

  #metadataRoot(path: string, fallback: string | undefined): string | undefined {
    let best: string | undefined
    for (const directory of this.#gitDirectories) {
      if ((path === directory || path.startsWith(directory + sep)) && (!best || directory.length > best.length)) {
        best = directory
      }
    }
    if (best) return best
    if (fallback && (path === fallback || path.startsWith(fallback + sep))) return fallback
    return undefined
  }

  #dropNestedRepositoryEvent(path: string, event: string): boolean {
    if (event === "rename") {
      for (const nested of this.#nestedRepositories) {
        if (nested === path || nested.startsWith(path + sep) || path === join(nested, ".git")) {
          this.#nestedRepositories.delete(nested)
        }
      }
    }
    for (const nested of this.#nestedRepositories) {
      if (path === nested || path.startsWith(nested + sep)) return true
    }
    return false
  }

  #enqueueCandidate(path: string, topology: boolean): void {
    this.#candidates.set(path, topology || this.#candidates.get(path) === true)
    if (!this.#classifying) {
      this.#classifying = true
      setImmediate(() => { void this.#classify() }).unref()
    }
  }

  #event(directory: string, metadataRoot: string | undefined, event: string, filename: string | null): void {
    if (this.#closed) return
    const path = filename === null ? directory : resolve(directory, filename)
    if (directory === this.root && event === "rename" && filename === basename(this.root)) {
      this.#notify()
      void this.#topology(this.root)
      return
    }
    const metaRoot = this.#metadataRoot(path, metadataRoot)
    if (metaRoot && (metadataRoot !== undefined || path !== metaRoot)) {
      const rel = key(relative(metaRoot, path))
      if (filename !== null && rel.endsWith(".lock")) return
      const pattern = this.#gitDirectories.has(metaRoot)
        ? /^(HEAD|index|packed-refs|config|config\.worktree|commondir|refs|reftable|info)(\/|$)/u
        : /^(HEAD|objects|refs|reftable|config|commondir)(\/|$)/u
      if (filename !== null && rel !== "" && !pattern.test(rel)) return
      this.#notify()
      if (filename === null || !this.#repository || ["index", "config", "config.worktree", "commondir", "info/exclude"].includes(rel)) this.#schedule()
      else if (!this.#recursive && event === "rename") void this.#topology(path)
      return
    }
    const rel = key(relative(this.root, path))
    // A plain directory only watches its root for a later git init; ordinary
    // writes and renames cannot change Git status and must not trigger scans.
    if (!this.#repository) {
      if (filename !== null && rel !== ".git" && !rel.startsWith(".git/")) return
      if (event === "rename" && rel === ".git") this.#evict(path)
      this.#notify()
      this.#schedule()
      return
    }
    if (this.#externalIgnore && directory === dirname(this.#externalIgnore) && !within(this.root, directory) && path !== this.#externalIgnore) return
    if (path === this.#externalIgnore) {
      this.#notify()
      this.#schedule()
      return
    }
    for (const submodule of this.#submodules.keys()) {
      if (path.startsWith(submodule + sep)) return
    }
    // The metadata branch handles `.git` contents; watching its directory entry
    // on the root must only react when `.git` itself is created, replaced or removed.
    if (rel === ".git" || rel.startsWith(".git/")) {
      if (rel !== ".git") return
      if (event !== "rename" && this.#gitDirectories.has(path)) return
      if (event === "rename") this.#evict(path)
      this.#notify()
      this.#schedule()
      return
    }
    if (this.#dropNestedRepositoryEvent(path, event)) return
    const name = filename === null ? null : basename(path)
    if (name === ".gitignore") {
      const parent = dirname(path)
      if (!this.#recursive || parent === this.root || this.#tracked.has(key(relative(this.root, parent)))) {
        this.#notify()
        this.#schedule()
        return
      }
      if (this.#ignored.has(parent)) return
      this.#enqueueCandidate(path, event === "rename")
      return
    }
    if (this.#ignored.has(path) && !this.#tracked.has(rel)) return
    if (filename !== null && !this.#tracked.has(rel)) {
      this.#enqueueCandidate(path, event === "rename")
      return
    }
    this.#notify()
    if (filename === null) this.#schedule()
    else if (event === "rename") void this.#topology(path)
  }

  #evict(path: string): void {
    for (const [directory, { watcher }] of this.#directories) {
      if (directory === path || directory.startsWith(path + sep)) { watcher.close(); this.#directories.delete(directory) }
    }
  }

  async #topology(path: string): Promise<void> {
    if (this.#closed) return
    try {
      const known = this.#directories.has(path) || this.#submodules.has(path) || this.#declaredSubmodules.has(path)
      if (this.#recursive && !known) return
      if (!known && !(await lstat(path)).isDirectory()) return
      // A path can name a new inode after replacement, even if it exists again
      // by the time we process the rename. Never reuse that old directory watch.
      this.#evict(path)
      const submodule = this.#submodules.get(path)
      if (submodule) { submodule.close(); this.#submodules.delete(path) }
      this.#schedule()
    } catch (error) { if (!missing(error)) this.#failure(error) }
  }

  async #isNestedRepository(directory: string, cache: Map<string, boolean>): Promise<boolean> {
    if (this.#nestedRepositories.has(directory)) return true
    const cached = cache.get(directory)
    if (cached !== undefined) return cached
    const exists = await lstat(join(directory, ".git")).then(() => true, () => false)
    this.#closing.signal.throwIfAborted()
    cache.set(directory, exists)
    if (exists) this.#nestedRepositories.add(directory)
    return exists
  }

  async #enclosingNestedRepository(path: string, cache: Map<string, boolean>): Promise<string | undefined> {
    const rel = key(relative(this.root, path))
    if (!rel || rel.startsWith("..")) return undefined
    const parts = rel.split("/")
    let current = this.root
    let currentRel = ""
    for (let index = 0; index < parts.length - 1; index++) {
      const part = parts[index]!
      if (part === ".git") break
      current = join(current, part)
      currentRel = currentRel ? `${currentRel}/${part}` : part
      if (this.#tracked.has(currentRel) || this.#submodules.has(current)) continue
      if (await this.#isNestedRepository(current, cache)) return current
    }
    return undefined
  }

  async #classify(): Promise<void> {
    try {
      while (this.#candidates.size && !this.#closed) {
        const candidates = new Map(this.#candidates)
        this.#candidates.clear()
        try {
          const checkTargets = new Set<string>()
          for (const path of candidates.keys()) {
            checkTargets.add(basename(path) === ".gitignore" ? dirname(path) : path)
          }
          const ignored = await this.#ignoredPaths(this.root, [...checkTargets])
          if (this.#closed) return
          // Classify retries no longer always schedule a `#scan`, so clear the
          // streak here; otherwise a recovered lock reduces the next budget.
          this.#configLockStreak = 0
          const nestedCache = new Map<string, boolean>()
          let changed = false
          let rebuild = false
          for (const [path, topology] of candidates) {
            const gitignore = basename(path) === ".gitignore"
            const target = gitignore ? dirname(path) : path
            if (ignored.has(target)) {
              this.#ignored.add(target)
              continue
            }
            if (this.#recursive) {
              const nested = await this.#enclosingNestedRepository(path, nestedCache)
              if (nested && !(topology && path === join(nested, ".git"))) continue
              const rel = key(relative(this.root, path))
              if (!nested && !gitignore && !this.#tracked.has(rel) && !this.#submodules.has(path)) {
                const selfNested = await this.#isNestedRepository(path, nestedCache)
                if (selfNested && !topology) continue
              }
            }
            changed = true
            if (gitignore) rebuild = true
            else if (topology) void this.#topology(path)
          }
          if (this.#closed) return
          if (changed) this.#notify()
          if (rebuild) this.#schedule()
        } catch (error) {
          if (transientGitConfigLock(error) && await this.#deferConfigLock()) {
            // Rebind rename candidates before retrying: a follow-up `#scan` alone
            // would reuse the old directory inode watch and miss later edits.
            for (const [path, topology] of candidates) {
              this.#candidates.set(path, this.#candidates.get(path) === true || topology)
              if (topology) void this.#topology(path)
            }
            continue
          }
          throw error
        }
      }
    } catch (error) { this.#failure(error) }
    finally { this.#classifying = false }
  }

  #watch(directory: string, metadataRoot: string | undefined, recursive: boolean, wanted?: Set<string>): void {
    if (this.#closed) return
    const existing = this.#directories.get(directory)
    if (existing) {
      if (existing.recursive === recursive && existing.metadataRoot === metadataRoot) {
        wanted?.add(directory)
        return
      }
      existing.watcher.close()
      this.#directories.delete(directory)
    }
    const watcher = watch(directory, { persistent: false, ...(recursive ? { recursive: true } : {}) }, (event, filename) => {
      this.#event(directory, metadataRoot, event, filename)
    })
    watcher.on("error", error => {
      watcher.close()
      if (this.#directories.get(directory)?.watcher === watcher) this.#directories.delete(directory)
      this.#failure(error)
    })
    this.#directories.set(directory, { watcher, recursive, metadataRoot })
    wanted?.add(directory)
  }

  async #rebuild(): Promise<void> {
    if (this.#closed) return
    if (this.#rebuilding) { this.#again = true; return this.#rebuilding }
    const pending = (async () => {
      do {
        this.#again = false
        try {
          await this.#scan()
          if (this.#closed) return
          this.#configLockStreak = 0
          // Writes while a new directory was being discovered must not leave a
          // snapshot cached from before its OS watch became active.
          if (this.#started) this.#notify()
          this.#started = true
        } catch (error) {
          if (this.#closed) return
          if (transientGitConfigLock(error) && await this.#deferConfigLock()) {
            this.#again = true
            continue
          }
          this.#failure(error)
        }
      } while (this.#again && !this.#closed)
    })()
    this.#rebuilding = pending
    try { await pending } finally { this.#rebuilding = undefined }
  }

  async #scan(): Promise<void> {
    // A filesystem call already in flight can outlive the last subscriber.
    // Stop at its completion before starting more I/O or attaching child watches.
    const wanted = new Set<string>()
    const physicalRoot = await realpath(this.root).catch(() => this.root)
    if (this.#closed) return
    const toRootPath = (physicalPath: string) =>
      within(physicalRoot, physicalPath) ? resolve(this.root, relative(physicalRoot, physicalPath)) : physicalPath

    // Subscribe before discovery so a concurrent git init/file creation causes
    // another pass instead of disappearing in the initial snapshot race.
    // Plain directories stay non-recursive so broad roots never watch subtrees.
    this.#watch(this.root, undefined, this.#recursive && this.#repository, wanted)
    let state = await this.#watchState(this.root)
    if (this.#closed) return
    let pendingGit: string | undefined
    if (!state) {
      // Non-recursive root watches only see mkdir(".git"), not the later HEAD
      // write that completes git init. Watch an incomplete .git directory too.
      const candidate = await realpath(join(this.root, ".git")).catch(() => undefined)
      if (this.#closed) return
      if (candidate && await lstat(candidate).then(entry => entry.isDirectory(), () => false)) {
        if (this.#closed) return
        pendingGit = toRootPath(candidate)
        this.#watch(pendingGit, pendingGit, false)
        state = await this.#watchState(this.root)
      }
    }
    if (this.#closed) return
    const repository = state !== null
    this.#repository = repository
    this.#watch(this.root, undefined, this.#recursive && repository, wanted)
    this.#tracked = new Set()
    this.#nestedRepositories.clear()
    const submodules = new Set<string>()
    if (state) {
      for (const path of state.submodules) submodules.add(resolve(this.root, path))
      for (const path of state.tracked) {
        this.#tracked.add(path)
        let parent = path
        while (parent.includes("/")) { parent = parent.slice(0, parent.lastIndexOf("/")); this.#tracked.add(parent) }
      }
    }
    this.#declaredSubmodules = submodules
    const ignored = new Set<string>()
    if (!this.#recursive) {
      // Never walk subdirectories of a non-repository: without ignore rules,
      // a broad directory (such as $HOME) would attach watches to every folder on disk.
      let queue = repository ? [this.root] : []
      while (queue.length) {
        const entries: { path: string; directory: boolean }[] = []
        for (const directory of queue) {
          try {
            this.#watch(directory, undefined, false, wanted)
            const children = await readdir(directory, { withFileTypes: true })
            if (this.#closed) return
            // Git status treats untracked subdirectories containing .git as opaque
            // nested repositories; skip them instead of watching their working trees.
            if (directory !== this.root && !this.#tracked.has(key(relative(this.root, directory))) && children.some(entry => entry.name === ".git")) {
              this.#directories.get(directory)?.watcher.close()
              this.#directories.delete(directory)
              wanted.delete(directory)
              continue
            }
            if (wanted.size > this.#maxDirectories) {
              for (const { watcher } of this.#directories.values()) watcher.close()
              this.#directories.clear()
              for (const watcher of this.#submodules.values()) watcher.close()
              this.#submodules.clear()
              throw new Error("Repository has too many directories to watch automatically")
            }
            for (const entry of children) {
              if (entry.name !== ".git") entries.push({ path: join(directory, entry.name), directory: entry.isDirectory() })
            }
          } catch (error) {
            if (this.#closed) return
            if (!missing(error) || directory === this.root) throw error
          }
        }
        const candidates = entries.filter(entry => !this.#tracked.has(key(relative(this.root, entry.path))))
        if (candidates.length) {
          const excluded = await this.#ignoredPaths(this.root, candidates.map(entry => entry.path))
          if (this.#closed) return
          for (const path of excluded) ignored.add(path)
        }
        queue = entries.filter(entry => entry.directory && !ignored.has(entry.path) && !submodules.has(entry.path)).map(entry => entry.path)
      }
    }
    this.#ignored = ignored
    for (const path of submodules) {
      if (this.#closed) return
      const existing = this.#submodules.get(path)
      if (existing) { if (!existing.healthy) await existing.start(); continue }
      try {
        if (!(await lstat(path)).isDirectory()) continue
        if (this.#closed) return
        const watcher = new GitWatch(path, error => {
          if (error) { this.healthy = false; this.#error = error }
          else if (this.#error) this.#schedule()
          this.#notify()
        }, this.#maxDirectories, {
          recursive: this.#recursive,
          watchState: this.#watchState,
          ignoredPaths: this.#ignoredPaths,
        })
        this.#submodules.set(path, watcher)
        await watcher.start()
      } catch (error) { if (!missing(error)) throw error }
    }
    if (this.#closed) return
    for (const [path, watcher] of this.#submodules) if (!submodules.has(path)) { watcher.close(); this.#submodules.delete(path) }
    if (!repository && pendingGit) wanted.add(pendingGit)
    const physicalMetadata = await Promise.all((state?.metadata ?? []).map(path => realpath(path)))
    if (this.#closed) return
    this.#gitDirectories = new Set(physicalMetadata.map(toRootPath))
    if (this.#recursive) {
      const externalMetadata = [...physicalMetadata]
        .filter(directory => !within(physicalRoot, directory))
        .sort((left, right) => left.length - right.length)
      const covered: string[] = []
      for (const directory of externalMetadata) {
        if (covered.some(parent => within(parent, directory))) continue
        covered.push(directory)
        this.#watch(directory, directory, true, wanted)
      }
    } else {
      for (const directory of this.#gitDirectories) {
        this.#watch(directory, directory, false, wanted)
        const queue = [join(directory, "refs"), join(directory, "reftable"), join(directory, "info")]
        while (queue.length) {
          const nested = queue.shift()!
          try {
            this.#watch(nested, directory, false, wanted)
            const entries = await readdir(nested, { withFileTypes: true })
            if (this.#closed) return
            for (const entry of entries) if (entry.isDirectory()) queue.push(join(nested, entry.name))
          } catch (error) {
            if (this.#closed) return
            if (!missing(error)) throw error
          }
        }
      }
    }
    this.#externalIgnore = undefined
    if (state?.excludesFile) {
      const configured = isAbsolute(state.excludesFile) ? state.excludesFile : resolve(this.root, state.excludesFile)
      const physicalIgnoreDir = await realpath(dirname(configured)).catch(error => {
        if (missing(error)) return undefined
        throw error
      })
      if (this.#closed) return
      if (physicalIgnoreDir) {
        this.#externalIgnore = toRootPath(join(physicalIgnoreDir, basename(configured)))
        if (!this.#recursive || !within(physicalRoot, physicalIgnoreDir)) {
          try { this.#watch(dirname(this.#externalIgnore), undefined, false, wanted) } catch (error) { if (!missing(error)) throw error }
        }
      } else {
        this.#externalIgnore = configured
      }
    }
    for (const [directory, { watcher }] of this.#directories) {
      if (!wanted.has(directory)) { watcher.close(); this.#directories.delete(directory) }
    }
    this.healthy = [...wanted].every(path => this.#directories.has(path)) && [...this.#submodules.values()].every(watcher => watcher.healthy)
    if (this.healthy) this.#error = undefined
  }
}
