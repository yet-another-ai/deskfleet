import { randomUUID } from "node:crypto"
import type { NativeCatalog } from "@deskfleet/native"
import type {
  FollowUpActionRecord, FollowUpAuthState, FollowUpRunRecord, FollowUpRunsPage,
  FollowUpSourceKind, FollowUpSourceRecord, FollowUpSourceState,
} from "@deskfleet/protocol/super-agent-follow-up"

function defaultAuthState(now = new Date().toISOString()): FollowUpAuthState {
  return {
    authVersion: 0,
    globalDisabled: false,
    autoEnrollOrdinarySessions: true,
    ordinarySessionRuleMode: "active",
    grants: {},
    revokedAllAtVersion: 0,
    updatedAt: now,
  }
}

export const RUN_STATE_RANK: Record<FollowUpRunRecord["status"], number> = {
  claimed: 0,
  running: 1,
  attention: 1,
  completed: 2,
  failed: 2,
  interrupted: 2,
  skipped: 2,
  restricted: 2,
}

export function isTerminalRunStatus(status: FollowUpRunRecord["status"]): boolean {
  return RUN_STATE_RANK[status] >= 2
}

type NativeFollowUpCatalog = Pick<
  NativeCatalog,
  | "superAgentFollowUpAuths"
  | "saveSuperAgentFollowUpAuth"
  | "superAgentFollowUpSources"
  | "saveSuperAgentFollowUpSource"
  | "superAgentFollowUpRun"
  | "superAgentFollowUpRuns"
  | "upsertSuperAgentFollowUpRun"
  | "setSuperAgentFollowUpRunArchive"
  | "superAgentFollowUpActions"
  | "upsertSuperAgentFollowUpAction"
>

const sourceKey = (userId: string, workspaceId: string, sourceKind: FollowUpSourceKind, sourceId: string) =>
  JSON.stringify([userId, workspaceId, sourceKind, sourceId])

/** Registration-scoped SQLite store using incremental tables and CAS revisions. */
export class LocalFollowUpStore {
  readonly #catalog: NativeFollowUpCatalog
  readonly #auth = new Map<string, { revision: number; value: FollowUpAuthState }>()
  readonly #sources = new Map<string, FollowUpSourceRecord>()
  #pending: Promise<void> = Promise.resolve()

  constructor(catalog: NativeFollowUpCatalog) { this.#catalog = catalog }

  async init(): Promise<void> {
    const [authRows, sourceRows] = await Promise.all([
      this.#catalog.superAgentFollowUpAuths(),
      this.#catalog.superAgentFollowUpSources(undefined, undefined),
    ])
    for (const row of authRows) {
      this.#auth.set(row.userId, { revision: row.revision, value: JSON.parse(row.stateJson) as FollowUpAuthState })
    }
    for (const row of sourceRows) {
      const record: FollowUpSourceRecord = {
        id: row.id,
        userId: row.userId,
        workspaceId: row.workspaceId,
        sourceKind: row.sourceKind as FollowUpSourceKind,
        sourceId: row.sourceId,
        revision: row.revision,
        state: JSON.parse(row.stateJson) as FollowUpSourceState,
        updatedAt: row.updatedAt,
      }
      this.#sources.set(sourceKey(record.userId, record.workspaceId, record.sourceKind, record.sourceId), record)
    }
  }

  users(): string[] {
    const all = new Set<string>(this.#auth.keys())
    for (const src of this.#sources.values()) all.add(src.userId)
    return [...all]
  }

  getAuth(userId: string): FollowUpAuthState | undefined {
    const row = this.#auth.get(userId)
    return row ? structuredClone(row.value) : undefined
  }

  #serial<R>(work: () => Promise<R>): Promise<R> {
    const next = this.#pending.then(work)
    this.#pending = next.then(() => {}, () => {})
    return next
  }

  updateAuth<R>(userId: string, edit: (state: FollowUpAuthState) => R): Promise<R> {
    return this.#serial(async () => {
      const row = this.#auth.get(userId)
      const revision = row?.revision ?? 0
      const state = row ? structuredClone(row.value) : defaultAuthState()
      const result = edit(state)
      await this.#catalog.saveSuperAgentFollowUpAuth(userId, revision, state.authVersion, JSON.stringify(state))
      this.#auth.set(userId, { revision: revision + 1, value: state })
      return result
    })
  }

  listSources(userId?: string, workspaceId?: string): FollowUpSourceRecord[] {
    const out: FollowUpSourceRecord[] = []
    for (const record of this.#sources.values()) {
      if (userId !== undefined && record.userId !== userId) continue
      if (workspaceId !== undefined && record.workspaceId !== workspaceId) continue
      out.push(structuredClone(record))
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
  }

  getSource(userId: string, workspaceId: string, sourceKind: FollowUpSourceKind, sourceId: string): FollowUpSourceRecord | undefined {
    const record = this.#sources.get(sourceKey(userId, workspaceId, sourceKind, sourceId))
    return record ? structuredClone(record) : undefined
  }

  updateSource<R>(
    userId: string,
    workspaceId: string,
    sourceKind: FollowUpSourceKind,
    sourceId: string,
    initial: () => FollowUpSourceState,
    edit: (state: FollowUpSourceState) => R,
  ): Promise<{ record: FollowUpSourceRecord; result: R }> {
    return this.#serial(async () => {
      const key = sourceKey(userId, workspaceId, sourceKind, sourceId)
      const existing = this.#sources.get(key)
      const id = existing?.id ?? randomUUID()
      const revision = existing?.revision ?? 0
      const state = existing ? structuredClone(existing.state) : initial()
      const result = edit(state)
      const updatedAt = new Date().toISOString()
      const saved = await this.#catalog.saveSuperAgentFollowUpSource({
        id, userId, workspaceId, sourceKind, sourceId, revision,
        stateJson: JSON.stringify(state), updatedAt,
      })
      const record: FollowUpSourceRecord = {
        id: saved.id, userId: saved.userId, workspaceId: saved.workspaceId,
        sourceKind: saved.sourceKind as FollowUpSourceKind, sourceId: saved.sourceId,
        revision: saved.revision, state, updatedAt: saved.updatedAt,
      }
      this.#sources.set(key, record)
      return { record: structuredClone(record), result }
    })
  }

  async getRun(
    userId: string,
    workspaceId: string,
    sourceKind: FollowUpSourceKind,
    sourceId: string,
    runKey: string,
  ): Promise<FollowUpRunRecord | undefined> {
    const row = await this.#catalog.superAgentFollowUpRun(userId, workspaceId, sourceKind, sourceId, runKey)
    return row ? { ...(JSON.parse(row.recordJson) as FollowUpRunRecord), id: row.id } : undefined
  }

  async listRuns(query: {
    userId: string
    workspaceId?: string
    sourceKind?: FollowUpSourceKind
    sourceId?: string
    cursor?: { createdAt: string; id: string }
    limit?: number
  }): Promise<FollowUpRunsPage> {
    const limit = Math.max(1, Math.min(200, query.limit ?? 20))
    const rows = await this.#catalog.superAgentFollowUpRuns(
      query.userId,
      query.workspaceId,
      query.sourceKind,
      query.sourceId,
      query.cursor?.createdAt,
      query.cursor?.id,
      limit + 1,
    )
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const runs = pageRows.map(row => ({ ...(JSON.parse(row.recordJson) as FollowUpRunRecord), id: row.id }))
    const last = pageRows.at(-1)
    return {
      runs,
      ...(hasMore && last ? { nextCursor: { createdAt: last.createdAt, id: last.id } } : {}),
    }
  }

  upsertRun(input: Omit<FollowUpRunRecord, "id"> & { id?: string }): Promise<FollowUpRunRecord> {
    return this.#serial(async () => {
      const record: FollowUpRunRecord = { ...input, id: input.id ?? randomUUID() }
      const saved = await this.#catalog.upsertSuperAgentFollowUpRun({
        id: record.id,
        userId: record.userId,
        workspaceId: record.workspaceId,
        sourceKind: record.sourceKind,
        sourceId: record.sourceId,
        runKey: record.runKey,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        recordJson: JSON.stringify(record),
      })
      return { ...(JSON.parse(saved.recordJson) as FollowUpRunRecord), id: saved.id }
    })
  }

  setRunArchive(params: {
    userId: string
    workspaceId: string
    runRecordId: string
    archived: boolean
    archivedAt?: string
    updatedAt: string
  }): Promise<FollowUpRunRecord | undefined> {
    return this.#serial(async () => {
      const saved = await this.#catalog.setSuperAgentFollowUpRunArchive(
        params.userId,
        params.workspaceId,
        params.runRecordId,
        params.archived,
        params.archived ? (params.archivedAt ?? params.updatedAt) : null,
        params.updatedAt,
      )
      return saved ? { ...(JSON.parse(saved.recordJson) as FollowUpRunRecord), id: saved.id } : undefined
    })
  }

  async listActions(
    userId: string,
    status?: FollowUpActionRecord["status"],
    limit = 100,
    cursor?: { createdAt: string; id: string },
  ): Promise<FollowUpActionRecord[]> {
    const rows = await this.#catalog.superAgentFollowUpActions(
      userId,
      status,
      Math.max(1, Math.min(500, limit)),
      cursor?.createdAt,
      cursor?.id,
    )
    return rows.map(row => ({ ...(JSON.parse(row.recordJson) as FollowUpActionRecord), id: row.id }))
  }

  upsertAction(input: Omit<FollowUpActionRecord, "id"> & { id?: string }): Promise<FollowUpActionRecord> {
    return this.#serial(async () => {
      const id = input.id ?? randomUUID()
      const record: FollowUpActionRecord = { ...input, id }
      const saved = await this.#catalog.upsertSuperAgentFollowUpAction({
        id,
        userId: record.userId,
        workspaceId: record.workspaceId,
        sourceKind: record.sourceKind,
        sourceId: record.sourceId,
        actionKey: record.actionKey,
        status: record.status,
        authVersion: record.authVersion,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        recordJson: JSON.stringify(record),
      })
      return { ...record, id: saved.id }
    })
  }

  close(): Promise<void> { return this.#pending }
}
