import type { AgentPersistence } from "../agent/store.ts"

export interface DirtySession {
  version: string
  sessionId: string
  eventSeq: string | null
  headSeq: string | null
  receiptRevision: string | null
}

const PAGE = 128
const INTERVAL = 1_000

/** Repair missed notifications from SQLite. Each page has a stable Session
 * key, independent of the token that changes on every committed write. */
export class SyncOutbox {
  readonly #store: Pick<AgentPersistence, "agentSyncOutbox" | "agentSyncAck">
  readonly #inventory: () => void
  readonly #session: (row: DirtySession) => boolean
  #acknowledged?: string
  #observed = -1n
  #timer?: ReturnType<typeof setTimeout>
  #epoch = 0

  constructor(store: AgentPersistence, inventory: () => void, session: (row: DirtySession) => boolean) {
    this.#store = store
    this.#inventory = inventory
    this.#session = session
  }

  async #read(after: string, limit: number): Promise<DirtySession[]> {
    return JSON.parse(await this.#store.agentSyncOutbox(after, limit))
  }

  // Always sample before taking the snapshot. A write during capture or
  // transport gets a different token even if it overwrites the same row.
  async catalogVersion(): Promise<string | undefined> {
    const epoch = this.#epoch
    const [row] = await this.#read("-1", 1)
    if (epoch !== this.#epoch || row?.sessionId !== "0") return
    if (BigInt(row.version) > this.#observed) this.#observed = BigInt(row.version)
    return row.version
  }

  published(version?: string): void { this.#acknowledged = version }

  start(): void {
    this.stop()
    this.#schedule(this.#epoch, "-1")
  }

  stop(): void {
    clearTimeout(this.#timer)
    this.#epoch++
    this.#acknowledged = undefined
    this.#observed = -1n
  }

  #schedule(epoch: number, after: string): void {
    if (epoch !== this.#epoch) return
    this.#timer = setTimeout(() => {
      void this.#page(epoch, after).then(
        next => this.#schedule(epoch, next),
        () => this.#schedule(epoch, "-1"),
      )
    }, after === "-1" ? INTERVAL : 10)
    this.#timer.unref()
  }

  async #page(epoch: number, after: string): Promise<string> {
    const rows = await this.#read(after, PAGE)
    if (epoch !== this.#epoch) return "-1"
    const covered: string[] = []
    for (const row of rows) {
      if (row.sessionId === "0") {
        if (this.#acknowledged === row.version) covered.push(row.version)
        else if (BigInt(row.version) > this.#observed) {
          // Only a newer inventory may interrupt a blocked send. The lane
          // retains this revision across retries without another wakeup.
          this.#observed = BigInt(row.version)
          this.#inventory()
        }
      } else if (this.#session(row)) covered.push(row.version)
    }
    if (covered.length) await this.#store.agentSyncAck(covered)
    return rows.length < PAGE ? "-1" : rows.at(-1)!.sessionId
  }

  /** Explicit drains include commits for which no notification arrived. */
  async drain(): Promise<void> {
    const epoch = this.#epoch
    let after = "-1"
    do { after = await this.#page(epoch, after) } while (after !== "-1" && epoch === this.#epoch)
  }
}
