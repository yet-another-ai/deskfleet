// These records mirror the Rust napi catalog boundary, which the daemon asserts
// in native-contracts.ts. IDs stay decimal strings.
export interface CatalogDirectory {
  path: string
}
export interface CatalogWorktree {
  id: string
  workspaceId?: string
  sessionId?: string
  directories: CatalogDirectory[]
}
export interface CatalogWorkspace {
  id: string
  name: string
  trusted?: boolean
  worktrees: CatalogWorktree[]
}
export interface CatalogWorkspaceSession {
  id: string
  machineId: string
  workspaceId?: string
}
export interface NativeCatalogSnapshot {
  teamId: string
  machineId: string
  machineName: string
  workspaces: CatalogWorkspace[]
  sessions: CatalogWorktree[]
}

/** A branch locator contains no remote credentials or local filesystem paths. */
export interface GitHubBranch {
  repository: string
  headRepository: string
  branch: string
}
export interface SessionGitHubBranches {
  sessionId: string
  repositories: GitHubBranch[]
}
export interface CatalogSessionArchiveState {
  archiveState: "active" | "archiving" | "archived"
  lastEventSeq: string
}
export interface CatalogSnapshot extends NativeCatalogSnapshot {
  /** The committed server inventory version. Direct daemon reads omit this. */
  inventoryRevision?: string
  /** All journal Sessions, including archived and unprovisioned records. */
  sessionIds: string[]
  /** Authoritative daemon session archive states keyed by session ID. */
  sessionArchiveStates?: Record<string, CatalogSessionArchiveState>
  githubBranches?: SessionGitHubBranches[]
  workspaceGithubRepositories?: { workspaceId: string; repositories: string[] }[]
}

export interface ManagedWorkspaceSession extends CatalogWorkspaceSession {
  worktree: CatalogWorktree
}

/** Remote workspace writes reserve a lower bound for the next inventory publication. */
export interface CatalogWriteReceipt { inventoryRevision?: string }

export interface CatalogMethods {
  catalogList: { params: Record<string, never>; result: CatalogSnapshot }
  workspaceCreate: { params: { name: string; directories: CatalogDirectory[]; trusted?: boolean }; result: CatalogWorkspace & CatalogWriteReceipt }
  workspaceUpdate: { params: { workspaceId: string; name: string; directories: CatalogDirectory[]; trusted?: boolean }; result: CatalogWorkspace & CatalogWriteReceipt }
  workspaceDelete: { params: { workspaceId: string }; result: CatalogWriteReceipt | null }
  workspaceSessionCreate: { params: { workspaceId: string }; result: ManagedWorkspaceSession }
  workspaceSessionDestroy: { params: { sessionId: string }; result: null }
}

export type CatalogEvent = { kind: "catalogChanged" }
export type CatalogRequest = {
  [M in keyof CatalogMethods]: { method: M; params: CatalogMethods[M]["params"] }
}[keyof CatalogMethods]

export function resourceId(value: unknown): void {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/u.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) {
    throw new Error("Invalid catalog resource ID")
  }
}

function name(value: unknown): void {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > 256) {
    throw new Error("Catalog names must contain between 1 and 256 characters")
  }
}

export function validateCatalogParams(method: keyof CatalogMethods, params: Record<string, unknown>): void {
  if (method === "workspaceUpdate" || method === "workspaceDelete" || method === "workspaceSessionCreate") resourceId(params.workspaceId)
  if (method === "workspaceSessionDestroy") resourceId(params.sessionId)
  if (method !== "workspaceCreate" && method !== "workspaceUpdate") return
  name(params.name)
  if (params.trusted !== undefined && typeof params.trusted !== "boolean") throw new Error("Invalid workspace trust flag")
  if (!Array.isArray(params.directories) || params.directories.length === 0) throw new Error("A workspace needs at least one directory")
  const paths = new Set<string>()
  for (const directory of params.directories as unknown[]) {
    if (!directory || typeof directory !== "object" || !("path" in directory) || "name" in directory) throw new Error("Directories contain only paths")
    if (typeof directory.path !== "string" || !directory.path || directory.path.includes("\0") || directory.path.length > 4096) {
      throw new Error("Invalid directory path")
    }
    if (paths.has(directory.path)) throw new Error("Workspace directory paths must be unique")
    paths.add(directory.path)
  }
}
