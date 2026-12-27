import type { CatalogDirectory } from "@deskfleet/client/catalog"
import { defineStore } from "pinia"
import { onScopeDispose, shallowReactive } from "vue"

interface WorkspaceDraft {
  name: string
  directories: CatalogDirectory[]
  trusted: boolean
  trustChanged?: boolean
}

interface Attempt<T> {
  draft: T
  pending: boolean
  error?: string
}

type Lifecycle = "archive" | "restore" | "delete"

/** These are display overlays owned by the registration. Only the daemon can
 * publish actual names, paths, trust, identifiers and lifecycle changes. */
export const useCatalogEditsStore = defineStore("catalog-edits", () => {
  const renames = shallowReactive(new Map<string, Attempt<string>>())
  const workspaces = shallowReactive(new Map<string, Attempt<WorkspaceDraft>>())
  const lifecycle = shallowReactive(new Map<string, Attempt<Lifecycle>>())
  const creation = shallowReactive(new Map<string, Attempt<WorkspaceDraft>>())
  let disposed = false
  let intent = 0
  onScopeDispose(() => { disposed = true })

  // A new choice always retires automatic page navigation. Row dialogs
  // have their own owners and can finish independently of other rows.
  function beginIntent(ownsDialog?: () => boolean): () => boolean {
    const current = ++intent
    return () => !disposed && (ownsDialog ? ownsDialog() : intent === current)
  }

  async function submit<T>(rows: Map<string, Attempt<T>>, id: string, draft: T, save: () => Promise<void>): Promise<void> {
    if (disposed || rows.get(id)?.pending) return
    rows.set(id, { draft, pending: true })
    try {
      await save()
      if (!disposed) rows.delete(id)
    } catch (reason) {
      if (!disposed) rows.set(id, { draft, pending: false, error: reason instanceof Error ? reason.message : String(reason) })
      throw reason
    }
  }

  function pendingTitle(id: string): string | undefined {
    const attempt = renames.get(id)
    return attempt?.pending ? attempt.draft.trim() : undefined
  }
  function pendingWorkspaceName(id: string): string | undefined {
    const attempt = workspaces.get(id)
    return attempt?.pending ? attempt.draft.name : undefined
  }

  return { renames, workspaces, creation, lifecycle, beginIntent, pendingTitle, pendingWorkspaceName, submit }
})
