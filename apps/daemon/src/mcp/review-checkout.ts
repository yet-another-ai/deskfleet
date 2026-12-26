import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { CatalogDirectory } from "@deskfleet/protocol/catalog"
import type { DaemonCatalog } from "../machine/catalog.ts"
import { gitText, resolveCheckoutRoot, resolveCommitRevision } from "../git/client.ts"
import { GitPolicyError, GitTimeoutError } from "../git/execution.ts"

export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

/** A single artifact SHA must identify the entire checkout, including when
 * several Workspace directories are subdirectories of the same repository. */
async function reviewRoot(directories: CatalogDirectory[]) {
  let root: string | undefined
  for (const directory of directories) {
    const workdir = await resolveCheckoutRoot(directory.path)
    if (!workdir || (root && workdir !== root)) return
    root = workdir
  }
  return root
}

/** Resolve on the selected registration. Fail closed when another machine
 * does not have the commit locally. Never fall back to a branch tip. */
export async function reviewBaseRevisions(directories: CatalogDirectory[], revision: string) {
  if (!commitId.test(revision)) throw new Error("A full Git revision is required")
  const root = await reviewRoot(directories)
  if (!root) throw new Error("Git review requires one repository per Workspace")
  if (await resolveCommitRevision(root, revision) !== revision) throw new Error("Review commit unavailable on this machine")
  return directories.map(({ path }) => ({ path, revision }))
}

/** Inspect either a fresh reviewer before dispatch, or a verified terminal
 * turn. A stale result cannot borrow a later turn's current working tree. */
export async function checkoutRevision(
  catalog: Pick<DaemonCatalog, "sessionWorktree">, snapshot: AgentSnapshot, turnId?: string,
): Promise<string | undefined> {
  const { session } = snapshot
  const latest = snapshot.turns.at(-1)
  if (session.context !== "worktree" || session.archiveState !== "active" || session.lifecycle !== "ready") return
  if (latest?.id !== turnId || (latest && latest.state !== "completed")) return
  const tree = await catalog.sessionWorktree(session.id)
  if (!tree || tree.sessionId !== session.id || tree.workspaceId !== session.workspaceId) return
  try {
    const root = await reviewRoot(tree.directories)
    return root ? await cleanHead(root) : undefined
  } catch (error) {
    // A policy denial or an oversized status cannot attest this checkout.
    // Other failures are retryable. Keep paths and Git output local.
    if (error instanceof GitPolicyError) return
    if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return
    if (error instanceof GitTimeoutError) throw error
    throw new Error("Unable to inspect the review checkout", { cause: error })
  }
}

async function cleanHead(root: string) {
  // A single status invocation reads both the commit and all index, unstaged
  // and untracked changes. Do not return any paths or output to the model.
  const status = await gitText(root, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none"],
    { timeout: 5000, maxBuffer: 64 * 1024 })
  const lines = status.split(/\r?\n/u)
  if (lines.some(line => !line.startsWith("# "))) return
  const revision = lines.find(line => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length)
  return revision && commitId.test(revision) ? revision : undefined
}
