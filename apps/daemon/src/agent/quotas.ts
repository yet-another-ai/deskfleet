import type { AgentCommand, AgentSessionRecord, AgentSnapshot, AgentTurn, TurnLimitCode } from "@deskfleet/protocol/agent"
import type { AgentJournal } from "./store.ts"

export interface SessionAdmission {
  admissionId: string
  generation: string
  status: "reserved" | "committed" | "released"
  sessionId: string | null
}
export interface AdmissionRequest {
  operationId: string
  kind: "create" | "fork" | "restore"
  sessionId?: string
}

export class SessionLimitReachedError extends Error {
  readonly code = "active_session_limit"
  constructor(message = "Team Session allowance reached") { super(message) }
}

function isSessionLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const record = error as { status?: unknown; code?: unknown; message?: unknown }
  return record.code === "active_session_limit"
    || (record.status === 409 && record.code === "conflict" && record.message === "active_session_limit")
}
export interface AgentQuotaAuthority {
  turnLimit(): Promise<number | null>
  reserve(request: AdmissionRequest): Promise<SessionAdmission>
  list(): Promise<SessionAdmission[]>
  confirm(generation: string, sessionId: string): Promise<void>
  cancel(generation: string): Promise<void>
  release(generation: string, sessionId: string): Promise<void>
}
type QuotaRequest = (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>

const unavailable = async (): Promise<never> => { throw new Error("Connect this machine to its Team before starting new work") }
export const unavailableAgentQuotas: AgentQuotaAuthority = {
  turnLimit: unavailable, reserve: unavailable, list: unavailable,
  confirm: unavailable, cancel: unavailable, release: unavailable,
}

/** Every dispatch reads current server authority; peer lifetime never caches a paid plan. */
export class CentralAgentQuotas implements AgentQuotaAuthority {
  readonly #request: QuotaRequest
  constructor(request: QuotaRequest) { this.#request = request }

  async turnLimit(): Promise<number | null> {
    const value = await this.#request("GET", "/api/daemon/entitlements") as { maxTurnsPerSession?: unknown }
    const limit = value.maxTurnsPerSession
    if (limit !== null && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)) throw new Error("Invalid Team turn allowance")
    return limit as number | null
  }
  async reserve(request: AdmissionRequest): Promise<SessionAdmission> {
    try {
      return admission(await this.#request("POST", "/api/daemon/session-admissions", request))
    } catch (error) {
      if (isSessionLimitError(error)) throw new SessionLimitReachedError()
      throw error
    }
  }
  async list(): Promise<SessionAdmission[]> {
    const value = await this.#request("GET", "/api/daemon/session-admissions") as { admissions?: unknown }
    if (!Array.isArray(value.admissions)) throw new Error("Invalid Team Session admissions")
    return value.admissions.map(admission)
  }
  async confirm(generation: string, sessionId: string): Promise<void> {
    await this.#request("POST", `/api/daemon/session-admissions/${encodeURIComponent(generation)}/confirm`, { generation, sessionId })
  }
  async cancel(generation: string): Promise<void> {
    await this.#request("POST", `/api/daemon/session-admissions/${encodeURIComponent(generation)}/cancel`, { generation })
  }
  async release(generation: string, sessionId: string): Promise<void> {
    await this.#request("POST", "/api/daemon/session-admissions/release", { generation, sessionId })
  }
}

function admission(value: unknown): SessionAdmission {
  const record = value as SessionAdmission | undefined
  if (!record || typeof record.admissionId !== "string" || record.generation !== record.admissionId
    || !["reserved", "committed", "released"].includes(record.status)
    || (record.sessionId !== null && typeof record.sessionId !== "string")) throw new Error("Invalid Team Session admission")
  return record
}

export function consumedTurns(snapshot: AgentSnapshot): number {
  return (snapshot.session.inheritedTurnCount ?? 0) + snapshot.turns.filter(turn => turn.consumed === true).length
}

export class TurnAdmissionBlocked extends Error {
  readonly code: TurnLimitCode
  constructor(code: TurnLimitCode, message: string) { super(message); this.code = code }
}

/** The journal transaction reserves the turn before the provider can observe it. */
export async function consumeTurn(journal: AgentJournal, authority: AgentQuotaAuthority, turn: AgentTurn): Promise<void> {
  let limit: number | null
  try { limit = await authority.turnLimit() }
  catch (error) { throw new TurnAdmissionBlocked("authority_unavailable", error instanceof Error ? error.message : "Team allowance is unavailable") }
  await journal.serial(turn.sessionId, async () => {
    const snapshot = await journal.runtime(turn.sessionId, { turnId: turn.id, includeCounts: true })
    const current = snapshot.turns.find(value => value.id === turn.id)
    if (!current || current.state !== "running" || snapshot.session.archiveState !== "active") throw new Error("Agent stopped before provider dispatch")
    if (current.consumed) return
    if (limit !== null && (snapshot.session.inheritedTurnCount ?? 0) + snapshot.consumedTurnCount >= limit) {
      throw new TurnAdmissionBlocked("turn_limit_reached", `This Session has reached its ${limit}-turn allowance.`)
    }
    const consumed = { ...current, consumed: true }
    const session = { ...snapshot.session, turnLimitCode: undefined, turnLimitReason: undefined }
    await journal.commit(snapshot, { session, turns: [consumed], events: [
      journal.event(turn.sessionId, "turn", consumed), journal.event(turn.sessionId, "session", session),
    ] })
  })
}

/** Settle a claimed input that never reached its provider. Cancellation wins over a late quota reply. */
export async function settleUndispatchedTurn(journal: AgentJournal, turn: AgentTurn, command: AgentCommand, error: unknown): Promise<"cancelled" | "paused" | undefined> {
  return journal.serial(turn.sessionId, async () => {
    const snapshot = await journal.runtime(turn.sessionId, { turnId: turn.id, inputId: turn.initialInputId })
    const previous = snapshot.inputs.find(input => input.id === turn.initialInputId)
    const current = snapshot.turns.find(value => value.id === turn.id)
    if (current?.state === "cancelling" && current.consumed === false && previous?.dispatchCommandId === command.id) {
      const input = { ...previous, state: "withdrawn" as const }
      const cancelled = { ...current, state: "cancelled" as const, endedAt: new Date().toISOString(), stopReason: "cancelled" }
      await journal.commit(snapshot, { inputs: [input], turns: [cancelled],
        command: { ...command, status: "rejected", completedAt: cancelled.endedAt, error: "Input was withdrawn before provider dispatch" },
        events: [journal.event(turn.sessionId, "input", input), journal.event(turn.sessionId, "turn", cancelled)],
      })
      return "cancelled"
    }
    if (!(error instanceof TurnAdmissionBlocked)) return
    const reason = error.message
    if (!previous || !current || current.consumed) throw new Error("Cannot pause an already dispatched turn")
    const input = { ...previous, state: "pending" as const, requestedDelivery: "backlog" as const,
      dispatchCommandId: undefined, dispatcher: undefined, turnId: undefined, requestedTurnId: undefined,
      actualDelivery: undefined, error: reason }
    const stopped = { ...current, state: "failed" as const, endedAt: new Date().toISOString(), error: reason }
    const session = { ...snapshot.session, turnLimitCode: error.code, turnLimitReason: reason }
    await journal.commit(snapshot, { session, inputs: [input], turns: [stopped],
      command: { ...command, status: "rejected", completedAt: stopped.endedAt, error: reason }, events: [
        journal.event(turn.sessionId, "input", input), journal.event(turn.sessionId, "turn", stopped),
        journal.event(turn.sessionId, "session", session),
      ],
    })
    return "paused"
  })
}

/** Central capacity is reconciled from durable local outcomes, never a timeout. */
export class SessionAdmissions {
  readonly #journal: AgentJournal
  readonly #authority: AgentQuotaAuthority
  readonly #active = new Set<string>()
  #reconciling?: Promise<void>
  #archiveForceReleased?: (session: AgentSessionRecord) => Promise<void>

  constructor(journal: AgentJournal, authority: AgentQuotaAuthority) {
    this.#journal = journal; this.#authority = authority
  }

  async allocate(command: AgentCommand, kind: AdmissionRequest["kind"], allocate: (generation: string) => Promise<AgentSessionRecord>): Promise<AgentSessionRecord> {
    this.#active.add(command.operationId)
    try {
      await this.reconcile()
      const receipt = await this.#authority.reserve({
        operationId: command.operationId,
        kind,
        ...(kind === "restore" ? { sessionId: command.sessionId } : {}),
      })
      if (receipt.generation !== command.operationId || receipt.status === "released") throw new Error("This Session admission is no longer available")
      let session: AgentSessionRecord
      try { session = await allocate(receipt.generation) }
      catch (error) {
        // A native write may have committed before its response failed. Read the
        // persisted generation before deciding that a reservation is unused.
        try {
          const committed = (await this.#journal.list()).find(value => value.admissionGeneration === receipt.generation)
          if (committed) await this.synchronize(committed)
          else await this.#authority.cancel(receipt.generation)
        } catch (reconciliation) { console.error("Session admission outcome awaits reconciliation", reconciliation) }
        throw error
      }
      // The reservation already occupies capacity. A lost confirmation response
      // must not undo the committed Session or cause a duplicate creation.
      try { await this.synchronize(session) }
      catch (error) { console.error("Session admission confirmation awaits reconciliation", error) }
      return session
    } finally { this.#active.delete(command.operationId) }
  }

  async releaseDeleted(session: AgentSessionRecord): Promise<void> {
    if (!session.admissionGeneration) return
    try { await this.#authority.release(session.admissionGeneration, session.id) }
    catch (error) { console.error("Deleted Session admission awaits reconciliation", error) }
  }

  async synchronize(session: AgentSessionRecord): Promise<void> {
    const generation = session.admissionGeneration
    if (!generation) return
    await this.#authority.confirm(generation, session.id)
    if (session.archiveState === "archived") await this.#authority.release(generation, session.id)
  }

  /**
   * Reconcile local Sessions with central admissions. When central force-archived
   * a generation while this Machine was offline, `archiveForceReleased` archives
   * the still-active local Session before history republishes.
   */
  reconcile(options?: { archiveForceReleased?: (session: AgentSessionRecord) => Promise<void> }): Promise<void> {
    if (options?.archiveForceReleased) this.#archiveForceReleased = options.archiveForceReleased
    if (this.#reconciling) {
      // Join the in-flight pass, then run again if a force-archive callback arrived.
      return this.#reconciling.then(() => this.#archiveForceReleased ? this.reconcile() : undefined)
    }
    this.#reconciling = (async () => {
      // Allocations already underway can finish while this pass awaits central
      // responses. Do not judge them using the pass's earlier local snapshot.
      const active = new Set(this.#active)
      const admissions = await this.#authority.list()
      const sessions = await this.#journal.list()
      const generations = new Map(sessions.map(session => [session.admissionGeneration, session]))
      const sessionIds = new Set(sessions.map(session => session.id))
      const live = new Set(admissions.map(receipt => receipt.generation))
      for (const receipt of admissions) {
        if (active.has(receipt.generation) || this.#active.has(receipt.generation) || receipt.status === "released") continue
        const current = generations.get(receipt.generation)
        if (current) {
          if (current.archiveState === "archived") {
            if (receipt.status !== "committed" || receipt.sessionId !== current.id) {
              await this.#authority.confirm(receipt.generation, current.id)
            }
            await this.#authority.release(receipt.generation, current.id)
            continue
          }
          if (receipt.status === "committed" && receipt.sessionId === current.id) continue
          await this.synchronize(current)
        } else if (receipt.status === "reserved") await this.#authority.cancel(receipt.generation)
        else if (receipt.sessionId) {
          const replaced = sessionIds.has(receipt.sessionId)
          const deleted = !replaced && await this.#journal.native.agentAdmissionDeleted(receipt.generation)
          // A newer restore or a durable deletion intent plus absent local row
          // proves this generation is no longer occupying a local Session.
          if (replaced || deleted) await this.#authority.release(receipt.generation, receipt.sessionId)
        }
      }
      // Central force-archive releases the generation while local state can still
      // be active. Archive locally so reconnect history cannot revive occupancy UI.
      const archiveForceReleased = this.#archiveForceReleased
      this.#archiveForceReleased = undefined
      if (archiveForceReleased) {
        // Refresh live generations after the admission loop so a Session allocated
        // between the first list() and this pass is not treated as force-released.
        const currentLive = new Set((await this.#authority.list()).map(receipt => receipt.generation))
        for (const session of sessions) {
          const generation = session.admissionGeneration
          if (!generation || active.has(generation) || this.#active.has(generation) || currentLive.has(generation)) continue
          if (session.archiveState === "archived" || session.archiveState === "archiving") continue
          if (!["ready", "provision_failed"].includes(session.lifecycle)) continue
          await archiveForceReleased(session)
        }
      }
    })().finally(() => { this.#reconciling = undefined })
    return this.#reconciling
  }
}
