import { isAbsolute, resolve } from "node:path"
import {
  GIT_WORKSPACE_UNTRUSTED_CODE,
  type GitCheckout,
  type GitCommitRequest,
  type GitCommitResult,
  type GitPushRequest,
  type GitPushResult,
  type GitStageRequest,
  type GitUnstageRequest,
} from "@deskfleet/protocol/git"
import { isValidBranchName, optionalGitExit1, resolveCommitRevision, selectDefaultRemote, tryGitText } from "./client.ts"
import { executeGit, GitPolicyError, GitTimeoutError, inspectGitPolicy, type GitExecutionOptions } from "./execution.ts"
import { resolveDirectories, within, type GitInspection } from "./inspection.ts"

const WRITE_TIMEOUT_MS = 25_000
const HOOK_TIMEOUT_MS = 55_000
const MAX_STAGE_PATHS = 2_000
const PATH_CHUNK_SIZE = 200

type CommandError = Error & { stdout?: string; stderr?: string; code?: string | number; signal?: string }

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

  async stage(request: GitStageRequest, sessionDirectories: string[]): Promise<null> {
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    if (!request.all && !request.paths?.length) throw new Error("Specify paths or set all=true to stage changes")
    const files = request.all ? undefined : validatePaths(root, request.paths!)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        if (request.all) {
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

  async commit(request: GitCommitRequest, sessionDirectories: string[], workspaceTrusted: boolean): Promise<GitCommitResult> {
    if (!workspaceTrusted) {
      throw new Error(`${GIT_WORKSPACE_UNTRUSTED_CODE}: Trust this workspace in workspace settings before committing with local Git hooks.`)
    }
    const message = request.message.replace(/\r\n/gu, "\n")
    if (!message.trim()) throw new Error("Commit message cannot be empty")
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        await checkCheckout(root, request.expectedCheckout)
        const args = ["commit", ...(request.amend ? ["--amend"] : []), "-F", "-"]
        const result = await runWrite(root, args, {
          input: message,
          allowHooks: true,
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

  async push(request: GitPushRequest, sessionDirectories: string[], workspaceTrusted: boolean): Promise<GitPushResult> {
    if (!workspaceTrusted) {
      throw new Error(`${GIT_WORKSPACE_UNTRUSTED_CODE}: Trust this workspace in workspace settings before pushing with local Git hooks.`)
    }
    const root = await this.#resolveRoot(request.repositoryId, sessionDirectories)
    return this.#serialize(root, async () => {
      try {
        const branch = request.branch ?? request.expectedCheckout?.branch ?? await tryGitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        if (!branch) throw new Error("Cannot push from detached HEAD")
        if (request.expectedCheckout && branch !== request.expectedCheckout.branch) throw new Error("Push branch differs from expected checkout")
        if (!isValidBranchName(branch)) throw new Error(`Invalid branch name: ${branch}`)

        const preflight = await inspectGitPolicy(root)
        const remoteNames = preflight.remotes.map(entry => entry.name)
        const branchConfig = preflight.branchConfigs.find(entry => entry.name === branch)
        const remote = request.remote
          ?? branchConfig?.pushRemote
          ?? preflight.remotePushDefault
          ?? (branchConfig?.remote && remoteNames.includes(branchConfig.remote) ? branchConfig.remote : undefined)
          ?? selectDefaultRemote(remoteNames)
          ?? remoteNames[0]
        if (!remote || remote.startsWith("-") || !remoteNames.includes(remote)) {
          throw new Error("No valid Git remote is configured for this repository")
        }

        const hasUpstream = Boolean(branchConfig?.remote && branchConfig?.merge)
        const setUpstream = request.setUpstream ?? !hasUpstream
        const upstreamTarget = branchConfig?.remote === remote && branchConfig.merge?.startsWith("refs/heads/")
          ? branchConfig.merge
          : `refs/heads/${branch}`
        const refspec = `refs/heads/${branch}:${upstreamTarget}`
        const args = ["push", ...(setUpstream ? ["-u"] : []), "--", remote, refspec]
        await checkCheckout(root, request.expectedCheckout)
        const result = await runWrite(root, args, {
          allowHooks: true,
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
}
