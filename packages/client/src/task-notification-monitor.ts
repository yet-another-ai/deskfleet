import type { AgentSessionSummary, CentralApi, CentralEvent } from "./central.ts"
import { credentialOperationLabel, credentialRequestMeta } from "@deskfleet/protocol/agent-credential"

export interface TaskNotification {
  kind: "taskCompleted" | "taskNeedsInput"
  teamId: string
  machineId: string
  sessionId: string
  title: string
  detail?: string
  credential?: { program: string; operation: string; promptSummary: string }
}

export function taskNotificationBody(notice: TaskNotification): string {
  const lines = notice.credential ? [notice.detail, notice.title] : [notice.title, notice.detail]
  return lines.filter(Boolean).join("\n")
}

function compactSnippet(raw: string | null | undefined, limit = 120): string | undefined {
  const collapsed = raw?.trim().replace(/\s+/gu, " ")
  if (!collapsed) return undefined
  const chars = Array.from(collapsed)
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : collapsed
}

type NotificationSource = Pick<CentralApi, "status" | "teams" | "machines" | "sessions" | "session" | "onEvent">
interface SeenSession {
  sequence: bigint
  completedTurns: Set<string>
  requests: Set<string>
}
interface SeenMachine {
  teamId: string
  machineId: string
  watchStartedAt: number
  initialized: boolean
  /** The first read failed or was discarded, so the next snapshot is not a silent baseline. */
  missedBaseline: boolean
  /** Recover missed targeted updates with a full read on the next event. */
  refreshAll: boolean
  sessions: Map<string, SeenSession>
}

/** Observes synchronized tasks independently of the host's visible machine or route. */
export class TaskNotificationMonitor {
  readonly #source: NotificationSource
  readonly #notify: (notification: TaskNotification) => void
  readonly #onError: (error: unknown) => void
  readonly #machines = new Map<string, SeenMachine>()
  readonly #pendingMachines = new Map<string, Set<string> | null>()
  #identity: string | undefined
  #userId: string | undefined
  #epoch = 0
  #rosterPending = false
  #running: Promise<void> | undefined
  #unsubscribe: (() => void) | undefined
  #closed = false

  constructor(source: NotificationSource, notify: (notification: TaskNotification) => void, onError: (error: unknown) => void) {
    this.#source = source
    this.#notify = notify
    this.#onError = onError
  }

  start(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    this.#unsubscribe ??= this.#source.onEvent(event => this.#event(event))
    this.#rosterPending = true
    return this.#schedule()
  }

  close(): void {
    this.#closed = true
    this.#epoch++
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    this.#machines.clear()
    this.#pendingMachines.clear()
    this.#rosterPending = false
  }

  #event(event: CentralEvent): void {
    if (this.#closed) return
    if (event.type === "accountChanged") {
      // Logout/server changes invalidate reads immediately, before their next response arrives.
      this.#epoch++
      this.#identity = undefined
      this.#userId = undefined
      this.#machines.clear()
      this.#pendingMachines.clear()
      this.#rosterPending = true
    } else if (event.type === "connection" && event.connected) {
      this.#rosterPending = true
    } else if (event.type === "machinesChanged") {
      this.#epoch++
      this.#rosterPending = true
    } else if (event.type === "catalogChanged") {
      const key = JSON.stringify([event.teamId, event.machineId])
      if (this.#machines.has(key)) this.#queueMachine(key, event.sessionId)
      else this.#rosterPending = true
    } else return
    void this.#schedule()
  }

  #current(epoch: number): boolean { return !this.#closed && epoch === this.#epoch }

  #queueMachine(machineId: string, sessionId?: string): void {
    const machine = this.#machines.get(machineId)
    if (!sessionId || !machine?.initialized || machine.refreshAll) {
      this.#pendingMachines.set(machineId, null)
      return
    }
    const pending = this.#pendingMachines.get(machineId)
    if (pending === null) return
    const sessions = pending ?? new Set<string>()
    sessions.add(sessionId)
    this.#pendingMachines.set(machineId, sessions)
  }

  #schedule(): Promise<void> {
    if (this.#running) return this.#running
    this.#running = this.#drain().finally(() => {
      this.#running = undefined
      if (!this.#closed && (this.#rosterPending || this.#pendingMachines.size)) void this.#schedule()
    })
    return this.#running
  }

  async #drain(): Promise<void> {
    while (!this.#closed && (this.#rosterPending || this.#pendingMachines.size)) {
      const epoch = this.#epoch
      if (this.#rosterPending) {
        this.#rosterPending = false
        try { await this.#refreshRoster(epoch) }
        catch (error) { if (this.#current(epoch)) this.#onError(error) }
        if (!this.#current(epoch)) continue
      }
      const machines = [...this.#pendingMachines]
      this.#pendingMachines.clear()
      await Promise.all(machines.map(async ([id, sessions]) => {
        try { await this.#refreshMachine(id, epoch, sessions) }
        catch (error) { if (this.#current(epoch)) this.#onError(error) }
      }))
    }
  }

  async #refreshRoster(epoch: number): Promise<void> {
    const account = await this.#source.status()
    if (!this.#current(epoch)) return
    const identity = account.user ? JSON.stringify([account.serverUrl, account.user.id]) : undefined
    if (identity !== this.#identity) {
      this.#identity = identity
      this.#userId = account.user?.id
      this.#machines.clear()
      this.#pendingMachines.clear()
    }
    if (!identity) return
    const teams = await this.#source.teams()
    if (!this.#current(epoch)) return
    const machines = (await Promise.all(teams.map(team => this.#source.machines(team.id)))).flat()
    if (!this.#current(epoch)) return
    const authorized = new Map(machines.map(machine => [JSON.stringify([machine.teamId, machine.id]), machine]))
    for (const id of this.#machines.keys()) if (!authorized.has(id)) this.#machines.delete(id)
    for (const [id, machine] of authorized) {
      if (!this.#machines.has(id)) this.#machines.set(id, { teamId: machine.teamId, machineId: machine.id, watchStartedAt: Date.now(), initialized: false, missedBaseline: false, refreshAll: false, sessions: new Map() })
      this.#queueMachine(id)
    }
  }

  async #refreshMachine(machineId: string, epoch: number, sessions: Set<string> | null): Promise<void> {
    const seen = this.#machines.get(machineId)
    if (!seen) return
    const full = sessions === null || !seen.initialized || seen.refreshAll
    let snapshots: AgentSessionSummary[]
    try {
      // Live sidebar heads can precede their committed notification details.
      snapshots = full ? await this.#source.sessions(seen.teamId, seen.machineId, undefined, "notifications")
        : (await Promise.all([...sessions!].map(id => this.#source.sessions(seen.teamId, seen.machineId, id, "notifications")))).flat()
    } catch (error) {
      const current = this.#machines.get(machineId)
      if (this.#current(epoch) && current) {
        current.refreshAll = true
        if (!current.initialized) current.missedBaseline = true
      }
      throw error
    }
    const machine = this.#machines.get(machineId)
    if (!this.#current(epoch) || !machine) {
      if (machine && !machine.initialized) machine.missedBaseline = true
      return
    }
    // An immediate first read is the baseline, including events timestamped slightly
    // after the watch. A failed, discarded, or slow read must still surface work
    // that happened after observation began.
    const silentBaseline = !machine.initialized && !machine.missedBaseline && Date.now() <= machine.watchStartedAt
    for (let snapshot of snapshots) {
      const previous = machine.sessions.get(snapshot.session.id)
      // Central catalog rows deliberately omit request payloads. Read one scoped
      // snapshot only when a new pending row could actually produce a notice.
      if (!silentBaseline && snapshot.session.archiveState === "active" && snapshot.session.lifecycle === "ready"
        && (!previous || BigInt(snapshot.session.lastEventSeq) > previous.sequence)
        && snapshot.elicitations.some(row => row.state === "pending" && !row.request
          && !previous?.requests.has(`elicitation:${row.id}`)
          && (previous || Date.parse(row.createdAt) >= machine.watchStartedAt))) {
        try {
          const detail = (await this.#source.session(machine.teamId, machine.machineId, snapshot.session.id)).snapshot
          const questions = new Map(detail.elicitations.map(row => [row.id, row]))
          // Keep ordinary catalog notifications content-free. Only credential requests
          // need their program and operation, and a question may already have settled.
          snapshot = { ...snapshot, elicitations: snapshot.elicitations.map(row => {
            const question = questions.get(row.id)
            return question && credentialRequestMeta(question.request)
              ? { ...row, state: question.state, request: question.request } : row
          }) }
        } catch (error) {
          machine.refreshAll = true
          throw error
        }
        if (!this.#current(epoch)) return
      }
      this.#observe(machine, snapshot, silentBaseline)
    }
    machine.initialized = true
    if (full) machine.refreshAll = false
  }

  #observe(machine: SeenMachine, snapshot: AgentSessionSummary, silentBaseline: boolean): void {
    const { session } = snapshot
    const previous = machine.sessions.get(session.id)
    const sequence = BigInt(session.lastEventSeq)
    if (previous && sequence <= previous.sequence) return
    const seen = previous ?? { sequence, completedTurns: new Set<string>(), requests: new Set<string>() }
    // A daemon can upload existing history after the first (possibly empty) read.
    // Only new sessions need a time boundary; observed sessions use durable IDs.
    const eligible = (timestamp: string | undefined) => previous !== undefined
      || (timestamp !== undefined && Date.parse(timestamp) >= machine.watchStartedAt)
    const notices: Array<Pick<TaskNotification, "kind" | "detail" | "credential">> = []
    for (const turn of snapshot.turns) {
      if (turn.state !== "completed") continue
      if (!seen.completedTurns.has(turn.id) && eligible(turn.endedAt)) notices.push({ kind: "taskCompleted" })
      seen.completedTurns.add(turn.id)
    }
    for (const request of snapshot.permissions) {
      const id = `permission:${request.id}`
      if (request.state === "pending" && !seen.requests.has(id) && eligible(request.createdAt)) {
        const detail = compactSnippet(request.request?.toolCall?.title ?? request.request?.toolCall?.name)
        notices.push({ kind: "taskNeedsInput", ...(detail ? { detail } : {}) })
      }
      // Remember resolved requests too: replay must never make an old question new.
      seen.requests.add(id)
    }
    // A hydrated catalog baseline can reveal that a newly observed row duplicates
    // an older one. Seed those request IDs independently of the snapshot row order.
    for (const row of snapshot.elicitations) {
      if (!seen.requests.has(`elicitation:${row.id}`)) continue
      const meta = credentialRequestMeta(row.request)
      if (meta) seen.requests.add(`credential:${meta.requestId}`)
    }
    for (const request of snapshot.elicitations) {
      const credential = credentialRequestMeta(request.request)
      // Key on the broker's request ID, which identifies one open question:
      // concurrent duplicate prompts for the same operation share it and
      // notify once, while a retry after a wrong answer carries a new ID and
      // notifies again. Keying on the row ID instead would notify twice for
      // the first case; keying on the operation would stay silent for the second.
      const rowId = `elicitation:${request.id}`
      const id = credential ? `credential:${credential.requestId}` : rowId
      if (request.state === "pending" && !seen.requests.has(rowId) && !seen.requests.has(id) && eligible(request.createdAt)) {
        const prompt = compactSnippet(request.request?.message)
        if (credential) {
          const program = compactSnippet(credential.program, 40) ?? ""
          const operation = credentialOperationLabel(credential.operation)
          const includesProgram = operation === program || operation.startsWith(program + " ")
          const detail = [includesProgram ? undefined : program, operation, prompt].filter(Boolean).join(" · ")
          notices.push({
            kind: "taskNeedsInput", credential: { program, operation, promptSummary: prompt ?? "" }, detail,
          })
        } else notices.push({ kind: "taskNeedsInput", ...(prompt ? { detail: prompt } : {}) })
      }
      seen.requests.add(rowId)
      seen.requests.add(id)
    }
    seen.sequence = sequence
    machine.sessions.set(session.id, seen)
    if (silentBaseline || session.archiveState !== "active" || session.lifecycle !== "ready") return
    const viewers = session.viewers?.map(viewer => viewer.userId).filter(Boolean) ?? []
    if (this.#userId && viewers.length > 0 && !viewers.includes(this.#userId) && session.yoloActor?.userId !== this.#userId) return
    for (const notice of notices) {
      this.#notify({
        ...notice,
        teamId: machine.teamId,
        machineId: machine.machineId,
        sessionId: session.id,
        title: session.title,
      })
    }
  }
}
