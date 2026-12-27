import type { CatalogSnapshot, CatalogWorkspace } from "@deskfleet/client/catalog"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { hasInjectionContext, inject, type InjectionKey } from "vue"
import type { SessionActivity } from "./agent-conversation.ts"
import { cacheTransaction } from "./conversation-cache.ts"
import { isPrivateAgentWorkspace } from "./workspace-agent-navigation.ts"

// The sidebar has its own IndexedDB store and budget. Neither startup nor
// eviction has to wait for serialization or decoding of a transcript page.
const maxRegistrations = 32
export const previewSessionLimit = 128
const maxWorkspaces = 64
const maxSessionBytes = 2048
const maxAge = 24 * 60 * 60 * 1000

export type SidebarSession = Pick<AgentSessionRecord,
  "id" | "workspaceId" | "title" | "context" | "provider" | "archiveState" | "createdAt" | "lastEventSeq"
  | "lastMessageAt" | "lastCompletedSeq" | "lastReadSeq" | "markedUnreadSeq"
> & { working?: SessionActivity | false }
type RecordSource = Omit<SidebarSession, "working"> & { working?: boolean | SessionActivity }

interface Preview {
  inventoryRevision?: string
  workspaces?: CatalogWorkspace[]
  sessions?: SidebarSession[]
}
interface Row extends Preview {
  key: string
  touched: number
  epoch?: string
}

export interface MachinePreview {
  read(): Promise<Preview | undefined>
  begin(epoch: string): Promise<void>
  catalog(snapshot: CatalogSnapshot): Promise<void>
  replace(rows: readonly RecordSource[]): Promise<void>
  update(row: RecordSource): Promise<void>
  remove(id: string): Promise<void>
  clear(): Promise<void>
}
export const machinePreviewKey: InjectionKey<MachinePreview> = Symbol("machine sidebar preview")
export const useMachinePreview = () => hasInjectionContext() ? inject(machinePreviewKey, undefined) : undefined

// Never spread a Session object into persistent storage. It can include
// capabilities, permission state, viewers, errors and other non-sidebar data.
function project(row: RecordSource): SidebarSession | undefined {
  const { id, workspaceId, context, provider, archiveState, createdAt, lastEventSeq, lastMessageAt,
    lastCompletedSeq, lastReadSeq, markedUnreadSeq, working } = row
  const value: SidebarSession = { id, workspaceId, context, provider, title: row.title.slice(0, 256), archiveState, createdAt,
    lastEventSeq, lastMessageAt, lastCompletedSeq, lastReadSeq, markedUnreadSeq, working: working === true ? "working" : working }
  if (JSON.stringify(value).length * 2 <= maxSessionBytes) return value
}

function current(row: Row | undefined, key: string): row is Row {
  return !!row && row.key === key && row.touched > Date.now() - maxAge
    && (row.inventoryRevision === undefined || /^\d+$/u.test(row.inventoryRevision))
    && (!row.sessions || (Array.isArray(row.sessions) && row.sessions.length <= previewSessionLimit
      && row.sessions.every(item => item && typeof item.id === "string" && /^\d+$/u.test(item.lastEventSeq))))
    && (!row.workspaces || (Array.isArray(row.workspaces) && row.workspaces.length <= maxWorkspaces
      && row.workspaces.every(item => item && typeof item.id === "string" && Array.isArray(item.worktrees))))
}

export function createMachinePreview(owner: string, teamId: string, machineId: string): MachinePreview {
  const key = JSON.stringify([owner, teamId, machineId])
  let epoch: string | undefined
  let reading: Promise<Preview | undefined> | undefined
  async function write(change: (row: Row) => boolean, baseline = false) {
    const expected = epoch
    await cacheTransaction("sidebar", store => {
      const read = store.get(key)
      read.onsuccess = () => {
        const row: Row = current(read.result, key) ? read.result : { key, touched: 0 }
        if (expected !== epoch || (!baseline && row.epoch && row.epoch !== expected)) return
        if (!change(row)) return
        row.epoch = expected
        row.touched = Date.now()
        store.put(row)
        if (read.result) return
        // The new row itself counts even if timestamps tie across machines.
        let slots = maxRegistrations - 1
        const keys = store.index("touched").openKeyCursor(null, "prev")
        keys.onsuccess = () => {
          const cursor = keys.result
          if (!cursor) return
          if (cursor.primaryKey !== key && slots-- <= 0) store.delete(cursor.primaryKey)
          cursor.continue()
        }
      }
    })
  }
  return {
    async begin(next) {
      if (epoch === next) return
      epoch = next
      // A newly mounted reader has no in-memory position. Compare with the
      // epoch on disk before applying any per-Session or catalog high water.
      await write(row => {
        if (row.epoch === next) return false
        delete row.workspaces
        delete row.inventoryRevision
        delete row.sessions
        return true
      }, true)
    },
    read() {
      return reading ??= cacheTransaction<Preview>("sidebar", (store, finish) => {
        const request = store.get(key)
        request.onsuccess = () => { if (current(request.result, key) && (!epoch || request.result.epoch === epoch)) finish(request.result) }
      }, "readonly").finally(() => { reading = undefined })
    },
    async catalog(snapshot) {
      // Snapshot IDs belong to the daemon. Ownership uses the registration
      // pinned by the adapter, not those machine-local database IDs.
      const revision = snapshot.inventoryRevision
      // A preview cannot attest trust, expose paths or grant a worktree.
      const workspaces = snapshot.workspaces.slice(0, maxWorkspaces).filter(value => {
        const main = value.worktrees.find(tree => !tree.sessionId)
        return main && !isPrivateAgentWorkspace(main)
      }).map(({ id, name }) => ({ id, name: name.slice(0, 256), worktrees: [] }))
      await write(row => {
        if (row.inventoryRevision && BigInt(row.inventoryRevision) > BigInt(revision ?? "0")) return false
        row.inventoryRevision = revision
        row.workspaces = workspaces
        return true
      })
    },
    async replace(records) {
      // Central pages are ordered by increasing numeric Session id.
      const sessions = records.slice(-previewSessionLimit).map(project).filter(value => value !== undefined)
      await write(row => {
        const previous = new Map(row.sessions?.map(item => [item.id, item]))
        row.sessions = sessions.map(item => {
          const prior = previous.get(item.id)
          return prior && BigInt(prior.lastEventSeq) > BigInt(item.lastEventSeq) ? prior : item
        })
        return true
      })
    },
    async update(record) {
      const value = project(record)
      if (!value) return
      await write(row => {
        const prior = row.sessions?.find(item => item.id === value.id)
        if (prior && BigInt(prior.lastEventSeq) > BigInt(value.lastEventSeq)) return false
        row.sessions = [value, ...(row.sessions ?? []).filter(item => item.id !== value.id).slice(0, previewSessionLimit - 1)]
        return true
      })
    },
    async remove(id) {
      await write(row => {
        if (!row.sessions) return false
        row.sessions = row.sessions.filter(item => item.id !== id)
        return true
      })
    },
    async clear() { await cacheTransaction("sidebar", store => { store.delete(key) }) },
  }
}

export async function clearMachinePreviews(owner: string) {
  await cacheTransaction("sidebar", store => {
    const request = store.openKeyCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      if (JSON.parse(cursor.primaryKey as string)[0] === owner) store.delete(cursor.primaryKey)
      cursor.continue()
    }
  })
}
