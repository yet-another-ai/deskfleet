import type { CatalogDirectory, CatalogSnapshot, CatalogWorkspace, CatalogWriteReceipt } from "@deskfleet/protocol/catalog"

export type { CatalogDirectory, CatalogSnapshot, CatalogWorkspace, CatalogWorktree } from "@deskfleet/protocol/catalog"

export const CATALOG_CHANGED_EVENT = "deskfleet:catalog-changed"

/** Manage the persistent workspace catalog on the local daemon. */
export interface CatalogApi {
  /** Live reads require the owning daemon; ordinary reads can use its synchronized replica. */
  list(options?: { live?: boolean; background?: boolean }): Promise<CatalogSnapshot>
  createWorkspace(name: string, directories: CatalogDirectory[], trusted?: boolean): Promise<CatalogWorkspace & CatalogWriteReceipt>
  updateWorkspace(workspaceId: string, name: string, directories: CatalogDirectory[], trusted?: boolean): Promise<CatalogWorkspace & CatalogWriteReceipt>
  deleteWorkspace(workspaceId: string): Promise<void | CatalogWriteReceipt>
  /** Report write eligibility synchronously while the remote roster is being reconciled. */
  onWriteAvailability?(listener: (available: boolean) => void): () => void
  /** An inventory hint alone does not invalidate the machine roster. */
  onChanged(listener: (sessionId?: string, source?: "inventory") => void): () => void
}
