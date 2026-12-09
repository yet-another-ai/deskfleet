import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import type { CatalogSnapshot } from "@deskfleet/native"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SuperWorkspace } from "@deskfleet/protocol/super-agent"
import type { FollowUpServiceDeps } from "./follow-up-schedules.ts"

function normalizeDirPath(path: string): string {
  const resolved = resolve(path)
  try { return realpathSync(resolved) }
  catch { return resolved }
}

function normalizedDirKey(paths: string[]): string {
  return JSON.stringify(paths.map(normalizeDirPath))
}

/**
 * Resolve the visible Project SA (`Workspace`) owning a session from already-loaded workspaces,
 * catalog, and personal history links. Pure with respect to I/O other than directory realpath.
 */
export function resolveSessionWorkspaceFromData(
  sessionId: string,
  sessionWorkspaceId: string | undefined,
  workspaces: SuperWorkspace[],
  visibleById: Map<string, SuperWorkspace>,
  catalog: CatalogSnapshot | undefined,
  historyProjects: Record<string, string> | undefined,
): string | undefined {
  if (sessionWorkspaceId) {
    return visibleById.has(sessionWorkspaceId) ? sessionWorkspaceId : undefined
  }
  if (!catalog) return undefined

  // 1. Check if catalog already owns this session under a visible workspace.
  for (const project of catalog.workspaces) {
    if (!visibleById.has(project.id)) continue
    if (project.worktrees.some(tree => tree.sessionId === sessionId)) return project.id
  }

  // 2. Inspect loose session directories from "New Conversation".
  const looseTree = catalog.sessions.find(tree => tree.sessionId === sessionId)
  if (!looseTree || !looseTree.directories.length) return undefined
  const sessionDirs = looseTree.directories.map(d => normalizeDirPath(d.path))
  const sessionKey = JSON.stringify(sessionDirs)

  // 3. Respect an explicit personal history link if still matching the workspace's roots.
  const explicitLink = historyProjects?.[sessionId]
  if (explicitLink) {
    const linkedWs = visibleById.get(explicitLink)
    if (linkedWs) {
      const wsRoots = linkedWs.roots.map(normalizeDirPath)
      if (JSON.stringify(wsRoots) === sessionKey || (sessionDirs.length === 1 && wsRoots.includes(sessionDirs[0]!))) {
        return linkedWs.id
      }
    }
  }

  // 4. Exact root-set directory match (must be unique).
  const exactMatches = workspaces.filter(ws => normalizedDirKey(ws.roots) === sessionKey)
  if (exactMatches.length === 1) return exactMatches[0]!.id
  if (exactMatches.length > 1) return undefined

  // 5. Single-directory match against a workspace root or subdirectory containment (unique deepest match).
  if (sessionDirs.length === 1) {
    const targetDir = sessionDirs[0]!
    const directRootMatches = workspaces.filter(ws => ws.roots.map(normalizeDirPath).includes(targetDir))
    if (directRootMatches.length === 1) return directRootMatches[0]!.id
    if (directRootMatches.length > 1) return undefined

    let bestLen = -1
    let bestIds: string[] = []
    for (const ws of workspaces) {
      let wsBest = -1
      for (const root of ws.roots.map(normalizeDirPath)) {
        const rel = relative(root, targetDir)
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
          if (root.length > wsBest) wsBest = root.length
        }
      }
      if (wsBest > bestLen) {
        bestLen = wsBest
        bestIds = [ws.id]
      } else if (wsBest >= 0 && wsBest === bestLen) {
        bestIds.push(ws.id)
      }
    }
    if (bestIds.length === 1) return bestIds[0]!
  }
  return undefined
}

/**
 * Resolve which visible Project SA (`Workspace`) owns `snapshot` by workspaceId or project directory.
 * Supports unassigned "New Conversation" sessions (`workspaceId === undefined`, `catalog.sessions` dirs).
 * Returns `undefined` when no matching Project SA exists (or directory is ambiguous across workspaces)
 * and NEVER auto-creates a workspace.
 */
export async function resolveSessionWorkspace(
  deps: Pick<FollowUpServiceDeps, "workspaces" | "historyCatalog" | "superStore">,
  userId: string,
  snapshot: AgentSnapshot,
): Promise<string | undefined> {
  let workspaces
  try { workspaces = await deps.workspaces(userId) }
  catch { return undefined }
  if (!workspaces.length) return undefined
  const visibleById = new Map(workspaces.map(ws => [ws.id, ws]))
  if (snapshot.session.workspaceId) {
    return visibleById.has(snapshot.session.workspaceId) ? snapshot.session.workspaceId : undefined
  }
  if (!deps.historyCatalog) return undefined
  let catalog: CatalogSnapshot | undefined
  try { catalog = await deps.historyCatalog() }
  catch { return undefined }
  const historyProjects = deps.superStore.get(userId)?.historyProjects
  return resolveSessionWorkspaceFromData(snapshot.session.id, snapshot.session.workspaceId, workspaces, visibleById, catalog, historyProjects)
}
