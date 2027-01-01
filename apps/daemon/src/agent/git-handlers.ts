import type { AgentActor, AgentMethod } from "@deskfleet/protocol/agent"
import { resolveDirectories, type GitInspection } from "../git/inspection.ts"
import { readCommitDetail, readCommitFileDiff, readGitLog } from "../git/log.ts"
import { parseExpectedCheckout, type GitOperations } from "../git/operations.ts"
import { prepareGitWorkspace } from "../git/preparation.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import { recordId, requiredString } from "./params.ts"
import type { AgentJournal } from "./store.ts"

export type AgentGitMethod =
  | "_deskfleet/git/branches"
  | "_deskfleet/git/prepare"
  | "_deskfleet/git/status"
  | "_deskfleet/git/diff"
  | "_deskfleet/git/stage"
  | "_deskfleet/git/unstage"
  | "_deskfleet/git/commit"
  | "_deskfleet/git/push"
  | "_deskfleet/git/fetch"
  | "_deskfleet/git/pull"
  | "_deskfleet/git/discard"
  | "_deskfleet/git/abort"
  | "_deskfleet/git/log"
  | "_deskfleet/git/commit-detail"
  | "_deskfleet/git/commit-diff"

const GIT_METHODS = new Set<AgentMethod>([
  "_deskfleet/git/branches",
  "_deskfleet/git/prepare",
  "_deskfleet/git/status",
  "_deskfleet/git/diff",
  "_deskfleet/git/stage",
  "_deskfleet/git/unstage",
  "_deskfleet/git/commit",
  "_deskfleet/git/push",
  "_deskfleet/git/fetch",
  "_deskfleet/git/pull",
  "_deskfleet/git/discard",
  "_deskfleet/git/abort",
  "_deskfleet/git/log",
  "_deskfleet/git/commit-detail",
  "_deskfleet/git/commit-diff",
])

export function isAgentGitMethod(method: AgentMethod): method is AgentGitMethod {
  return GIT_METHODS.has(method)
}

export interface AgentGitHandlerDeps {
  catalog: DaemonCatalog
  journal: AgentJournal
  git: GitInspection
  gitOps: GitOperations
  track: <T>(pending: Promise<T>) => Promise<T>
  worktreeDirectories: (sessionId: string) => Promise<string[]>
}

async function workspaceDirectories(catalog: DaemonCatalog, workspaceId: string) {
  const workspace = (await catalog.native.snapshot()).workspaces.find(value => value.id === workspaceId)
  return workspace?.worktrees.find(worktree => !worktree.sessionId)?.directories ?? []
}

async function sessionBaseBranch(journal: AgentJournal, sessionId: string): Promise<string | undefined> {
  const creation = (await journal.commands(sessionId))
    .find(command => command.isCanonical && command.method === "_deskfleet/session/create")
  const baseBranch = creation?.params.baseBranch
  return typeof baseBranch === "string" && baseBranch.trim() ? baseBranch.trim() : undefined
}

export async function handleAgentGitQuery(
  deps: AgentGitHandlerDeps,
  method: AgentGitMethod,
  params: Record<string, unknown>,
  actor: AgentActor,
): Promise<unknown> {
  if (method === "_deskfleet/git/branches") {
    const workspaceId = recordId(params.workspaceId, "Workspace ID")
    const directory = (await workspaceDirectories(deps.catalog, workspaceId))[0]
    if (!directory) throw new Error("Unknown local workspace")
    return deps.git.branches(workspaceId, directory.path)
  }
  if (method === "_deskfleet/git/prepare") {
    if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and login session are required")
    const workspaceId = recordId(params.workspaceId, "Workspace ID")
    const context = params.context
    if (context !== "worktree" && context !== "directory") throw new Error("Invalid Session context")
    const confirmationToken = params.confirmationToken === undefined ? undefined : requiredString(params.confirmationToken, "confirmation token")
    const directories = await workspaceDirectories(deps.catalog, workspaceId)
    if (!directories.length) throw new Error("Unknown local workspace")
    return deps.track(prepareGitWorkspace(workspaceId, directories, context, confirmationToken))
  }
  const sessionId = recordId(params.sessionId, "Session ID")
  const directories = await deps.worktreeDirectories(sessionId)
  if (method === "_deskfleet/git/stage" || method === "_deskfleet/git/unstage"
    || method === "_deskfleet/git/commit" || method === "_deskfleet/git/push"
    || method === "_deskfleet/git/fetch" || method === "_deskfleet/git/pull"
    || method === "_deskfleet/git/discard" || method === "_deskfleet/git/abort") {
    if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and login session are required")
    const repositoryId = requiredString(params.repositoryId, "repository ID")
    const expectedCheckout = parseExpectedCheckout(params.expectedCheckout)
    if (method === "_deskfleet/git/stage" || method === "_deskfleet/git/unstage") {
      if (params.all !== undefined && typeof params.all !== "boolean") throw new Error("Invalid Git stage all flag")
      if (params.paths !== undefined && (!Array.isArray(params.paths) || !params.paths.every(item => typeof item === "string"))) {
        throw new Error("Invalid Git paths")
      }
      const request = {
        sessionId,
        repositoryId,
        expectedCheckout,
        ...(params.all !== undefined ? { all: params.all } : {}),
        ...(params.paths !== undefined ? { paths: params.paths as string[] } : {}),
      }
      return deps.track(method === "_deskfleet/git/stage"
        ? deps.gitOps.stage(request, directories)
        : deps.gitOps.unstage(request, directories))
    }
    if (method === "_deskfleet/git/fetch" || method === "_deskfleet/git/pull") {
      if (params.remote !== undefined && typeof params.remote !== "string") throw new Error("Invalid Git remote")
      const request = {
        sessionId,
        repositoryId,
        expectedCheckout,
        ...(params.remote !== undefined ? { remote: params.remote } : {}),
      }
      return deps.track(method === "_deskfleet/git/fetch"
        ? deps.gitOps.fetch(request, directories)
        : deps.gitOps.pull(request, directories))
    }
    if (method === "_deskfleet/git/discard") {
      const path = requiredString(params.path, "file path")
      if (params.kind !== "unstaged" && params.kind !== "untracked") throw new Error("Invalid Git discard kind")
      return deps.track(deps.gitOps.discard({ sessionId, repositoryId, expectedCheckout, path, kind: params.kind }, directories))
    }
    if (method === "_deskfleet/git/abort") {
      return deps.track(deps.gitOps.abort({ sessionId, repositoryId, expectedCheckout }, directories))
    }
    const { roots } = await resolveDirectories(directories)
    const targetRoot = roots.get(repositoryId)
    if (!targetRoot) throw new Error("Repository does not belong to this Session")
    const trust = await deps.catalog.resolveSessionGitTrust(sessionId, targetRoot)
    if (method === "_deskfleet/git/commit") {
      if (typeof params.message !== "string") throw new Error("Commit message is required")
      if (params.amend !== undefined && typeof params.amend !== "boolean") throw new Error("Invalid Git amend flag")
      return deps.track(deps.gitOps.commit({
        sessionId,
        repositoryId,
        expectedCheckout,
        message: params.message,
        ...(params.amend !== undefined ? { amend: params.amend } : {}),
      }, directories, trust))
    }
    if (params.remote !== undefined && typeof params.remote !== "string") throw new Error("Invalid Git remote")
    if (params.branch !== undefined && typeof params.branch !== "string") throw new Error("Invalid Git branch")
    if (params.setUpstream !== undefined && typeof params.setUpstream !== "boolean") throw new Error("Invalid Git upstream flag")
    return deps.track(deps.gitOps.push({
      sessionId,
      repositoryId,
      expectedCheckout,
      ...(params.remote !== undefined ? { remote: params.remote } : {}),
      ...(params.branch !== undefined ? { branch: params.branch } : {}),
      ...(params.setUpstream !== undefined ? { setUpstream: params.setUpstream } : {}),
    }, directories, trust))
  }
  if (method === "_deskfleet/git/log") {
    const repositoryId = requiredString(params.repositoryId, "repository ID")
    if (params.scope !== undefined && params.scope !== "head" && params.scope !== "all") throw new Error("Invalid Git log scope")
    if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || Number(params.limit) <= 0)) throw new Error("Invalid Git log limit")
    if (params.skip !== undefined && (!Number.isSafeInteger(params.skip) || Number(params.skip) < 0)) throw new Error("Invalid Git log offset")
    return readGitLog({
      sessionId,
      repositoryId,
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.limit !== undefined ? { limit: params.limit as number } : {}),
      ...(params.skip !== undefined ? { skip: params.skip as number } : {}),
    }, directories)
  }
  if (method === "_deskfleet/git/commit-detail") {
    return readCommitDetail({
      sessionId,
      repositoryId: requiredString(params.repositoryId, "repository ID"),
      oid: requiredString(params.oid, "commit OID"),
    }, directories)
  }
  if (method === "_deskfleet/git/commit-diff") {
    if (params.previousPath !== undefined && typeof params.previousPath !== "string") throw new Error("Invalid Git previous file path")
    if (params.ignoreWhitespace !== undefined && typeof params.ignoreWhitespace !== "boolean") throw new Error("Invalid Git whitespace flag")
    return readCommitFileDiff({
      sessionId,
      repositoryId: requiredString(params.repositoryId, "repository ID"),
      oid: requiredString(params.oid, "commit OID"),
      path: requiredString(params.path, "file path"),
      ...(params.previousPath ? { previousPath: params.previousPath } : {}),
      ...(params.ignoreWhitespace === true ? { ignoreWhitespace: true } : {}),
    }, directories)
  }
  const mode = params.mode
  if (mode !== undefined && mode !== "base" && mode !== "uncommitted") throw new Error("Invalid Git mode")
  const effectiveMode = mode ?? "uncommitted"
  const baseBranch = effectiveMode === "base" ? await sessionBaseBranch(deps.journal, sessionId) : undefined
  if (method === "_deskfleet/git/status") {
    if (params.force !== undefined && typeof params.force !== "boolean") throw new Error("Invalid Git refresh flag")
    const { workspaceTrusted } = await deps.catalog.resolveSessionGitTrust(sessionId)
    const snapshot = await deps.git.status(sessionId, directories, params.force === true, effectiveMode, baseBranch, workspaceTrusted)
    const repositories = await Promise.all(snapshot.repositories.map(async repo => {
      const { allowHooks } = await deps.catalog.resolveSessionGitTrust(sessionId, repo.root)
      return { ...repo, hooksTrusted: allowHooks }
    }))
    return { ...snapshot, repositories }
  }
  const kind = params.kind
  if (kind !== "branch" && kind !== "staged" && kind !== "unstaged" && kind !== "untracked") throw new Error("Invalid Git diff kind")
  if (kind === "branch" && effectiveMode !== "base") throw new Error("Invalid Git diff kind")
  if (params.ignoreWhitespace !== undefined && typeof params.ignoreWhitespace !== "boolean") throw new Error("Invalid Git whitespace flag")
  if (params.includeContext !== undefined && typeof params.includeContext !== "boolean") throw new Error("Invalid Git context flag")
  return deps.git.diff({
    sessionId,
    repositoryId: requiredString(params.repositoryId, "repository ID"),
    path: requiredString(params.path, "file path"),
    kind,
    ...(mode ? { mode } : {}),
    ...(params.ignoreWhitespace === true ? { ignoreWhitespace: true } : {}),
    ...(params.includeContext === true ? { includeContext: true } : {}),
  }, directories, baseBranch)
}
