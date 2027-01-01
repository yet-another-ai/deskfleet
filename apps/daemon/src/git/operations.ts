import { realpath, unlink } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import {
  GIT_CONFLICTS_UNRESOLVED_CODE,
  GIT_WORKSPACE_UNTRUSTED_CODE,
  type GitAbortRequest,
  type GitAbortResult,
  type GitCheckout,
  type GitCommitRequest,
  type GitCommitResult,
  type GitDiscardRequest,
  type GitFetchRequest,
  type GitFetchResult,
  type GitPullRequest,
  type GitPullResult,
  type GitPushRequest,
  type GitPushResult,
  type GitStageRequest,
  type GitUnstageRequest,
} from "@deskfleet/protocol/git"
import { isValidBranchName, optionalGitExit1, parsePorcelainV2Status, resolveCommitRevision, selectDefaultRemote, tryGitText } from "./client.ts"
import { executeGit, GitPolicyError, GitTimeoutError, inspectGitPolicy, type GitExecutionOptions } from "./execution.ts"
import { detectOperationState, resolveDirectories, within, type GitInspection } from "./inspection.ts"
import { cleanupEntry } from "./preparation-cleanup.ts"

const WRITE_TIMEOUT_MS = 25_000
const HOOK_TIMEOUT_MS = 55_000
const MAX_STAGE_PATHS = 2_000
const PATH_CHUNK_SIZE = 200

export interface GitWriteTrust {
  allowWrite: boolean
  allowHooks: boolean
}

type CommandError = Error & { stdout?: string; stderr?: string; code?: string | number; signal?: string }

function normalizeWriteTrust(trust: boolean | GitWriteTrust): GitWriteTrust {
  return typeof trust === "boolean" ? { allowWrite: trust, allowHooks: trust } : trust
}

function formatGitFailure(command: string, reason: unknown): Error {
  if (reason instanceof GitPolicyError || reason instanceof GitTimeoutError) return reason
  const error = reason as CommandError
  const output = [error.stderr?.trim(), error.stdout?.trim()].filter(Boolean).join("\n")
  if (output) return new Error(output)
  if (error.signal) return new Error(`git ${command} stopped (${error.signal})`)
  if (typeof error.code === "number") return new Error(`git ${command} exited with code ${error.code}`)
  return reason instanceof Error ? reason : new Error(String(reason))
}

async function runWrite(root: string, args: string[], options: GitExecutionOptions = {}): Promise<{ stdout: string; stderr: string }> {
  try {
    return await executeGit(["-C", root, ...args], {
      literalPaths: true,
      timeout: WRITE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      ...options,
    })
  } catch (reason) {
    throw formatGitFailure(args[0] ?? "command", reason)
  }
}

function validatePaths(root: string, paths: readonly string[]): string[] {
  if (!paths.length) throw new Error("At least one file path is required")
  if (paths.length > MAX_STAGE_PATHS) throw new Error(`Too many file paths (${paths.length})`)
  const validated: string[] = []
  for (const filePath of paths) {
    if (typeof filePath !== "string" || !filePath || filePath.includes("\0") || isAbsolute(filePath) || !within(root, resolve(root, filePath))) {
      throw new Error("Invalid Git file path")
    }
    validated.push(filePath)
  }
  return validated
}

function combinedOutput(result: { stdout: string; stderr: string }): string | undefined {
  const text = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n").trim()
  return text || undefined
}

function isSubmodulePorcelainEntry(porcelain: string, targetPath: string): boolean {
  const fields = porcelain.split("\0")
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!
    if (!field.startsWith("1 ") && !field.startsWith("2 ") && !field.startsWith("u ")) continue
    const spaceCount = field.startsWith("2 ") ? 9 : field.startsWith("u ") ? 10 : 8
    let cursor = 0
    for (let seen = 0; seen < spaceCount; seen++) {
      const next = field.indexOf(" ", cursor)
      if (next < 0) {
        cursor = -1
        break
      }
      cursor = next + 1
    }
    const entryPath = cursor >= 0 ? field.slice(cursor) : undefined
    if (field.startsWith("2 ")) index++
    if (entryPath !== targetPath) continue
    const header = field.slice(0, cursor - 1).split(" ")
    if (header[2]?.startsWith("S") || header.slice(3, 7).includes("160000")) return true
  }
  return false
}

async function unmergedPaths(root: string): Promise<string[]> {
  const output = await executeGit(["-C", root, "ls-files", "-u", "-z"], {
    optionalLocks: false,
    literalPaths: true,
    timeout: WRITE_TIMEOUT_MS,
  })
  const paths = new Set<string>()
  for (const entry of output.stdout.split("\0")) {
    if (!entry) continue
    const tab = entry.indexOf("\t")
    const path = tab >= 0 ? entry.slice(tab + 1) : ""
    if (path) paths.add(path)
  }
  return [...paths]
}

async function assertNoUnmergedConflicts(root: string, action: "staging all changes" | "committing"): Promise<void> {
  const conflicts = await unmergedPaths(root)
  if (!conflicts.length) return
  const preview = conflicts.slice(0, 3).join(", ") + (conflicts.length > 3 ? ", …" : "")
  throw new Error(`${GIT_CONFLICTS_UNRESOLVED_CODE}: Resolve merge conflicts before ${action} (${preview}).`)
}

export function parseExpectedCheckout(value: unknown): GitCheckout | undefined {
  if (value === undefined) return
  if (!value || typeof value !== "object" || !("branch" in value) || !("head" in value)
    || (value.branch !== null && typeof value.branch !== "string")
    || (value.head !== null && typeof value.head !== "string")) throw new Error("Invalid expected Git checkout")
  return { branch: value.branch, head: value.head }
}

// Check inside the repository queue. An earlier write can change the tip
// between a panel action and the start of this operation.
async function checkCheckout(root: string, expected?: GitCheckout): Promise<void> {
  if (!expected) return
  const [ref, head] = await Promise.all([
    optionalGitExit1(root, ["symbolic-ref", "--quiet", "HEAD"]),
    optionalGitExit1(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
  ])
  if (ref !== (expected.branch === null ? undefined : `refs/heads/${expected.branch}`) || (head ?? null) !== expected.head) {
    throw new Error("Git checkout changed. Review the current branch and changes before trying again.")
  }
}

/** Per-repository serialized Git write operations scoped to a Session's directories. */
export class GitOperations {
  readonly #inspection: GitInspection
  readonly #queues = new Map<string, Promise<unknown>>()

  constructor(inspection: GitInspection) {
    this.#inspection = inspection
  }

  #serialize<T>(root: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(root) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    this.#queues.set(root, next)
    void next.finally(() => {
      if (this.#queues.get(root) === next) this.#queues.delete(root)
    }).catch(() => {})
    return next
  }

  async #resolveRoot(repositoryId: string, sessionDirectories: string[]): Promise<string> {
    const { roots } = await resolveDirectories(sessionDirectories)
    const root = roots.get(repositoryId)
    if (!root) throw new Error("Repository does not belong to this Session")
    return root
  }

  async #resolveRemote(root: string, branch: string | null, requestedRemote?: string, forPush = false) {
    const preflight = await inspectGitPolicy(root)
    const remoteNames = preflight.remotes.map(entry => entry.name)
    const branchConfig = branch ? preflight.branchConfigs.find(entry => entry.name === branch) : undefined
    const remote = requestedRemote
      ?? (forPush ? branchConfig?.pushRemote ?? preflight.remotePushDefault : undefined)
      ?? (branchConfig?.remote && remoteNames.includes(branchConfig.remote) ? branchConfig.remote : undefined)
      ?? selectDefaultRemote(remoteNames)
      ?? remoteNames[0]
    if (!remote || remote.startsWith("-") || !remoteNames.includes(remote)) {
      throw new Error("No valid Git remote is configured for this repository")
    }
    return { preflight, remote, branchConfig }
  }

  async stage(request: GitStageRequest, sessionDirectories: string[]): Promise<null> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    if (!request.all && !request.paths?.length) throw new Error("Specify paths or set all=true to stage changes")
    const files = request.all ? undefined : validatePaths(root, request.paths!)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        if (request.all) {
          await assertNoUnmergedConflicts(root, "staging all changes")
          await runWrite(root, ["add", "-A"])
        } else {
          for (let offset = 0; offset < files!.length; offset += PATH_CHUNK_SIZE) {
            await runWrite(root, ["add", "--", ...files!.slice(offset, offset + PATH_CHUNK_SIZE)])
          }
        }
        return null
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async unstage(request: GitUnstageRequest, sessionDirectories: string[]): Promise<null> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    if (!request.all && !request.paths?.length) throw new Error("Specify paths or set all=true to unstage changes")
    const files = request.all ? undefined : validatePaths(root, request.paths!)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const hasHead = request.expectedCheckout ? !!request.expectedCheckout.head : Boolean(await resolveCommitRevision(root, "HEAD"))
        if (request.all) {
          if (hasHead) await runWrite(root, ["reset", "--"])
          else await runWrite(root, ["rm", "--cached", "-r", "--ignore-unmatch", "--", "."])
        } else {
          for (let offset = 0; offset < files!.length; offset += PATH_CHUNK_SIZE) {
            const chunk = files!.slice(offset, offset + PATH_CHUNK_SIZE)
            if (hasHead) await runWrite(root, ["restore", "--staged", "--", ...chunk])
            else await runWrite(root, ["rm", "--cached", "--ignore-unmatch", "--", ...chunk])
          }
        }
        return null
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async commit(request: GitCommitRequest, sessionDirectories: string[], trust: boolean | GitWriteTrust): Promise<GitCommitResult> {
    const policy = normalizeWriteTrust(trust)
    if (!policy.allowWrite) {
      throw new Error(`${GIT_WORKSPACE_UNTRUSTED_CODE}: Trust this workspace in workspace settings before committing with local Git hooks.`)
    }
    const message = request.message.replace(/\r\n/gu, "\n")
    if (!message.trim()) throw new Error("Commit message cannot be empty")
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        await assertNoUnmergedConflicts(root, "committing")
        const args = ["commit", ...(request.amend ? ["--amend"] : []), "-F", "-"]
        const result = await runWrite(root, args, {
          input: message,
          allowHooks: policy.allowHooks,
          timeout: HOOK_TIMEOUT_MS,
          literalPaths: false,
        })
        const info = await tryGitText(root, ["log", "-1", "--format=%H%x00%s"])
        const [oid = "", summary = ""] = (info ?? "").split("\0")
        const output = combinedOutput(result)
        return { oid, summary, ...(output ? { output } : {}) }
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async push(request: GitPushRequest, sessionDirectories: string[], trust: boolean | GitWriteTrust): Promise<GitPushResult> {
    const policy = normalizeWriteTrust(trust)
    if (!policy.allowWrite) {
      throw new Error(`${GIT_WORKSPACE_UNTRUSTED_CODE}: Trust this workspace in workspace settings before pushing with local Git hooks.`)
    }
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        const branch = request.branch ?? request.expectedCheckout?.branch ?? await tryGitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        if (!branch) throw new Error("Cannot push from detached HEAD")
        if (request.expectedCheckout && branch !== request.expectedCheckout.branch) throw new Error("Push branch differs from expected checkout")
        if (!isValidBranchName(branch)) throw new Error(`Invalid branch name: ${branch}`)

        const { remote, branchConfig } = await this.#resolveRemote(root, branch, request.remote, true)
        const hasUpstream = Boolean(branchConfig?.remote && branchConfig?.merge)
        const setUpstream = request.setUpstream ?? !hasUpstream
        const upstreamTarget = branchConfig?.remote === remote && branchConfig.merge?.startsWith("refs/heads/")
          ? branchConfig.merge
          : `refs/heads/${branch}`
        const refspec = `refs/heads/${branch}:${upstreamTarget}`
        const args = ["push", ...(setUpstream ? ["-u"] : []), "--", remote, refspec]
        await checkCheckout(root, request.expectedCheckout)
        const result = await runWrite(root, args, {
          allowHooks: policy.allowHooks,
          timeout: HOOK_TIMEOUT_MS,
          literalPaths: false,
        })
        const output = combinedOutput(result)
        return { remote, branch, ...(output ? { output } : {}) }
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async fetch(request: GitFetchRequest, sessionDirectories: string[]): Promise<GitFetchResult> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const branch = request.expectedCheckout?.branch ?? await tryGitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? null
        const { remote } = await this.#resolveRemote(root, branch, request.remote, false)
        const result = await runWrite(root, ["fetch", "--prune", "--", remote], {
          allowHooks: false,
          timeout: HOOK_TIMEOUT_MS,
          literalPaths: false,
        })
        const output = combinedOutput(result)
        return { remote, ...(output ? { output } : {}) }
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async pull(request: GitPullRequest, sessionDirectories: string[]): Promise<GitPullResult> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const branch = request.expectedCheckout?.branch ?? await tryGitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        if (!branch) throw new Error("Cannot pull on detached HEAD")
        if (!isValidBranchName(branch)) throw new Error(`Invalid branch name: ${branch}`)
        const activeOperation = await detectOperationState(root)
        if (activeOperation) throw new Error(`Finish or abort the active Git ${activeOperation} before pulling.`)

        const { remote, branchConfig } = await this.#resolveRemote(root, branch, request.remote, false)
        const upstreamBranch = branchConfig?.remote === remote && branchConfig.merge?.startsWith("refs/heads/")
          ? branchConfig.merge.slice("refs/heads/".length)
          : request.remote ? branch : undefined
        if (!upstreamBranch || !isValidBranchName(upstreamBranch)) {
          throw new Error(`Branch "${branch}" has no upstream tracking branch configured.`)
        }

        // Run fetch and fast-forward merge as two explicit steps so executeGit
        // enforces local-remote policy preflight and --no-recurse-submodules.
        const remoteRef = `refs/remotes/${remote}/${upstreamBranch}`
        const fetchResult = await runWrite(root, ["fetch", "--", remote, `+refs/heads/${upstreamBranch}:${remoteRef}`], {
          allowHooks: false,
          timeout: HOOK_TIMEOUT_MS,
          literalPaths: false,
        })
        await checkCheckout(root, request.expectedCheckout)
        const mergeResult = await runWrite(root, ["merge", "--ff-only", "--no-overwrite-ignore", remoteRef], {
          allowHooks: false,
          timeout: WRITE_TIMEOUT_MS,
          literalPaths: false,
        })
        const head = (await resolveCommitRevision(root, "HEAD")) ?? ""
        const output = [combinedOutput(fetchResult), combinedOutput(mergeResult)].filter(Boolean).join("\n") || undefined
        return { remote, branch, head, ...(output ? { output } : {}) }
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async discard(request: GitDiscardRequest, sessionDirectories: string[]): Promise<null> {
    if (request.kind !== "unstaged" && request.kind !== "untracked") throw new Error("Invalid Git discard kind")
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    const [filePath] = validatePaths(root, [request.path])
    if (!filePath || filePath.endsWith("/") || filePath.includes("\uFFFD") || /(^|\/)(?:\.\.|\.git)(?:\/|$)/iu.test(filePath)) {
      throw new Error("Invalid Git file path")
    }
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const canonicalRoot = await realpath(root)
        const statusOutput = await executeGit(
          ["-C", root, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none", "--", filePath],
          { optionalLocks: false, literalPaths: true, timeout: WRITE_TIMEOUT_MS },
        )
        if (isSubmodulePorcelainEntry(statusOutput.stdout, filePath)) {
          throw new Error("Cannot discard changes in a Git submodule from Source Control.")
        }
        const liveFiles = parsePorcelainV2Status(statusOutput.stdout).files

        if (request.kind === "untracked") {
          const { absolute } = await cleanupEntry(canonicalRoot, filePath)
          if (!liveFiles.some(item => item.path === filePath && item.kind === "untracked")) {
            throw new Error("Untracked file changed; refresh the changes list before discarding.")
          }
          await unlink(absolute)
          return null
        }

        const match = liveFiles.find(item => item.path === filePath && item.kind === "unstaged")
        if (!match) throw new Error("Unstaged change is no longer present; refresh the changes list.")
        if (match.status === "conflicted") throw new Error("Cannot discard an unresolved merge conflict.")
        if (match.status === "added") {
          const cleaned = await cleanupEntry(canonicalRoot, filePath).catch((error: NodeJS.ErrnoException) => {
            if (error?.code === "ENOENT") return null
            throw error
          })
          if (cleaned) await unlink(cleaned.absolute)
          await runWrite(root, ["rm", "--cached", "--ignore-unmatch", "--", filePath], { allowHooks: false })
          return null
        }
        await runWrite(root, ["restore", "--worktree", "--", filePath], { allowHooks: false })
        return null
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }

  async abort(request: GitAbortRequest, sessionDirectories: string[]): Promise<GitAbortResult> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const operation = await detectOperationState(root)
        if (!operation) throw new Error("No Git merge, rebase, cherry-pick, or revert is currently in progress.")
        const result = await runWrite(root, [operation, "--abort"], {
          allowHooks: false,
          literalPaths: false,
        })
        const output = combinedOutput(result)
        return { operation, ...(output ? { output } : {}) }
      } finally {
        this.#inspection.invalidate(root)
      }
    })
  }
}
