import type { Machine } from "./central.ts"

type Status = Pick<Machine, "id" | "online">
type ReadRoster = (teamId: string, signal: AbortSignal) => Promise<Status[]>
const PROBE_WAIT_MS = 5_000

function recovering(): Error { return new Error("Connection is recovering. Try again once reconnected.") }

class Pending {
  resolve!: () => void
  reject!: (error: unknown) => void
  readonly promise = new Promise<void>((resolve, reject) => {
    this.resolve = resolve
    this.reject = reject
  })
}

class Roster {
  readonly controller = new AbortController()
  readonly ready = new Pending()
  readonly #pending = new Map<string, boolean>()
  online?: Map<string, boolean>
  stale = false

  presence(id: string, online: boolean): void {
    if (!this.online) this.#pending.set(id, online)
    else if (this.online.has(id)) this.online.set(id, online)
    else this.stale = true // Only a roster read can add a new Machine.
  }

  load(machines: Status[]): void {
    this.online = new Map(machines.map(({ id, online }) => [id, online]))
    for (const [id, online] of this.#pending) this.presence(id, online)
    this.#pending.clear()
    this.ready.resolve()
  }
}

/** A live link may be probing after resume. New grants and RPCs wait for
 * proof of life, while previously authorized peers continue independently. */
export class MachineAdmission {
  readonly #read: ReadRoster
  #link: "down" | "ready" | Pending = "down"
  // Initial API-only clients need no roster until the first recovery.
  #rosters?: Map<string, Roster>

  constructor(read: ReadRoster) { this.#read = read }

  /** Change the link first. Aborting a read can synchronously start another admission. */
  #invalidate(): void {
    const previous = this.#rosters
    this.#rosters = new Map()
    for (const roster of previous?.values() ?? []) {
      roster.ready.reject(recovering())
      roster.controller.abort()
    }
  }

  resume(): void {
    // Overlapping wake events share waiters until the latest probe settles.
    if (this.#link === "ready") this.#link = new Pending()
    this.#invalidate()
  }

  disconnect(): void {
    if (this.#link instanceof Pending) this.#link.resolve()
    this.#link = "down"
    this.#invalidate()
  }

  /** Only a transition from down needs a public connection event. */
  ready(): boolean {
    const reconnected = this.#link === "down"
    if (this.#link instanceof Pending) this.#link.resolve()
    this.#link = "ready"
    return reconnected
  }

  presence(teamId: string, machineId: string, online: boolean): void {
    this.#rosters?.get(teamId)?.presence(machineId, online)
  }

  machinesChanged(teamId: string): void {
    const roster = this.#rosters?.get(teamId)
    if (roster) roster.stale = true
  }

  async #waitForProbe(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(recovering()), PROBE_WAIT_MS)
    })
    try {
      while (this.#link instanceof Pending) await Promise.race([this.#link.promise, timeout])
    } finally { clearTimeout(timer) }
  }

  #roster(teamId: string, rosters: Map<string, Roster>): Roster {
    // Keep stale in-flight reads so concurrent presence and cancellation still apply.
    const cached = rosters.get(teamId)
    if (cached && (!cached.stale || !cached.online)) return cached
    const roster = new Roster()
    rosters.set(teamId, roster)
    void this.#read(teamId, roster.controller.signal).then(machines => roster.load(machines)).catch(error => {
      rosters.delete(teamId)
      roster.ready.reject(error)
    })
    return roster
  }

  async admit(teamId: string, machineId: string): Promise<() => void> {
    if (!this.#rosters) return () => { if (this.#rosters) throw recovering() }
    if (this.#link instanceof Pending) await this.#waitForProbe()
    if (this.#link !== "ready") throw recovering()

    const roster = this.#roster(teamId, this.#rosters)
    await roster.ready.promise
    return () => {
      // Recheck after CSRF discovery and before every retry. Any resume,
      // disconnect, account change or roster replacement retires this entry.
      if (this.#rosters?.get(teamId) !== roster) throw recovering()
      if (!roster.online?.get(machineId)) throw new Error("Machine is offline or no longer available. Try again when it reconnects.")
    }
  }
}
