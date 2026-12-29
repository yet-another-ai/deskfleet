import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import { desktopPreviewSupported } from "@deskfleet/native"
import { MUX_PROFILE } from "@deskfleet/protocol/mux"
import type { AgentSessions } from "../agent/sessions.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { ProviderUpdates } from "../providers/updates.ts"
import type { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import { supportsDesktop } from "../desktop/capabilities.ts"
import { HistorySync, type HistoryProgress } from "./history-sync.ts"
import { SyncLane } from "./sync-lane.ts"
import { SyncOutbox, type DirtySession } from "./sync-outbox.ts"

type Post = (path: string, value: unknown, signal?: AbortSignal) => Promise<unknown>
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
  readonly #desktopSupported: typeof supportsDesktop
  readonly #superAgent: boolean
  #history: HistorySync
  #historyRetry?: ReturnType<typeof setTimeout>
  readonly #index: Index | undefined
  readonly #unsubscribe: (() => void)[]
  readonly #heads = new Map<string, symbol>()
  readonly #publishedHeads = new Map<string, string>()
  readonly #outbox?: SyncOutbox
  readonly #directory = new SyncLane((_, signal) => this.#publishInventory(signal), 40, "latest")
  // A PTY can change several times during one attach or hangup. The list
  // lives on this daemon, so peers only need a coalesced invalidation.
  readonly #terminals = new SyncLane(async () => {
    await this.#post("/api/daemon/terminals-changed", {})
  }, 100)
  readonly #live = new SyncLane((_, signal) => this.#publishHeads(signal), 40, "latest")
  readonly #tasks = new SyncLane(async () => {
    if (this.#schedules) await this.#post("/api/daemon/schedules", { tasks: this.#schedules.snapshot() })
  }, 250)
  readonly #replay: SyncLane
  readonly #reports = new SyncLane(async () => {
    const epoch = this.#epoch
    await this.#schedules?.flushHostedReports?.((path, body) => {
      if (!this.#enabled || this.#epoch !== epoch) throw new Error("Schedule report interrupted")
      return this.#post(path, body)
    })
  }, 250)
  readonly #lanes: SyncLane[]
  #members?: Set<string>
  #archives: Record<string, { archiveState: string }> = {}
  #enabled = false
  #closed = false
  #epoch = 0
  #ready = false
  #inventoryOrder: Promise<void> = Promise.resolve()

  constructor(agents: AgentSessions, catalog: DaemonCatalog, providers: AgentProviders, post: Post, desktopSupported = supportsDesktop, schedules?: ScheduleSource, providerUpdates?: Pick<ProviderUpdates, "snapshot" | "onChanged">, superAgent = false, index?: Index) {
    this.#agents = agents; this.#catalog = catalog; this.#post = post
    this.#providers = providers
    this.#providerUpdates = providerUpdates
    this.#schedules = schedules
    this.#desktopSupported = desktopSupported
    this.#index = index
    this.#replay = new SyncLane(manual => this.#uploadHistory(manual), 250, index ? "resumable" : "ordered")
    this.#lanes = [this.#directory, this.#terminals, this.#live, this.#tasks, this.#reports, this.#replay]
    this.#history = this.#newHistory()
    if (index && agents.journal.native) {
      this.#outbox = new SyncOutbox(agents.journal.native, () => this.#directory.changed(), row => this.#repair(row))
    }
    this.#superAgent = superAgent
    this.#unsubscribe = [agents.onEvent(event => {
      const id = event.sessionId
      if (event.kind === "session") {
        const record = event.payload as AgentSessionRecord
        if (!this.#index || !this.#members?.has(id) || record.lifecycle === "deleting"
          || record.archiveState !== this.#archives[id]?.archiveState) this.#directory.changed()
      }
      if (this.#index && ["session", "turn", "permission", "elicitation", "input"].includes(event.kind)) {
        this.#heads.set(id, Symbol())
        this.#live.changed()
      }
      this.changed(id)
    }), catalog.onChange(() => this.changed()), providers.onChanged(() => this.changed())]
    // Allocation and idempotent commands can commit without a journal
    // event, including between the inventory and bootstrap index reads.
    const stopReceipts = agents.journal.onReceipt?.(id => {
      if (this.#index && !this.#members?.has(id)) {
        this.#heads.set(id, Symbol())
        this.#directory.changed()
      }
      this.changed(id)
    })
    if (stopReceipts) this.#unsubscribe.push(stopReceipts)
    if (providerUpdates) this.#unsubscribe.push(providerUpdates.onChanged(() => this.changed()))
    if (schedules) this.#unsubscribe.push(schedules.onChanged(() => {
      this.#tasks.changed()
      this.#reports.changed()
    }))
  }

  #newHistory(): HistorySync {
    const signal = this.#replay.signal
    return new HistorySync(this.#agents.journal, (path, body) => this.#post(path, body, signal),
      () => this.#enabled && !this.#closed && !signal.aborted)
  }

  #repair(row: DirtySession): boolean {
    const id = row.sessionId
    const head = row.headSeq === null || BigInt(this.#publishedHeads.get(id) ?? "-1") >= BigInt(row.headSeq)
    if (!head && !this.#heads.has(id)) {
      this.#heads.set(id, Symbol())
      this.#live.request()
    }
    if (!this.#ready || !this.#members?.has(id)) {
      this.#directory.ensureRunning()
      return false
    }
    if (!this.#history.covers(row)) {
      this.#history.repair(id)
      this.#replay.request()
      return false
    }
    return head
  }

  enable(): void {
    if (this.#closed) return
    this.#enabled = true
    this.#outbox?.start()
    this.#directory.request()
    this.#tasks.request()
    this.#reports.request()
    for (const lane of this.#lanes) lane.enable()
  }

  disable(): void {
    this.#enabled = false
    this.#epoch++
    this.#outbox?.stop()
    this.#publishedHeads.clear()
    clearTimeout(this.#historyRetry)
    for (const lane of this.#lanes) lane.disable()
    // Retire in-flight acknowledgements. The next authenticated handshake
    // supplies fresh cursors even when a previous POST is still waiting.
    if (this.#index) this.#history = this.#newHistory()
    this.#ready = false
  }

  terminalsChanged(): void {
    this.#terminals.changed()
  }

  changed(sessionId?: string): void {
    if (!sessionId) this.#directory.changed()
    else {
      this.#history.changed(sessionId)
      if (this.#ready && this.#members && !this.#members.has(sessionId)) this.#directory.request()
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

  async #publishInventory(signal: AbortSignal): Promise<void> {
    const bootstrap = !this.#ready && this.#index
    // Order inventory by allocation before capture, even across lost responses.
    const revision = await this.#orderInventory(() => this.#agents.journal.id())
    if (signal.aborted) return
    const version = await this.#outbox?.catalogVersion()
    if (signal.aborted) return
    const snapshot = await this.#catalog.snapshot()
    if (signal.aborted) return
    const desktop = await this.#desktopSupported()
    if (signal.aborted) return
    const preview = desktop && await this.#desktopSupported(desktopPreviewSupported)
    if (signal.aborted) return
    const result = await this.#post("/api/daemon/catalog", {
      revision, snapshot,
      ...(bootstrap ? { progressOrigin: this.#agents.journal.identity.originId } : {}),
      providers: { ...this.#providers.metadata(), ...(this.#providerUpdates ? { updates: this.#providerUpdates.snapshot() } : {}) },
      capabilities: {
        platform: process.platform, desktop, ...(preview ? { desktopPreview: "jpeg-v1" } : {}),
        superAgent: this.#superAgent, agent: true, terminal: true, git: true, mux: MUX_PROFILE,
      },
    }, signal) as { progress?: HistoryProgress[]; superseded?: boolean } | undefined
    if (signal.aborted) return
    if (result?.superseded) throw new Error("Inventory revision superseded")
    this.#outbox?.published(version)
    const members = snapshot.sessionIds && new Set(snapshot.sessionIds)
    if (bootstrap) {
      const rows = await bootstrap([])
      if (signal.aborted) return
      for (const id of this.#history.resume(rows, result?.progress ?? [])) this.#heads.set(id, Symbol())
      if (members && rows.some(row => !members.has(row.session.id))) this.#directory.request()
    } else if (members && this.#members && this.#index) {
      this.#history.reconcile(this.#members, members)
      for (const id of this.#publishedHeads.keys()) if (!members.has(id)) this.#publishedHeads.delete(id)
    }
    this.#members = members
    this.#archives = snapshot.sessionArchiveStates ?? {}
    this.#ready = true
    if (this.#heads.size) this.#live.request()
    this.#replay.request()
  }

  async #publishHeads(signal: AbortSignal): Promise<void> {
    if (!this.#ready || !this.#index || !this.#heads.size) return
    // Retain each dirty ID until this exact change has been acknowledged.
    // A cancelled upload can still be on the wire when its replacement starts.
    const pending = [...this.#heads]
    let failure: unknown
    for (let i = 0; i < pending.length; i += 100) {
      const batch = new Map(pending.slice(i, i + 100))
      try {
        await this.#publishHeadBatch(this.#index, batch, signal)
      } catch (error) {
        // Keep the unconfirmed IDs. One bad batch must not prevent every
        // later Session from being scheduled on each retry.
        failure ??= error
      }
      if (signal.aborted) return
    }
    if (failure) throw failure
  }

  async #publishHeadBatch(index: Index, batch: Map<string, symbol>, signal: AbortSignal): Promise<void> {
    const entries = await index([...batch.keys()])
    if (signal.aborted) return
    const updates = []
    for (const { session, turns, permissions, elicitations } of entries) {
      if (!batch.has(session.id)) continue
      if (!this.#members?.has(session.id)) {
        batch.delete(session.id)
        // The in-flight inventory may already include this ID. Its ACK
        // wakes the still-dirty head, which checks membership again.
        this.#directory.ensureRunning()
        continue
      }
      updates.push({ session, turns, permissions, elicitations })
    }
    let missing = false
    if (updates.length) {
      const result = await this.#post("/api/daemon/session-heads", updates, signal) as { accepted?: string[] }
      if (signal.aborted) return
      if (!Array.isArray(result?.accepted)) throw new Error("Invalid Session head acknowledgement")
      const accepted = new Set(result.accepted)
      for (const { session } of updates) {
        if (!accepted.has(session.id)) {
          batch.delete(session.id)
          missing = true
        } else if (this.#outbox) this.#publishedHeads.set(session.id, session.lastEventSeq)
      }
    }
    for (const [id, change] of batch) if (this.#heads.get(id) === change) this.#heads.delete(id)
    if (missing) {
      this.#directory.ensureRunning()
      throw new Error("Session absent from Central inventory")
    }
  }

  async #uploadHistory(manual: boolean): Promise<void> {
    if (!this.#ready) return
    const history = this.#history
    try {
      if (!manual && this.#index && this.#members) {
        await history.flush(this.#members, false)
      } else {
        const sessions = await this.#agents.journal.list()
        if (history !== this.#history) return
        const eligible = this.#members ? sessions.filter(s => this.#members!.has(s.id)) : sessions
        if (eligible.length < sessions.length) this.#directory.request()
        await history.flush(eligible, manual)
      }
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
    const epoch = this.#epoch
    const tasks = this.#tasks.flush()
    const data = (async () => {
      await this.#outbox?.drain()
      if (epoch !== this.#epoch) return
      await this.#directory.flush()
      if (epoch !== this.#epoch) return
      const lanes = await Promise.allSettled([this.#live.flush(), this.#replay.flush()])
      for (const lane of lanes) if (lane.status === "rejected") throw lane.reason
      if (epoch === this.#epoch) await this.#outbox?.drain()
    })()
    const results = await Promise.allSettled([tasks, data, this.#terminals.flush(), this.#reports.flush()])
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
