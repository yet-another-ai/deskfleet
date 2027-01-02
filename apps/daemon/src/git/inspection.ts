import { createHash } from "node:crypto"
import { lstat, open, readlink, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { GitBranchesSnapshot, GitChangesMode, GitDiffRequest, GitFileChange, GitFileDiff, GitFileStatus, GitOperationState, GitRepositoryStatus, GitStatusSnapshot } from "@deskfleet/protocol/git"
import { isProtectedRoot, parsePorcelainV2Status, resolveBaseRevision, resolveCheckoutRoot, resolveCommitRevision, tryGitText } from "./client.ts"
import { executeGit, inspectGitPolicy } from "./execution.ts"
import { GitWatch, type GitWatchHooks } from "./watch.ts"

const STATUS_BYTES = 2 * 1024 * 1024
const PATCH_BYTES = 1024 * 1024
const CONTEXT_BYTES = 1024 * 1024
const COUNT_BYTES = 128 * 1024
const MAX_FILES = 10_000
const MAX_UNTRACKED_COUNTS = 512
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
type CommandError = Error & { code?: string | number; stdout?: string; stderr?: string; gitCommandOutput?: boolean }

async function git(root: string, args: string[], limit = STATUS_BYTES, allowTruncation = false): Promise<{ text: string; truncated: boolean }> {
  try {
    const result = await executeGit(["-C", root, ...args], {
      optionalLocks: false, literalPaths: true, maxBuffer: limit, timeout: 15_000,
    })
    return { text: result.stdout, truncated: false }
  } catch (reason) {
    const error = reason as CommandError
    if (allowTruncation && error.gitCommandOutput && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.stdout) {
      return { text: error.stdout, truncated: true }
    }
    throw new Error(error.stderr?.trim() || message(reason))
  }
}

export const repositoryId = (root: string) => createHash("sha256").update(root).digest("hex")
export const within = (root: string, path: string) => { const rel = relative(root, path); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) }
const statuses: Record<string, GitFileStatus> = { M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", T: "typeChanged", U: "conflicted" }
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--ignore-submodules=none"]

async function readOperationState(root: string): Promise<GitOperationState | null> {
  const { gitDirectory } = await inspectGitPolicy(root)
  // A failed inspection cannot confirm the absence of a pending merge.
  const exists = (name: string) => stat(join(gitDirectory, name)).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false
    throw error
  })
  if (await exists("MERGE_HEAD")) return "merge"
  if (await exists("rebase-merge") || await exists("rebase-apply")) return "rebase"
  if (await exists("CHERRY_PICK_HEAD")) return "cherry-pick"
  if (await exists("REVERT_HEAD")) return "revert"
  return null
}

/** Mutable detector so tests can simulate policy/filesystem failures portably. */
export const operationStateDetector = { detect: readOperationState }

export async function detectOperationState(root: string): Promise<GitOperationState | null> {
  return operationStateDetector.detect(root)
}

function parseNameStatus(text: string, truncated = false): GitFileChange[] {
  const fields = text.split("\0")
  if (truncated) fields.pop()
  const result: GitFileChange[] = []
  for (let index = 0; index < fields.length; index++) {
    const code = fields[index]?.[0]
    if (!code) continue
    const previousPath = code === "R" || code === "C" ? fields[++index] : undefined
    const path = fields[++index]
    if (path === undefined) break
    result.push({ path, ...(previousPath ? { previousPath } : {}), kind: "branch", status: statuses[code] ?? "modified", additions: null, deletions: null })
  }
  return result
}

function parseCounts(text: string, truncated = false): Map<string, { additions: number | null; deletions: number | null }> {
  const fields = text.split("\0")
  if (truncated) fields.pop()
  const counts = new Map<string, { additions: number | null; deletions: number | null }>()
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!
    if (!field) continue
    const first = field.indexOf("\t")
    const second = field.indexOf("\t", first + 1)
    if (first < 0 || second < 0) continue
    let path = field.slice(second + 1)
    if (!path) { index++; path = fields[++index]!; if (path === undefined) break }
    const added = field.slice(0, first)
    const deleted = field.slice(first + 1, second)
    counts.set(path, { additions: added === "-" ? null : Number(added), deletions: deleted === "-" ? null : Number(deleted) })
  }
  return counts
}

async function readStatus(root: string, path?: string) {
  const output = await git(
    root,
    ["status", "--porcelain=v2", "--branch", "-z", "--find-renames", "--untracked-files=all", "--ignore-submodules=none", ...(path ? ["--", path] : [])],
    STATUS_BYTES,
    true,
  )
  return { ...parsePorcelainV2Status(output.text, output.truncated), truncated: output.truncated }
}

async function branchChanges(root: string, baseRevision: string, path?: string): Promise<{ files: GitFileChange[]; truncated: boolean }> {
  const output = await git(root, ["diff", ...diffOptions, "--name-status", "-z", baseRevision, "--", ...(path ? [path] : [])], STATUS_BYTES, true)
  return { files: parseNameStatus(output.text, output.truncated), truncated: output.truncated }
}

/** Read files as Git entries: a symlink's contents are its target name, never its target file. */
async function untrackedContent(root: string, path: string, limit: number): Promise<{ data: Buffer; truncated: boolean; mode: string }> {
  const absolute = resolve(root, path)
  if (!within(root, absolute) || !within(root, await realpath(dirname(absolute)))) throw new Error("File is outside this Session checkout")
  const entry = await lstat(absolute)
  if (entry.isSymbolicLink()) return { data: Buffer.from(await readlink(absolute)), truncated: false, mode: "120000" }
  if (!entry.isFile()) throw new Error("This Git entry is not a regular file")
  const file = await open(absolute, "r")
  try {
    const data = Buffer.alloc(limit + 1)
    const { bytesRead } = await file.read(data, 0, data.byteLength, 0)
    return { data: data.subarray(0, Math.min(bytesRead, limit)), truncated: bytesRead > limit, mode: entry.mode & 0o111 ? "100755" : "100644" }
  } finally { await file.close() }
}

const binary = (data: Buffer) => data.subarray(0, 8000).includes(0)
const lineCount = (data: Buffer) => {
  let lines = 0
  for (const byte of data) if (byte === 10) lines++
  return lines + (data.length && data.at(-1) !== 10 ? 1 : 0)
}

interface ContextText {
  text: string
  truncated: boolean
}

async function readWorktreeContext(root: string, path: string, limit: number): Promise<ContextText> {
  try {
    const content = await untrackedContent(root, path, limit)
    return { text: content.data.toString("utf8"), truncated: content.truncated }
  } catch {
    // Added, deleted and concurrently removed files have an empty working-tree side.
    return { text: "", truncated: false }
  }
}

async function readGitContext(root: string, spec: string, limit: number): Promise<ContextText> {
  try {
    return await git(root, ["show", spec], limit, true)
  } catch {
    // The path may not exist on this side of a rename, add, or delete.
    return { text: "", truncated: false }
  }
}

async function readDiffContext(
  root: string,
  request: GitDiffRequest,
  change: GitFileChange,
  baseRevision?: string,
): Promise<Pick<GitFileDiff, "oldContent" | "newContent" | "contextTruncated">> {
  const oldPath = change.previousPath ?? change.path
  let oldSpec: string | undefined
  let newSpec: string | undefined
  let newFromWorktree = false
  if (request.kind === "staged") {
    oldSpec = `HEAD:${oldPath}`
    newSpec = `:${request.path}`
  } else if (request.kind === "branch") {
    oldSpec = `${baseRevision}:${oldPath}`
    newFromWorktree = true
  } else if (request.kind === "unstaged") {
    oldSpec = change.status === "conflicted" ? `HEAD:${oldPath}` : `:${oldPath}`
    newFromWorktree = true
  } else {
    newFromWorktree = true
  }
  const [oldSide, newSide] = await Promise.all([
    oldSpec ? readGitContext(root, oldSpec, CONTEXT_BYTES) : Promise.resolve({ text: "", truncated: false }),
    newFromWorktree
      ? readWorktreeContext(root, request.path, CONTEXT_BYTES)
      : newSpec ? readGitContext(root, newSpec, CONTEXT_BYTES) : Promise.resolve({ text: "", truncated: false }),
  ])
  if (oldSide.truncated || newSide.truncated) return { contextTruncated: true }
  return { oldContent: oldSide.text, newContent: newSide.text }
}

async function inspect(root: string, mode: GitChangesMode = "uncommitted", baseBranch?: string): Promise<GitRepositoryStatus> {
  const result: GitRepositoryStatus = { id: repositoryId(root), root, branch: null, head: null, upstream: null, ahead: 0, behind: 0, operationState: null, changes: [] }
  try {
    // Keep working-tree status even when merge/rebase detection fails. Write paths still
    // call detectOperationState directly and fail closed when the operation is unknown.
    const [statusResult, operationResult] = await Promise.all([
      readStatus(root).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      detectOperationState(root).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
    ])
    if (!statusResult.ok) throw statusResult.error
    const status = statusResult.value
    result.branch = status.branch
    result.head = status.head
    result.upstream = status.upstream
    result.ahead = status.ahead
    result.behind = status.behind
    let operationWarning: string | undefined
    if (operationResult.ok) result.operationState = operationResult.value
    else operationWarning = `Could not determine the active Git operation: ${message(operationResult.error)}`
    const base = mode === "base" ? await resolveBaseRevision(root, status.head, baseBranch) : undefined
    if (mode === "base") result.baseBranch = base?.branch ?? null

    let list: GitFileChange[]
    let truncated = status.truncated
    let countsTruncated = false
    let counts: Record<string, Map<string, { additions: number | null; deletions: number | null }>>
    if (base) {
      const [diffFiles, numstat] = await Promise.all([
        branchChanges(root, base.revision),
        git(root, ["diff", ...diffOptions, "--numstat", "-z", base.revision, "--"], STATUS_BYTES, true),
      ])
      list = [...diffFiles.files, ...status.files.filter(file => file.kind === "untracked")]
      truncated ||= diffFiles.truncated
      countsTruncated = numstat.truncated
      counts = { branch: parseCounts(numstat.text, numstat.truncated) }
    } else {
      const [staged, unstaged] = await Promise.all([
        git(root, ["diff", ...diffOptions, "--cached", "--numstat", "-z", "--"], STATUS_BYTES, true),
        git(root, ["diff", ...diffOptions, "--numstat", "-z", "--"], STATUS_BYTES, true),
      ])
      list = status.files
      countsTruncated = staged.truncated || unstaged.truncated
      counts = { staged: parseCounts(staged.text, staged.truncated), unstaged: parseCounts(unstaged.text, unstaged.truncated) }
    }
    result.changes = list.slice(0, MAX_FILES)
    if (truncated || list.length > MAX_FILES) {
      result.changesIncomplete = true
      result.error = `Showing the first ${result.changes.length} changed entries; this checkout has too many changes to display at once`
    } else if (countsTruncated) {
      result.changesIncomplete = false
      result.error = "Some change counts are unavailable because this checkout has too many changes"
    } else if (operationWarning) {
      result.changesIncomplete = false
      result.error = operationWarning
    }
    let untrackedCounts = 0
    for (const change of result.changes) {
      if (change.kind !== "untracked") {
        if (change.status !== "conflicted") Object.assign(change, counts[change.kind]?.get(change.path))
        continue
      }
      // Cap sequential file reads for line counts when a checkout has thousands
      // of untracked files; remaining entries still appear with null line counts.
      if (untrackedCounts >= MAX_UNTRACKED_COUNTS) continue
      untrackedCounts++
      try {
        const content = await untrackedContent(root, change.path, COUNT_BYTES)
        if (!content.truncated && !binary(content.data)) { change.additions = lineCount(content.data); change.deletions = 0 }
      } catch { /* A file may disappear during a live scan; the next snapshot reconciles it. */ }
    }
  } catch (error) {
    result.changesIncomplete = true
    result.error = message(error)
  }
  return result
}

// Limit concurrent filesystem walks and Git processes while retaining binding order.
async function mapCheckouts<T>(paths: string[], run: (path: string) => Promise<T>): Promise<T[]> {
  const results: T[] = []
  let next = 0
  const worker = async () => {
    while (next < paths.length) {
      const index = next++
      results[index] = await run(paths[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, paths.length) }, worker))
  return results
}

async function resolveDirectory(path: string): Promise<{ root?: string; error?: string }> {
  try {
    if (!(await stat(path)).isDirectory()) throw new Error("Session path is not a directory")
    const root = await resolveCheckoutRoot(path)
    if (!root) return {}
    if (await isProtectedRoot(root)) return { error: "Refusing to inspect the home or root directory as a Git repository" }
    return { root }
  } catch (error) { return { error: message(error) } }
}

export async function resolveDirectories(paths: string[]): Promise<{ directories: GitStatusSnapshot["directories"]; roots: Map<string, string> }> {
  const resolved = await mapCheckouts(paths, resolveDirectory)
  const roots = new Map<string, string>()
  const directories = resolved.map(({ root, error }, index) => {
    const path = paths[index]!
    if (!root) return { path, repositoryId: null, ...(error ? { error } : {}) }
    const id = repositoryId(root)
    roots.set(id, root)
    return { path, repositoryId: id }
  })
  return { directories, roots }
}

function newFilePatch(path: string, content: { data: Buffer; truncated: boolean; mode: string }): { patch: string; binary: boolean; truncated: boolean } {
  const oldName = JSON.stringify(`a/${path}`)
  const newName = JSON.stringify(`b/${path}`)
  let patch = `diff --git ${oldName} ${newName}\nnew file mode ${content.mode}\n`
  if (binary(content.data)) return { patch: `${patch}Binary files /dev/null and ${newName} differ\n`, binary: true, truncated: false }
  if (content.data.length) {
    const lines = content.data.toString("utf8").split("\n")
    const newline = lines.at(-1) === ""
    if (newline) lines.pop()
    patch += `--- /dev/null\n+++ ${newName}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join("\n")}\n`
    if (!newline && !content.truncated) patch += "\\ No newline at end of file\n"
  }
  const bytes = Buffer.from(patch)
  return { patch: bytes.subarray(0, PATCH_BYTES).toString("utf8"), binary: false, truncated: content.truncated || bytes.length > PATCH_BYTES }
}

interface WatchedCheckout {
  watcher: GitWatch
  attaching?: Promise<void>
  listeners: Set<(error?: string) => void>
  version: number
  cached: Map<string, GitRepositoryStatus>
  pending: Map<string, { version: number; result: Promise<GitRepositoryStatus> }>
}

/** A watched checkout shares its transient status until an OS notification invalidates it. */
export class GitInspection {
  readonly #watched = new Map<string, WatchedCheckout>()
  readonly #maxWatchedDirectories: number | undefined
  readonly #watchHooks: GitWatchHooks | undefined
  #closed = false

  constructor(maxWatchedDirectories?: number, watchHooks?: GitWatchHooks) {
    this.#maxWatchedDirectories = maxWatchedDirectories
    this.#watchHooks = watchHooks
  }

  async watch(paths: string[], listener: (error?: string) => void, signal?: AbortSignal): Promise<() => void> {
    if (this.#closed) throw new Error("Git inspection is stopping")
    const attached = new Set<WatchedCheckout>()
    const unavailable = new Map<string, string>()
    let released = false
    const subscriber = (error?: string) => {
      if (released || this.#closed) return
      for (const entry of attached) if (entry.watcher.error) return listener(entry.watcher.error)
      listener(error ?? (unavailable.size ? `Could not watch Git changes in ${[...unavailable.values()].join("; ")}` : undefined))
    }
    const release = () => {
      released = true
      signal?.removeEventListener("abort", release)
      for (const entry of attached) {
        entry.listeners.delete(subscriber)
        if (!entry.listeners.size) {
          entry.watcher.close()
          if (this.#watched.get(entry.watcher.root) === entry) this.#watched.delete(entry.watcher.root)
        }
      }
      attached.clear()
    }
    if (signal?.aborted) return release
    signal?.addEventListener("abort", release, { once: true })
    try {
      await mapCheckouts(paths, async path => {
        if (released || this.#closed) return
        let { root, error } = await resolveDirectory(path)
        if (!root && !error && !released && !this.#closed) {
          try {
            const physical = await realpath(path)
            if (!await isProtectedRoot(physical)) root = physical
          } catch (reason) { error = message(reason) }
        }
        if (released || this.#closed) return
        if (!root) {
          if (error) {
            unavailable.set(path, `${path}: ${error}`)
            subscriber()
          }
          return
        }
        let entry = this.#watched.get(root)
        if (entry && attached.has(entry)) return
        const start = !entry || !entry.watcher.healthy
        if (!entry) {
          const watcher = new GitWatch(root, error => this.#invalidate(entry!, error), this.#maxWatchedDirectories, this.#watchHooks)
          entry = { watcher, listeners: new Set(), version: 0, cached: new Map(), pending: new Map() }
          this.#watched.set(root, entry)
        }
        entry.listeners.add(subscriber)
        attached.add(entry)
        // A viewer can read and miss an invalidation while resolving its path
        // to an already observed checkout. Only that viewer needs to catch up.
        if (start && !entry.attaching) entry.attaching = this.#start(entry)
        else if (!entry.attaching || entry.watcher.error) subscriber()
        await entry.attaching
      })
      return release
    } catch (error) { release(); throw error }
  }

  #invalidate(entry: WatchedCheckout, error?: string): void {
    entry.version++
    entry.cached.clear()
    for (const changed of entry.listeners) changed(error)
  }

  async #start(entry: WatchedCheckout): Promise<void> {
    await entry.watcher.start()
    entry.attaching = undefined
    if (this.#watched.get(entry.watcher.root) !== entry || !entry.watcher.healthy) return
    // A write in a directory we had yet to visit may never generate an event.
    // Discard even in-flight provisional reads before asking viewers to catch up.
    entry.pending.clear()
    this.#invalidate(entry)
  }

  close(): void {
    this.#closed = true
    for (const entry of this.#watched.values()) entry.watcher.close()
    this.#watched.clear()
  }

  /** Immediately drop cached status for `root` and notify active watchers after a local write. */
  invalidate(root: string): void {
    const entry = this.#watched.get(root)
    if (!entry) return
    entry.version++
    entry.cached.clear()
    for (const changed of entry.listeners) changed(entry.watcher.error)
  }

  async #status(root: string, force: boolean, mode: GitChangesMode, baseBranch?: string): Promise<GitRepositoryStatus> {
    const entry = this.#watched.get(root)
    if (!entry || !entry.watcher.healthy) return inspect(root, mode, baseBranch)
    const key = mode === "base" ? `base:${baseBranch ?? ""}` : "uncommitted"
    if (force) { entry.version++; entry.cached.clear() }
    const cached = entry.cached.get(key)
    if (cached) return cached
    const pending = entry.pending.get(key)
    if (pending) {
      if (pending.version === entry.version) return pending.result
      await pending.result
      return this.#status(root, false, mode, baseBranch)
    }
    const version = entry.version
    const result = inspect(root, mode, baseBranch).then(snapshot => {
      if (!entry.attaching && entry.version === version && entry.watcher.healthy && this.#watched.get(root) === entry && !snapshot.error) entry.cached.set(key, snapshot)
      return snapshot
    })
    entry.pending.set(key, { version, result })
    try { return await result } finally { if (entry.pending.get(key)?.result === result) entry.pending.delete(key) }
  }

  async status(sessionId: string, paths: string[], force = false, mode: GitChangesMode = "uncommitted", baseBranch?: string, workspaceTrusted?: boolean): Promise<GitStatusSnapshot> {
    const { directories, roots } = await resolveDirectories(paths)
    const repositories = await mapCheckouts([...roots.values()], root => this.#status(root, force, mode, baseBranch))
    return { sessionId, ...(workspaceTrusted !== undefined ? { workspaceTrusted } : {}), repositories, directories }
  }

  async branches(workspaceId: string, path: string): Promise<GitBranchesSnapshot> {
    try {
      if (!(await stat(path)).isDirectory()) return { workspaceId, currentBranch: null, branches: [] }
      const root = await resolveCheckoutRoot(path)
      if (!root || await isProtectedRoot(root)) return { workspaceId, currentBranch: null, branches: [] }
      const [symbolic, refs] = await Promise.all([
        tryGitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(value => value ?? null),
        git(root, ["for-each-ref", "--format=%(refname)%00%(symref)", "refs/heads", "refs/remotes"]),
      ])
      const localBranches: string[] = []
      const remoteBranches: string[] = []
      const seen = new Set<string>()
      for (const line of refs.text.split("\n")) {
        if (!line) continue
        const [ref = "", symref = ""] = line.split("\0")
        if (ref.startsWith("refs/heads/")) {
          const name = ref.slice("refs/heads/".length).trim()
          if (name && !seen.has(name)) { seen.add(name); localBranches.push(name) }
        } else if (ref.startsWith("refs/remotes/")) {
          if (symref.trim() || ref.endsWith("/HEAD")) continue
          const name = ref.slice("refs/remotes/".length).trim()
          if (name && name !== "HEAD" && !seen.has(name)) { seen.add(name); remoteBranches.push(name) }
        }
      }
      const currentBranch = symbolic && localBranches.includes(symbolic) ? symbolic : null
      const branches = [
        ...(currentBranch ? [currentBranch, ...localBranches.filter(name => name !== currentBranch)] : localBranches),
        ...remoteBranches,
      ]
      return { workspaceId, currentBranch, branches }
    } catch {
      return { workspaceId, currentBranch: null, branches: [] }
    }
  }

  async diff(request: GitDiffRequest, paths: string[], baseBranch?: string): Promise<GitFileDiff> {
    const { roots } = await resolveDirectories(paths)
    const root = roots.get(request.repositoryId)
    if (!root) throw new Error("Repository does not belong to this Session")
    if (request.path.includes("\0") || isAbsolute(request.path) || !within(root, resolve(root, request.path))) throw new Error("Invalid Git file path")
    let baseRevision: string | undefined
    if (request.kind === "branch") {
      if (request.mode !== "base") throw new Error("Invalid Git diff kind")
      const base = await resolveBaseRevision(root, await tryGitText(root, ["rev-parse", "--verify", "HEAD"]) ?? null, baseBranch)
      if (!base) throw new Error("Base branch is unavailable; refresh the changes list")
      baseRevision = base.revision
    }
    const list = baseRevision ? await branchChanges(root, baseRevision) : await readStatus(root)
    let change = list.files.find(file => file.path === request.path && file.kind === request.kind)
    if (!change && list.truncated) {
      const filtered = baseRevision ? await branchChanges(root, baseRevision, request.path) : await readStatus(root, request.path)
      change = filtered.files.find(file => file.path === request.path && file.kind === request.kind)
    }
    if (!change) throw new Error("This file change is no longer present; refresh the changes list")
    if (request.kind === "untracked") {
      const patch = newFilePatch(request.path, await untrackedContent(root, request.path, PATCH_BYTES))
      const result: GitFileDiff = { ...request, ...patch }
      if (request.includeContext && !result.binary) return { ...result, ...await readDiffContext(root, request, change) }
      return result
    }
    if (!baseRevision && change.status === "conflicted" && !(await resolveCommitRevision(root, "HEAD"))) {
      const content = await untrackedContent(root, request.path, PATCH_BYTES).catch(() => null)
      const patch = content ? newFilePatch(request.path, content) : { patch: "", binary: false, truncated: false }
      const result: GitFileDiff = { ...request, ...patch }
      if (request.includeContext && !result.binary) return { ...result, ...await readDiffContext(root, request, change) }
      return result
    }
    const args = ["diff", ...diffOptions, "--unified=3", "--src-prefix=a/", "--dst-prefix=b/"]
    if (request.ignoreWhitespace) args.push("-w")
    if (baseRevision) args.push(baseRevision)
    else if (change.status === "conflicted") args.push("HEAD")
    else if (request.kind === "staged") args.push("--cached")
    args.push("--", request.path, ...(change.previousPath ? [change.previousPath] : []))
    const output = await git(root, args, PATCH_BYTES, true)
    const result: GitFileDiff = { ...request, patch: output.text, binary: /^Binary files .* differ$/mu.test(output.text), truncated: output.truncated }
    if (request.includeContext && !result.binary) return { ...result, ...await readDiffContext(root, request, change, baseRevision) }
    return result
  }
}
