import { Deferred } from "@deskfleet/client/core/deferred"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import type { ProviderWorkspaceDiscovery } from "@deskfleet/protocol/provider"
import { defineStore } from "pinia"
import { onScopeDispose, reactive } from "vue"
import { useMachineClient } from "../composables/usePlatformClient.ts"
import { runBatch } from "../services/run-batch.ts"
import { pathKey } from "../services/workspace-path.ts"

type Candidate = ProviderWorkspaceDiscovery["candidates"][number]
type ImportRow = Candidate & { selected: boolean; status: "available" | "existing" | "importing" | "imported"; error?: string }
interface ImportJob {
  discovery?: ProviderWorkspaceDiscovery
  rows: ImportRow[]
  importing: boolean
  importError?: string
}

function workspacePaths(catalog: CatalogSnapshot): Set<string> {
  return new Set(catalog.workspaces.flatMap(workspace => workspace.worktrees
    .filter(worktree => !worktree.sessionId).flatMap(worktree => worktree.directories.map(directory => pathKey(directory.path)))))
}

const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)

/** createMachineRuntimes owns one Pinia and a fixed client per (Team, Machine).
 * Switching tabs keeps that pair alive for the original job. Changing Team or
 * removing the registration disposes it, including requests waiting to start. */
export const useWorkspaceImportsStore = defineStore("workspace-imports", () => {
  const client = useMachineClient()
  const jobs = new Map<string, ImportJob>()
  const pendingPaths = new Map<string, Promise<void>>()
  let disposed = false
  onScopeDispose(() => { disposed = true; jobs.clear(); pendingPaths.clear() })

  function open(id: string): ImportJob {
    const job = jobs.get(id) ?? reactive<ImportJob>({ rows: [], importing: false, importError: undefined })
    jobs.set(id, job)
    return job
  }

  function release(id: string, job: ImportJob): void {
    if (!job.importing && jobs.get(id) === job) jobs.delete(id)
  }

  async function discover(id: string, job: ImportJob): Promise<ProviderWorkspaceDiscovery> {
    if (job.discovery) return job.discovery
    const [result, catalog] = await Promise.all([client.providers.discoverWorkspaces(id), client.catalog.list({ live: true })])
    if (jobs.get(id) !== job) return result
    const existing = workspacePaths(catalog)
    const distinct = new Map<string, Candidate>()
    for (const candidate of result.candidates) {
      const key = pathKey(candidate.path)
      if (!distinct.has(key)) distinct.set(key, candidate)
    }
    job.rows = Array.from(distinct, ([key, candidate]) => ({
      ...candidate, selected: false, status: existing.has(key) ? "existing" : "available",
    }))
    job.discovery = result
    return result
  }

  async function importSelected(job: ImportJob): Promise<void> {
    const pending = job.rows.filter(row => row.selected && row.status === "available")
    if (disposed || job.importing || !pending.length) return
    job.importing = true
    job.importError = undefined
    // Two providers can discover the same path. Reserve before the live read, including on retry.
    const keys = pending.map(row => pathKey(row.path))
    const previous = keys.map(key => pendingPaths.get(key))
    const { promise, resolve } = new Deferred()
    for (const key of keys) pendingPaths.set(key, promise)
    try {
      await Promise.all(previous)
      if (disposed) return
      const existing = workspacePaths(await client.catalog.list({ live: true }))
      await runBatch(pending, 2, async row => {
        if (disposed) return
        row.error = undefined
        if (existing.has(pathKey(row.path))) { row.status = "existing"; row.selected = false; return }
        row.status = "importing"
        try {
          await client.catalog.createWorkspace(row.name, [{ path: row.path }])
          row.status = "imported"
          row.selected = false
        } catch (reason) {
          row.status = "available"
          row.error = message(reason)
        }
      })
    } catch (reason) { job.importError = message(reason) }
    finally {
      job.importing = false
      resolve()
      for (const key of keys) if (pendingPaths.get(key) === promise) pendingPaths.delete(key)
    }
  }

  return { open, release, discover, importSelected }
})
