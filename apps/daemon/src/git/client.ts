import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, relative, resolve, sep } from "node:path"
import { gitIgnoredPaths } from "@deskfleet/native"
import type { GitFileChange, GitFileStatus } from "@deskfleet/protocol/git"
import { executeGit, inspectGitPolicy, type GitExecutionOptions } from "./execution.ts"

const statuses: Record<string, GitFileStatus> = {
  M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", T: "typeChanged", U: "conflicted",
}
const posix = (path: string) => path.split(sep).join("/")

export function isValidBranchName(branch: string): boolean {
  return Boolean(branch) && !branch.startsWith("-") && branch !== "HEAD" && !branch.endsWith("/HEAD")
    && !branch.includes("..") && !branch.includes("@{") && !/[\0-\x20\x7f~^:?*[\\]/u.test(branch)
}

export function assertValidBranchName(branch: string): void {
  if (!isValidBranchName(branch)) throw new Error(`Invalid base branch: ${branch}`)
}

// Accidental git init in $HOME or / turns both machine-scoped Sessions and any
// non-Git child directory into a full-disk status scan and FSEvents storm.
// Refuse those toplevel roots while keeping real child repositories inside $HOME usable.
export async function isProtectedRoot(root: string): Promise<boolean> {
  if (dirname(root) === root) return true
  const home = await realpath(homedir()).catch(() => resolve(homedir()))
  return root === home
}

export async function gitText(root: string, args: string[], options: GitExecutionOptions = {}): Promise<string> {
  return (await executeGit(["-C", root, ...args], {
    optionalLocks: false, maxBuffer: 1024 * 1024, timeout: 15_000, ...options,
  })).stdout.replace(/\r?\n$/u, "")
}

/** Return stdout or undefined when Git exits with code 1 (missing ref, non-ancestor, detached HEAD). */
export async function optionalGitExit1(root: string, args: string[], options: GitExecutionOptions = {}): Promise<string | undefined> {
  try { return await gitText(root, args, options) }
  catch (error) {
    if ((error as { code?: number }).code === 1) return undefined
    throw error
  }
}

export async function tryGitText(root: string, args: string[], options: GitExecutionOptions = {}): Promise<string | undefined> {
  return gitText(root, args, options).catch(() => undefined)
}

/** Resolve the physical checkout root via native policy preflight; returns null outside a Git repo. */
export async function resolveCheckoutRoot(path: string): Promise<string | null> {
  try {
    return (await inspectGitPolicy(path)).workdir ?? null
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (/not a git repository/u.test(detail)) return null
    throw error
  }
}

/** Classify absolute paths inside `root` against Git's ignore stack in-process (`--no-index`). */
export async function checkIgnoredPaths(root: string | undefined, paths: string[]): Promise<Set<string>> {
  if (!root || !paths.length) return new Set()
  const relativePaths = paths.map(path => posix(relative(root, path)))
  const ignored = await gitIgnoredPaths(root, relativePaths)
  return new Set(ignored.map(path => resolve(root, path)))
}

export function selectDefaultRemote(remotes: readonly string[]): string | undefined {
  return remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined
}

export async function resolveCommitRevision(root: string, ref: string): Promise<string | null> {
  return (await tryGitText(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) ?? null
}

/** Resolve the repository's recorded default reference without guessing from a feature checkout's HEAD. */
export async function resolveDefaultReference(root: string): Promise<{ name: string; revision: string } | undefined> {
  const preflight = await inspectGitPolicy(root)
  const remotes = preflight.remotes.map(remote => remote.name)
  const remote = selectDefaultRemote(remotes)
  if (remote) {
    const reference = await optionalGitExit1(root, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`])
    const revision = reference && await optionalGitExit1(root, ["rev-parse", "--verify", "--quiet", `${reference}^{commit}`])
    if (reference && revision) return { name: reference, revision }
    return undefined
  }
  if (remotes.length) return undefined
  for (const branch of ["main", "master"]) {
    const reference = `refs/heads/${branch}`
    const revision = await optionalGitExit1(root, ["rev-parse", "--verify", "--quiet", `${reference}^{commit}`])
    if (revision) return { name: reference, revision }
  }
  return undefined
}

/** Resolve the merge-base commit for `base` comparison mode. */
export async function resolveBaseRevision(root: string, head: string | null, baseBranch?: string): Promise<{ branch: string; revision: string } | null> {
  if (!head) return null
  const candidates: [string, string][] = baseBranch && isValidBranchName(baseBranch)
    ? [[baseBranch, `refs/heads/${baseBranch}`], [baseBranch, `refs/remotes/${baseBranch}`]] : []
  const preflight = await inspectGitPolicy(root)
  const remote = selectDefaultRemote(preflight.remotes.map(entry => entry.name))
  if (remote && !remote.startsWith("-")) {
    const symbolic = await tryGitText(root, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`])
    if (symbolic?.startsWith("refs/remotes/")) candidates.push([symbolic.slice("refs/remotes/".length), symbolic])
    candidates.push([`${remote}/main`, `refs/remotes/${remote}/main`], [`${remote}/master`, `refs/remotes/${remote}/master`])
  }
  candidates.push(["main", "refs/heads/main"], ["master", "refs/heads/master"])
  for (const [branch, ref] of candidates) {
    const target = await resolveCommitRevision(root, ref)
    const revision = target && await tryGitText(root, ["merge-base", target, head])
    if (revision) return { branch, revision }
  }
  return null
}

function afterSpaces(line: string, count: number): string | undefined {
  let cursor = 0
  for (let seen = 0; seen < count; seen++) {
    const space = line.indexOf(" ", cursor)
    if (space < 0) return undefined
    cursor = space + 1
  }
  return line.slice(cursor)
}

/** Parse `git status --porcelain=v2 --branch -z` output (SHA-1, SHA-256, unborn, reftable). */
export function parsePorcelainV2Status(
  text: string,
  truncated = false,
): { branch: string | null; head: string | null; upstream: string | null; ahead: number; behind: number; files: GitFileChange[] } {
  const fields = text.split("\0")
  if (truncated) fields.pop()
  let branch: string | null = null
  let head: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const files: GitFileChange[] = []
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!
    if (!field) continue
    if (field.startsWith("# branch.oid ")) {
      const oid = field.slice("# branch.oid ".length)
      head = oid === "(initial)" ? null : oid
      continue
    }
    if (field.startsWith("# branch.head ")) {
      const name = field.slice("# branch.head ".length)
      branch = name === "(detached)" ? null : name
      continue
    }
    if (field.startsWith("# branch.upstream ")) {
      upstream = field.slice("# branch.upstream ".length) || null
      continue
    }
    if (field.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/u.exec(field.slice("# branch.ab ".length))
      if (match) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
      continue
    }
    if (field.startsWith("# ") || field.startsWith("! ")) continue
    if (field.startsWith("? ")) {
      files.push({ path: field.slice(2), kind: "untracked", status: "untracked", additions: null, deletions: null })
      continue
    }
    if (field.startsWith("u ")) {
      const path = afterSpaces(field, 10)
      if (path !== undefined) files.push({ path, kind: "unstaged", status: "conflicted", additions: null, deletions: null })
      continue
    }
    if (field.startsWith("1 ") || field.startsWith("2 ")) {
      const isRename = field[0] === "2"
      const xy = field.slice(2, 4)
      const path = afterSpaces(field, isRename ? 9 : 8)
      const previousPath = isRename ? fields[++index] : undefined
      if (path === undefined || (isRename && previousPath === undefined)) break
      for (const [position, kind] of [[0, "staged"], [1, "unstaged"]] as const) {
        const code = xy[position]!
        if (code === ".") continue
        files.push({
          path, kind, status: statuses[code] ?? "modified",
          ...(/[RC]/u.test(code) && previousPath ? { previousPath } : {}),
          additions: null, deletions: null,
        })
      }
    }
  }
  return { branch, head, upstream, ahead, behind, files }
}
