import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { MUX_PROFILE } from "@deskfleet/protocol/mux"
import type { AgentSessions } from "../agent/sessions.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { ProviderUpdates } from "../providers/updates.ts"
import type { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import { supportsDesktop } from "../desktop/capabilities.ts"
import { HistorySync, type HistoryProgress } from "./history-sync.ts"
import { SyncLane } from "./sync-lane.ts"

type Post = (path: string, value: unknown) => Promise<unknown>
type ScheduleSource = Pick<ScheduledTasks, "snapshot" | "onChanged"> & Partial<Pick<ScheduledTasks, "flushHostedReports">>
interface SyncEntry {
  session: AgentSessionRecord
  commandRevision: string
  turns: unknown[]
  permissions: unknown[]
  elicitations: unknown[]
}
type Index = (ids: string[]) => Promise<SyncEntry[]>

/** Each registration publishes inventory, live heads, schedules and durable history independently. */
export class CentralSync {
  readonly #agents: AgentSessions
  readonly #catalog: DaemonCatalog
  readonly #post: Post
  readonly #providers: AgentProviders
  readonly #providerUpdates: Pick<ProviderUpdates, "snapshot" | "onChanged"> | undefined
  readonly #schedules: ScheduleSource | undefined
  readonly #desktopSupported: () => Promise<boolean>
  readonly #superAgent: boolean
  #history: HistorySync
  #historyRetry?: ReturnType<typeof setTimeout>
  readonly #index: Index | undefined
  readonly #unsubscribe: (() => void)[]
  readonly #heads = new Set<string>()
  readonly #directory = new SyncLane(() => this.#publishInventory())
  readonly #live = new SyncLane(() => this.#publishHeads())
  readonly #tasks = new SyncLane(async () => {
    if (this.#schedules) await this.#post("/api/daemon/schedules", { tasks: this.#schedules.snapshot() })
  }, 250)
  readonly #replay = new SyncLane(manual => this.#uploadHistory(manual), 250)
  readonly #reports = new SyncLane(async () => {
    const epoch = this.#epoch
    await this.#schedules?.flushHostedReports?.((path, body) => {
      if (!this.#enabled || this.#epoch !== epoch) throw new Error("Schedule report interrupted")
      return this.#post(path, body)
    })
  }, 250)
  readonly #lanes = [this.#directory, this.#live, this.#tasks, this.#reports, this.#replay]
  #members?: Set<string>
  #archives: Record<string, { archiveState: string }> = {}
  #enabled = false
  #closed = false
  #epoch = 0
  #ready = false
  #inventoryOrder: Promise<void> = Promise.resolve()

  constructor(agents: AgentSessions, catalog: DaemonCatalog, providers: AgentProviders, post: Post, desktopSupported: () => Promise<boolean> = supportsDesktop, schedules?: ScheduleSource, providerUpdates?: Pick<ProviderUpdates, "snapshot" | "onChanged">, superAgent = false, index?: Index) {
    this.#agents = agents; this.#catalog = catalog; this.#post = post
    this.#providers = providers
    this.#providerUpdates = providerUpdates
    this.#schedules = schedules
    this.#desktopSupported = desktopSupported
    this.#index = index
    this.#history = this.#newHistory()
    this.#superAgent = superAgent
    this.#unsubscribe = [agents.onEvent(event => {
      const id = event.sessionId
      if (event.kind === "session") {
        const record = event.payload as AgentSessionRecord
        if (!this.#index || !this.#members?.has(id) || record.lifecycle === "deleting"
          || record.archiveState !== this.#archives[id]?.archiveState) this.#directory.changed()
      }
      if (["session", "turn", "permission", "elicitation", "input"].includes(event.kind)) {
        this.#heads.add(id)
        this.#live.changed()
      }
      this.changed(id)
    }), catalog.onChange(() => this.changed()), providers.onChanged(() => this.changed())]
    if (providerUpdates) this.#unsubscribe.push(providerUpdates.onChanged(() => this.changed()))
    if (schedules) this.#unsubscribe.push(schedules.onChanged(() => {
      this.#tasks.changed()
      this.#reports.changed()
    }))
  }

  #newHistory(): HistorySync {
    const epoch = this.#epoch
    return new HistorySync(this.#agents.journal, this.#post, () => this.#enabled && !this.#closed && (!this.#index || this.#epoch === epoch))
  }

  enable(): void {
    if (this.#closed) return
    this.#enabled = true
    this.#directory.request()
    this.#tasks.request()
    this.#reports.request()
    for (const lane of this.#lanes) lane.enable()
  }

  disable(): void {
    this.#enabled = false
    this.#epoch++
    clearTimeout(this.#historyRetry)
    // Retire in-flight acknowledgements. The next authenticated handshake
    // supplies fresh cursors even when a previous POST is still waiting.
    if (this.#index) this.#history = this.#newHistory()
    this.#ready = false
    for (const lane of this.#lanes) lane.disable()
  }

  changed(sessionId?: string): void {
    if (!sessionId) this.#directory.changed()
    else {
      this.#history.changed(sessionId)
      this.#replay.request()
    }
  }

  // Serialize only revision allocation and the mutations it orders. A capture
  // reserved before a write may return late, but can never confirm that write.
  // No snapshot, HTTP upload or history task holds this queue.
  #orderInventory<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#inventoryOrder.then(operation)
    this.#inventoryOrder = result.then(() => {}, () => {})
    return result
  }

  writeWorkspace(commit: () => Promise<unknown>): Promise<unknown> {
    return this.#orderInventory(async () => {
      const inventoryRevision = await this.#agents.journal.id()
      const workspace = await commit()
      return Object.assign({}, workspace, { inventoryRevision })
    })
  }

  async #publishInventory(): Promise<void> {
    const epoch = this.#epoch
    const bootstrap = !this.#ready && this.#index
    // Order inventory by allocation before capture, even across lost responses.
    const revision = await this.#orderInventory(() => this.#agents.journal.id())
    const snapshot = await this.#catalog.snapshot()
    const result = await this.#post("/api/daemon/catalog", {
      revision, snapshot,
      ...(bootstrap ? { progressOrigin: this.#agents.journal.identity.originId } : {}),
      providers: { ...this.#providers.metadata(), ...(this.#providerUpdates ? { updates: this.#providerUpdates.snapshot() } : {}) },
      capabilities: { platform: process.platform, desktop: await this.#desktopSupported(), superAgent: this.#superAgent, agent: true, terminal: true, git: true, mux: MUX_PROFILE },
    }) as { progress?: HistoryProgress[]; superseded?: boolean } | undefined
    if (epoch !== this.#epoch) return
    if (result?.superseded) throw new Error("Inventory revision superseded")
    if (bootstrap) {
      const rows = await bootstrap([])
      if (epoch !== this.#epoch) return
      for (const id of this.#history.resume(rows, result?.progress ?? [])) this.#heads.add(id)
    }
    this.#members = snapshot.sessionIds && new Set(snapshot.sessionIds)
    this.#archives = snapshot.sessionArchiveStates ?? {}
    this.#ready = true
    if (this.#heads.size) this.#live.request()
    this.#replay.request()
  }

  async #publishHeads(): Promise<void> {
    if (!this.#ready || !this.#index || !this.#heads.size) return
    const epoch = this.#epoch
    const ids = [...this.#heads]
    this.#heads.clear()
    for (let i = 0; i < ids.length && epoch === this.#epoch; i += 100) {
      try {
        const batch = ids.slice(i, i + 100)
        const entries = await this.#index(batch)
        if (epoch !== this.#epoch) return
        const updates = []
        for (const { session, turns, permissions, elicitations } of entries) {
          if (!batch.includes(session.id)) continue
          if (!this.#members?.has(session.id)) {
            this.#heads.add(session.id)
            this.#directory.request()
            continue
          }
          updates.push({ session, turns, permissions, elicitations })
        }
        if (updates.length) await this.#post("/api/daemon/session-heads", updates)
      } catch (error) {
        for (const id of ids.slice(i)) this.#heads.add(id)
        throw error
      }
    }
  }

  async #uploadHistory(manual: boolean): Promise<void> {
    if (!this.#ready) return
    const history = this.#history
    const sessions = await this.#agents.journal.list()
    if (history !== this.#history) return
    // The journal can already see a provisioned Session absent from the
    // acknowledged inventory. Never turn that race into a history rejection.
    const eligible = this.#members ? sessions.filter(s => this.#members!.has(s.id)) : sessions
    if (eligible.length < sessions.length) this.#directory.request()
    try {
      await history.flush(eligible, manual)
    } catch (error) {
      if (manual || history.retryDelay === undefined) throw error
    } finally {
      if (history === this.#history) {
        clearTimeout(this.#historyRetry)
        if (history.hasMore) this.#replay.continueSoon()
        const delay = history.retryDelay
        if (delay !== undefined && !manual) {
          this.#historyRetry = setTimeout(() => this.#replay.request(), delay)
          this.#historyRetry.unref()
        }
      }
    }
  }

  /** Explicit drain for orderly shutdown and synchronous callers. */
  async flush(): Promise<void> {
    if (!this.#enabled || this.#closed) return
    const tasks = this.#tasks.flush()
    const data = (async () => {
      await this.#directory.flush()
      const lanes = await Promise.allSettled([this.#live.flush(), this.#replay.flush()])
      for (const lane of lanes) if (lane.status === "rejected") throw lane.reason
    })()
    const results = await Promise.allSettled([tasks, data, this.#reports.flush()])
    for (const result of results) if (result.status === "rejected") throw result.reason
  }

  async close(flush = false): Promise<void> {
    this.disable()
    for (const unsubscribe of this.#unsubscribe) unsubscribe()
    await Promise.all(this.#lanes.map(lane => lane.idle()))
    if (flush) {
      this.#enabled = true
      this.#directory.request()
      this.#tasks.request()
      await this.flush().catch(() => {})
    }
    this.#closed = true; this.disable()
  }
}
