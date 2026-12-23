import { watch } from "node:fs"
import { basename } from "node:path"

interface WatchHandle {
  on(event: "error", listener: () => void): void
  close(): void
}
export type WatchDirectory = (path: string, listener: (event: string, name: string | null) => void) => WatchHandle

interface Subscription {
  watcher?: WatchHandle
  retry?: ReturnType<typeof setTimeout>
  delay: number
}

const INITIAL_RETRY_MS = 500
const MAX_RETRY_MS = 30_000

/** One checkout's non-recursive subscriptions. Disk probes never bypass a failed watch's backoff. */
export class GitHubBranchWatches {
  readonly #root: string
  readonly #refresh: () => void
  readonly #watch: WatchDirectory
  readonly #subscriptions = new Map<string, Subscription>()

  constructor(root: string, refresh: () => void, watchDirectory: WatchDirectory = watch) {
    this.#root = root
    this.#refresh = refresh
    this.#watch = watchDirectory
  }

  update(paths: Set<string>): void {
    for (const [path, entry] of this.#subscriptions) if (!paths.has(path)) {
      this.#subscriptions.delete(path)
      clearTimeout(entry.retry)
      entry.watcher?.close()
    }
    let attached = false
    for (const path of paths) {
      let entry = this.#subscriptions.get(path)
      if (!entry) {
        entry = { delay: INITIAL_RETRY_MS }
        this.#subscriptions.set(path, entry)
      }
      if (!entry.watcher && !entry.retry && this.#attach(path, entry)) attached = true
    }
    // Re-read once after binding to cover changes between preflight and registration.
    if (attached) this.#refresh()
  }

  #attach(path: string, entry: Subscription): boolean {
    const started = Date.now()
    const failed = () => {
      // A handle can report an error on the next tick. Reset only after a stable
      // interval, otherwise repeated asynchronous failures would retry at full rate.
      if (Date.now() - started >= MAX_RETRY_MS) entry.delay = INITIAL_RETRY_MS
      entry.retry = setTimeout(() => {
        entry.retry = undefined
        this.#refresh()
      }, entry.delay)
      entry.retry.unref()
      entry.delay = Math.min(MAX_RETRY_MS, entry.delay * 2)
    }
    try {
      const watcher = this.#watch(path, (_event, filename) => {
        if (this.#subscriptions.get(path)?.watcher !== watcher) return
        const name = filename?.toString()
        if (!name || (path === this.#root ? name === ".git" : basename(path) === "reftable" || ["HEAD", "config", "config.worktree", "commondir", "reftable"].includes(name))) {
          this.#refresh()
        }
      })
      entry.watcher = watcher
      watcher.on("error", () => {
        if (this.#subscriptions.get(path)?.watcher !== watcher) return
        entry.watcher = undefined
        watcher.close()
        failed()
      })
      return true
    } catch {
      failed()
      return false
    }
  }

  close(): void {
    this.update(new Set())
  }
}
