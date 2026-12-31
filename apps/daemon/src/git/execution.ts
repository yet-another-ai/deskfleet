import { execFile } from "node:child_process"
import { mkdtemp, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gitExpandUserPath, gitInspectPolicy, type GitPolicyPreflight } from "@deskfleet/native"
import { withGitFilterOverrides } from "./filter-overrides.ts"

export interface GitExecutionOptions {
  maxBuffer?: number
  timeout?: number
  input?: string
  literalPaths?: boolean
  optionalLocks?: boolean
  acceptExit?: number[]
  /** Allow repository-local Git hooks (only for explicit user actions on trusted workspaces). */
  allowHooks?: boolean
}

const POLICY_PREFIX = "GIT_POLICY:"
let hooks: Promise<string> | undefined

export class GitPolicyError extends Error {}

export class GitTimeoutError extends Error {
  readonly code = "ETIMEDOUT"
  constructor(message = "Git automation timed out") { super(message) }
}

function environment(options: GitExecutionOptions): NodeJS.ProcessEnv {
  const env = { ...process.env }
  // Discard inherited repository paths, config injection, tracing, and helper
  // overrides. Host-owned system/global config and SSH configuration remain trusted.
  for (const name of Object.keys(env)) if (/^GIT_/iu.test(name) || /^SSH_ASKPASS$/iu.test(name)) delete env[name]
  return { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh:file",
    GIT_LITERAL_PATHSPECS: options.literalPaths ? "1" : "0",
    ...(options.optionalLocks === false ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
  }
}

function run(args: string[], options: GitExecutionOptions, env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = execFile("git", args, { env, encoding: "utf8", windowsHide: true,
      timeout: options.timeout ?? 20_000, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      // execFile kills the child on timeout or buffer overflow. For a timeout
      // it can report just the full command line, with no exit code or stderr.
      if (error?.killed && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new GitTimeoutError())
        return
      }
      if (error && !(typeof error.code === "number" && options.acceptExit?.includes(error.code))) {
        // Preserve stdout/code so bounded diff callers can return truncated patches.
        Object.assign(error, { stdout, stderr })
        if (stderr.trim() && !error.message.includes(stderr.trim())) error.message += `\n${stderr.trim()}`
        reject(error)
      } else accept({ stdout, stderr })
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(options.input)
  })
}

export async function checkoutRoot(path: string): Promise<string> {
  let directory = await realpath(path)
  for (;;) {
    if (await stat(join(directory, ".git")).then(() => true, () => false)) return directory
    const parent = dirname(directory)
    if (parent === directory) throw new Error("not a git repository")
    directory = parent
  }
}

/** Validate repository-local policy and collect effective config metadata in-process. */
export async function inspectGitPolicy(path: string, gitDirOnly = false): Promise<GitPolicyPreflight> {
  try {
    return await gitInspectPolicy(path, gitDirOnly)
  } catch (reason) {
    const text = reason instanceof Error ? reason.message : String(reason)
    if (text.startsWith(POLICY_PREFIX)) throw new GitPolicyError(text.slice(POLICY_PREFIX.length))
    throw reason
  }
}

async function withDeadline<T>(start: () => Promise<T>, remaining: () => number): Promise<T> {
  const ms = remaining()
  const work = start()
  // Attach a no-op rejection handler so a later native failure after ETIMEDOUT
  // cannot become an unhandled rejection.
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GitTimeoutError()), ms)
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** System Git used by daemon automation, guarded by native in-process policy preflight. */
export async function executeGit(args: string[], options: GitExecutionOptions = {}): Promise<{ stdout: string; stderr: string }> {
  const deadline = performance.now() + (options.timeout ?? 20_000)
  const remaining = () => {
    const ms = Math.ceil(deadline - performance.now())
    if (ms <= 0) throw new GitTimeoutError()
    return ms
  }
  const env = environment(options)
  hooks ??= mkdtemp(join(tmpdir(), "deskfleet-git-hooks-"))
  const context = args[0] === "-C" || args[0] === "--git-dir" ? args.slice(0, 2) : undefined
  if (!context || !context[1]) throw new Error("Git automation requires an explicit repository")
  const repositoryPath = context[1]

  const preflight = await withDeadline(() => inspectGitPolicy(repositoryPath, context[0] === "--git-dir"), remaining)
  return withGitFilterOverrides(preflight.disabledFilters, async filterFlags => {
    const hookFlags = options.allowHooks ? [] : ["-c", `core.hooksPath=${await hooks}`]
    const flags = ["--no-pager", ...hookFlags, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...filterFlags]

    const command = args[2]
    if (command === "fetch" || command === "ls-remote" || command === "push") {
      const separator = args.indexOf("--", 3)
      if (separator < 0 || !args[separator + 1]) throw new Error("Git remote must follow --")
      const remote = args[separator + 1]!
      // Use `git remote get-url` so host `url.*.insteadOf` / `pushInsteadOf` rewrites are resolved before local-target inspection.
      const getUrlArgs = command === "push" ? ["remote", "get-url", "--push", remote] : ["remote", "get-url", remote]
      let url = (await run([...flags, ...context, ...getUrlArgs], { timeout: remaining() }, env)).stdout.trimEnd()
      if (url.startsWith("~")) url = await withDeadline(() => gitExpandUserPath(url), remaining)
      // Local transports execute upload-pack / receive-pack as this OS user. Validate that
      // repository's metadata as well as the source repository's policy.
      const local = url.startsWith("file:") ? fileURLToPath(url)
        : isAbsolute(url) || !/^[a-z][a-z0-9+.-]*:|^[^/]+:/iu.test(url) ? resolve(context[0] === "-C" ? repositoryPath : dirname(repositoryPath), url)
        : undefined
      if (local) await withDeadline(() => inspectGitPolicy(local, true), remaining)
    }

    const invocation = args.slice()
    if (command === "diff" || command === "show" || command === "log") {
      invocation.splice(3, 0, "--no-ext-diff", "--no-textconv")
    }
    // A per-submodule fetch/push setting can override submodule.recurse=false. Avoid
    // contacting targets that have not passed the remote policy inspection above.
    if (command === "fetch") invocation.splice(invocation.indexOf("--", 3), 0, "--no-recurse-submodules")
    if (command === "push") invocation.splice(invocation.indexOf("--", 3), 0, "--recurse-submodules=no")
    try {
      return await run([...flags, ...invocation], { ...options, timeout: remaining() }, env)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") Object.assign(error, { gitCommandOutput: true })
      throw error
    }
  })
}
