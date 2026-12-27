/** Only metadata crosses this boundary. Event bodies stay behind the history pager. */
export interface SyncPosition { epoch: string; after: string }
export interface SyncWatermark { epoch: string; cursor: string }
export interface MachineWatermark extends SyncWatermark { machineId: string; name: string; online: boolean; rosterSeq: string }
export interface ChangePage extends SyncWatermark {
  through: string
  changes: { seq: string; sessionId?: string; ageMs?: number }[]
  reset?: boolean
}
export interface SyncBatch {
  epoch: string
  through: string
  sessionIds: string[]
  inventoryChanged: boolean
  baseline: boolean
  reset: boolean
  epochChanged: boolean
  /** Check again after each read, before touching a replica. */
  valid(): boolean
}
export interface SyncObservation {
  result: "baseline" | "delta" | "current" | "retry"
  changes: number
  readMs: number
  applyMs: number
  elapsedMs: number
  /** Database clock only. Never subtract a daemon clock from a client clock. */
  oldestChangeMs?: number
  /** Time from the first local signal to the next frame after applying. */
  frameMs?: number
}
type Apply = (batch: SyncBatch) => Promise<void>
type Invalidate = (teamId: string, machineId: string, sessionIds?: readonly string[]) => void
type Read = (team: string, machine: string, position?: SyncPosition) => Promise<ChangePage>
interface Registration {
  team: string
  machine: string
  owner: string
  listeners: Set<Apply>
  position?: SyncPosition
  observedEpoch?: string
  baseline: boolean
  generation: number
  running: boolean
  pending: boolean
  failures: number
  retry?: ReturnType<typeof setTimeout>
  started?: number
}
const decimal = /^(0|[1-9][0-9]{0,18})$/
const maxPage = 128
const maxConcurrent = 4

/** All readers finish before returning an error. An unreadable row cannot
 * keep other IDs in the same page from reaching their consumers. */
export async function applySessionChanges(ids: readonly string[], apply: (id: string) => Promise<void>): Promise<void> {
  let index = 0
  const errors: unknown[] = []
  async function worker() {
    while (index < ids.length) {
      const id = ids[index++]!
      try { await apply(id) } catch (error) { errors.push(error) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker))
  if (errors.length) throw errors[0]
}

function validate(page: ChangePage, position?: SyncPosition): void {
  if (!page.epoch || typeof page.epoch !== "string" || typeof page.cursor !== "string" || !decimal.test(page.cursor)
    || typeof page.through !== "string" || !decimal.test(page.through) || !Array.isArray(page.changes)
    || page.changes.length > maxPage) throw new Error("Invalid sync page")
  if (!position || page.reset || page.epoch !== position.epoch) {
    if (page.changes.length || page.cursor !== page.through) throw new Error("Invalid sync baseline")
    return
  }
  let through = BigInt(position.after)
  for (const change of page.changes) {
    if (change.seq !== String(++through) || (change.sessionId !== undefined
      && (typeof change.sessionId !== "string" || !change.sessionId))) throw new Error("Non-contiguous sync page")
  }
  if (String(through) !== page.through || through > BigInt(page.cursor)
    || (!page.changes.length && page.through !== page.cursor)) throw new Error("Invalid sync progress")
}

/**
 * Account-owned reader. A subscription owns the projection, so a new
 * subscriber always gets a fresh baseline. Cached previews are partial and
 * never justify restoring an applied cursor after a restart. Observe a cut
 * before reading the baseline and replay everything committed after the cut.
 */
export class RegistrationSync {
  readonly #read: Read
  readonly #owner: () => string
  readonly #observe?: (observation: SyncObservation) => void
  readonly #slots = new Map<string, Registration>()
  readonly #invalidations = new Set<Invalidate>()
  readonly #queue = new Set<Registration>()
  readonly #active = new Set<Registration>()
  #paused = false
  #disposed = false
  #timer?: ReturnType<typeof setTimeout>

  constructor(read: Read, owner: () => string, observe?: (observation: SyncObservation) => void) {
    this.#read = read
    this.#owner = owner
    this.#observe = observe
  }

  /** Secondary views already read on mount. Share the primary reader's
   * invalidations without allocating a new cursor or holding back its ACK. */
  onInvalidation(listener: Invalidate): () => void {
    this.#invalidations.add(listener)
    return () => { this.#invalidations.delete(listener) }
  }

  watch(team: string, machine: string, apply: Apply): () => void {
    if (this.#disposed) return () => {}
    const owner = this.#owner()
    const key = JSON.stringify([owner, team, machine])
    let slot = this.#slots.get(key)
    if (!slot) {
      slot = { team, machine, owner, listeners: new Set(), generation: 0, baseline: true, pending: false, running: false, failures: 0 }
      this.#slots.set(key, slot)
    }
    const listener: Apply = batch => apply(batch)
    slot.listeners.add(listener)
    slot.generation++
    slot.baseline = true
    this.#schedule(slot)
    return () => {
      if (!slot.listeners.delete(listener) || slot.listeners.size) return
      this.#retire(slot)
      this.#slots.delete(key)
    }
  }

  /** Hints only accelerate a durable read. A dropped final hint is repaired
   * by comparing all registration watermarks with one Team query. */
  hint(team: string, machine: string): void {
    const slot = this.#slots.get(JSON.stringify([this.#owner(), team, machine]))
    if (slot) this.#schedule(slot)
  }

  reconcile(team: string, rows: readonly MachineWatermark[]): void {
    for (const row of rows) {
      const slot = this.#slots.get(JSON.stringify([this.#owner(), team, row.machineId]))
      if (!slot) continue
      if (slot.observedEpoch && slot.observedEpoch !== row.epoch) {
        slot.generation++
        slot.baseline = true
      }
      slot.observedEpoch = row.epoch
      if (slot.baseline || slot.position?.epoch !== row.epoch || slot.position.after !== row.cursor) this.#schedule(slot)
    }
  }

  pause(paused: boolean): void {
    this.#paused = paused
    if (!paused) this.#pump()
  }

  #retire(slot: Registration): void {
    clearTimeout(slot.retry)
    slot.listeners.clear()
    slot.generation++
    this.#queue.delete(slot)
    // An abandoned read from another account must not occupy a lane.
    if (this.#active.delete(slot)) this.#pump()
  }
  clear(): void {
    this.#queue.clear()
    clearTimeout(this.#timer)
    this.#timer = undefined
    for (const slot of this.#slots.values()) this.#retire(slot)
    this.#slots.clear()
  }
  dispose(): void { this.#disposed = true; this.clear(); this.#invalidations.clear() }

  #schedule(slot: Registration): void {
    if (!slot.listeners.size || this.#disposed || slot.owner !== this.#owner()) return
    slot.started ??= performance.now()
    slot.pending = true
    if (slot.running || slot.retry !== undefined) return
    this.#queue.add(slot)
    this.#pump()
  }

  #pump(): void {
    if (this.#paused || this.#timer !== undefined || this.#active.size >= maxConcurrent || !this.#queue.size) return
    // Yield between pages. The next turn starts with the oldest waiting
    // registration, even under a continuous stream of writes to one machine.
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (this.#paused) return
      for (const slot of this.#queue) {
        if (this.#active.size >= maxConcurrent) break
        this.#queue.delete(slot)
        if (slot.owner !== this.#owner()) continue
        slot.running = true
        slot.pending = false
        this.#active.add(slot)
        void this.#run(slot).finally(() => {
          slot.running = false
          this.#active.delete(slot)
          if (slot.pending) this.#schedule(slot)
          this.#pump()
        })
      }
    }, 0)
  }

  async #run(slot: Registration): Promise<void> {
    const generation = slot.generation
    const valid = () => generation === slot.generation && slot.owner === this.#owner() && !this.#disposed
    const started = slot.started ?? performance.now()
    slot.started = undefined
    const readAt = performance.now()
    let appliedAt: number | undefined
    let oldestChangeMs: number | undefined
    let result: SyncObservation["result"] = "retry", changes = 0
    try {
      const position = slot.baseline ? undefined : slot.position
      const page = await this.#read(slot.team, slot.machine, position)
      if (!valid()) return
      try { validate(page, position) }
      catch (error) {
        // Never advance across a hole. Retry from a new cut even if the
        // server omitted the explicit reset marker.
        slot.baseline = true
        throw error
      }
      const epochChanged = !!slot.position && page.epoch !== slot.position.epoch
      slot.observedEpoch = page.epoch
      const baseline = !position || !!page.reset || epochChanged
      changes = page.changes.length
      appliedAt = performance.now()
      if (baseline || changes) {
        const ids = new Set<string>()
        let inventoryChanged = baseline
        for (const change of page.changes) {
          if (change.ageMs !== undefined && Number.isFinite(change.ageMs))
            oldestChangeMs = Math.max(oldestChangeMs ?? 0, change.ageMs)
          if (change.sessionId) ids.add(change.sessionId)
          else inventoryChanged = true
        }
        const batch = {
          baseline, reset: !!page.reset || epochChanged, epochChanged, inventoryChanged,
          sessionIds: [...ids], epoch: page.epoch, through: page.through,
        }
        for (const listener of this.#invalidations) {
          if (!valid()) return
          try { listener(slot.team, slot.machine, inventoryChanged ? undefined : batch.sessionIds) }
          catch { /* A detached secondary view cannot block the primary replica. */ }
        }
        const applied = await Promise.allSettled([...slot.listeners].map(async listener => {
          const owned = () => valid() && slot.listeners.has(listener)
          if (owned()) await listener({ ...batch, valid: owned })
        }))
        if (!valid()) return
        for (const ack of applied) if (ack.status === "rejected") throw ack.reason
      }
      slot.position = { epoch: page.epoch, after: page.through }
      slot.baseline = false
      slot.failures = 0
      result = baseline ? "baseline" : changes ? "delta" : "current"
      // A write during baseline capture may have no surviving socket hint.
      if (baseline || page.cursor !== page.through) slot.pending = true
    } catch {
      if (!valid()) return
      // Keep the last completely applied cursor. Additional hints cannot
      // defeat backoff on a failing machine.
      const delay = Math.min(10_000, 250 * 2 ** Math.min(slot.failures++, 6))
      // A permanently unreadable scoped projection must not strand all
      // later pages. Only a successful full replacement can skip that page.
      if (appliedAt !== undefined && slot.failures >= 3) slot.baseline = true
      slot.retry = setTimeout(() => {
        slot.retry = undefined
        this.#schedule(slot)
      }, delay)
    } finally {
      if (valid() && this.#observe) {
        const now = performance.now()
        try {
          this.#observe({ result, changes, oldestChangeMs, readMs: (appliedAt ?? now) - readAt, applyMs: now - (appliedAt ?? now), elapsedMs: now - started })
        } catch { /* Diagnostics cannot stop delivery. */ }
      }
    }
  }
}
