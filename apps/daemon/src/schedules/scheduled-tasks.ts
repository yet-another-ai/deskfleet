import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { AgentActor, AgentEvent, AgentReceipt, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentSessions } from "../agent/sessions.ts"
import type { AgentProviders } from "../providers/providers.ts"
import type { DaemonCatalog } from "../machine/catalog.ts"
import {
  sameScheduleTarget, scheduleInput, scheduleObject, scheduleOperationId, schedulePlannedId,
  type ScheduleCommandReceipt, type ScheduleInput, type SchedulePrivateEvent, type ScheduleRun, type ScheduledTask,
} from "@deskfleet/protocol/schedule"
import {
  directoryConflictError, findBusyDirectoryConflicts, isDirectoryConflictError, withDispatchReservation,
} from "../mcp/conflict-guard.ts"
import { DEFAULT_MISFIRE_GRACE_MS, isMissedScheduleDeadline, nextScheduleTime } from "./time.ts"
import { resolveWorktreeSources } from "../worktrees/session-worktrees.ts"
import { buildHostedReport, hostedSubscription, notificationPolicy, reportInstructions, type HostedReport } from "./hosted-reports.ts"

/** Backoff while automatic dues stay deferred on a busy directory Workspace. */
const DIRECTORY_DEFER_RETRY_MIN_MS = 250
const DIRECTORY_DEFER_RETRY_MAX_MS = 5_000

interface StoredRun extends ScheduleRun {
  createOperationId: string
  inputOperationId: string
  ownerUserId?: string
  manualRunByUserId?: string
  scheduleVersion?: number
  notifyOn?: ScheduledTask["notifyOn"]
  pendingReport?: HostedReport
  reportOnly?: true
  /** Set once auto-archive succeeds so a later restore does not re-archive. */
  autoArchived?: true
}
interface StoredTask extends Omit<ScheduledTask, "lastRun" | "runs"> {
  actor: AgentActor
  createdByActor?: AgentActor
  subscription?: string
  version?: number
  targetVersion?: number
  /**
   * Automatic `nextRunAt` held while a directory Workspace was busy. Survives past
   * misfire grace so the occurrence still runs once the Workspace clears.
   */
  deferredHold?: string
  runs: StoredRun[]
}
interface Dependencies {
  agents: Pick<AgentSessions, "handle" | "onEvent" | "journal">
  catalog: Pick<DaemonCatalog, "native" | "sessionWorktreePreferences" | "inspectSessionWorktreeCleanup">
  providers: Pick<AgentProviders, "get">
  /** Revalidate durable user delegation against current Team membership. */
  authorize: (actor: AgentActor) => Promise<AgentActor>
  allowHostedReports?: () => Promise<boolean>
  /** Optional predicate identifying schedules with private SA follow-up subscribers. */
  isSubscribed?: (scheduleId: string, ownerUserId?: string) => boolean
  /** Optional predicate identifying owners with global schedule takeover enabled so new creates emit a private event. */
  shouldEmitCreated?: (ownerUserId: string) => boolean
  now?: () => Date
  /**
   * How late a due `nextRunAt` may be after restart or sleep/wake and still dispatch.
   * Past this window the occurrence is recorded as skipped/missed and advanced.
   */
  misfireGraceMs?: number
}
const MAX_RECEIPTS = 500
const MAX_PENDING_EVENTS = 2000
const RUN_HISTORY_LIMIT = 50
const MISSED_DEADLINE_ERROR = "Missed schedule deadline (outside grace window)"
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const activeTurn = (state: string) => ["starting", "running", "cancelling"].includes(state)
const pendingInput = (state: string) => state === "pending" || state === "dispatching"
const terminalWithoutSession = (state: ScheduleRun["state"]) => state === "completed" || state === "skipped"

function verified(actor: AgentActor): AgentActor {
  if (actor.kind !== "user" || !actor.userId || !actor.deviceId) throw new Error("A verified user and login session are required")
  return structuredClone(actor)
}

/** Explicit field allowlist guarantees private follow-up/ownership metadata never enters public snapshots or MCP. */
function publicRun(run: StoredRun): ScheduleRun {
  return {
    id: run.id,
    state: run.state,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
    ...(run.inputId !== undefined ? { inputId: run.inputId } : {}),
    ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.state === "completed" && run.reportDelivery && { outcome: run.outcome ?? "unverified" }),
    ...(run.reportDelivery && { reportDelivery: run.reportDelivery }),
  }
}

function publicTask(task: StoredTask): ScheduledTask {
  const runs = task.runs.filter(run => !run.reportOnly).map(publicRun)
  return {
    id: task.id,
    ...(task.subscription && { reportsToChat: true, notifyOn: task.notifyOn }),
    title: task.title,
    prompt: task.prompt,
    workspaceId: task.workspaceId,
    enabled: task.enabled,
    ...(task.yolo === true ? { yolo: true } : {}),
    ...(task.archiveCompleted === false ? { archiveCompleted: false } : {}),
    target: structuredClone(task.target),
    trigger: structuredClone(task.trigger),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.nextRunAt !== undefined ? { nextRunAt: task.nextRunAt } : {}),
    runs,
    ...(runs[0] ? { lastRun: { ...runs[0] } } : {}),
  }
}

function shouldArchiveCompleted(task: StoredTask): boolean {
  return task.target.kind === "new" && task.archiveCompleted !== false
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`
}

function hashParams(method: string, payload: unknown): string {
  return createHash("sha256").update(`${method}:${stableJson(payload)}`).digest("hex")
}

function targetKindOf(task: Pick<StoredTask, "target">): "worktree" | "directory" | "existing" {
  return task.target.kind === "existing" ? "existing" : task.target.context
}

/** Directory holds only apply to new directory Sessions still due for that held deadline. */
function directoryHoldActive(task: Pick<StoredTask, "target" | "nextRunAt" | "deferredHold">, scheduledFor?: string): boolean {
  const due = scheduledFor ?? task.nextRunAt
  return task.target.kind === "new"
    && task.target.context === "directory"
    && due !== undefined
    && task.deferredHold === due
}

function runMatchesTarget(task: StoredTask, run: StoredRun): boolean {
  if (run.state === "claimed") return (run.scheduleVersion ?? 1) >= (task.targetVersion ?? 1)
  return task.target.kind === "existing"
    ? run.sessionId === task.target.sessionId
    : (run.scheduleVersion ?? 1) >= (task.targetVersion ?? 1)
}

/** Machine-owned scheduling survives viewer disconnects and never automatically replays uncertain dispatch. */
export class ScheduledTasks {
  readonly #directory: string
  readonly #path: string
  readonly #dependencies: Dependencies
  readonly #listeners = new Set<() => void>()
  readonly #privateListeners = new Set<() => void>()
  readonly #pending = new Set<Promise<unknown>>()
  #isSubscribed?: (scheduleId: string, ownerUserId?: string) => boolean
  #shouldEmitCreated?: (ownerUserId: string) => boolean
  #tasks: StoredTask[] = []
  #receipts: ScheduleCommandReceipt[] = []
  #pendingEvents: SchedulePrivateEvent[] = []
  #queue: Promise<unknown> = Promise.resolve()
  #timer: ReturnType<typeof setTimeout> | undefined
  #unsubscribe: (() => void) | undefined
  #started = false
  #ticking = false
  #tickPass: Promise<void> | undefined
  #directoryDeferRetryMs = 0
  #closed = false

  constructor(directory: string, dependencies: Dependencies) {
    this.#directory = directory; this.#path = join(directory, "scheduled-tasks.json"); this.#dependencies = dependencies
    this.#isSubscribed = dependencies.isSubscribed
    this.#shouldEmitCreated = dependencies.shouldEmitCreated
  }

  #now(): Date { return this.#dependencies.now?.() ?? new Date() }
  #misfireGraceMs(): number {
    const value = this.#dependencies.misfireGraceMs
    return value === undefined ? DEFAULT_MISFIRE_GRACE_MS : value
  }
  #subscribed(scheduleId: string, ownerUserId?: string): boolean { return this.#isSubscribed?.(scheduleId, ownerUserId) === true }
  #autoAdoptOwner(ownerUserId: string | undefined): boolean { return !!ownerUserId && this.#shouldEmitCreated?.(ownerUserId) === true }

  #missedRun(task: StoredTask, scheduledFor: string, now: string): StoredRun {
    return {
      id: randomUUID(),
      createOperationId: randomUUID(),
      inputOperationId: randomUUID(),
      ownerUserId: task.actor.userId!,
      scheduleVersion: task.version ?? 1,
      notifyOn: task.notifyOn,
      state: "skipped",
      scheduledFor,
      startedAt: now,
      finishedAt: now,
      error: MISSED_DEADLINE_ERROR,
    }
  }

  /** Keep blocking/anchor runs and pending reports when rotating history. */
  #rotateRuns(task: StoredTask, newest: StoredRun, retained: StoredRun[]): void {
    const history = [newest, ...task.runs]
    task.runs = history.slice(0, RUN_HISTORY_LIMIT)
    for (const anchor of retained) {
      delete anchor.reportOnly
      if (!task.runs.includes(anchor)) task.runs.push(anchor)
    }
    const visible = new Set(task.runs)
    const delayed = history.slice(RUN_HISTORY_LIMIT).filter(r => r.reportDelivery === "pending" && !visible.has(r))
    for (const item of delayed.slice(0, MAX_PENDING_EVENTS)) {
      item.reportOnly = true
      task.runs.push(item)
    }
  }

  async #recordMissedDeadline(task: StoredTask, scheduledFor: string, now: string, pendingEvents: SchedulePrivateEvent[]): Promise<void> {
    const run = this.#missedRun(task, scheduledFor, now)
    const { retained } = await this.#overlap(task)
    this.#rotateRuns(task, run, retained)
    task.nextRunAt = nextScheduleTime(task.trigger, this.#now())
    if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) {
      pendingEvents.push(this.#runEvent("run_skipped", task, run))
    }
  }

  /** Attach or update the private SA subscriber check without mutating public schedule behavior. */
  setSubscriberCheck(check: ((scheduleId: string, ownerUserId?: string) => boolean) | undefined): void {
    this.#isSubscribed = check
  }

  /** Attach or update the private SA global schedule takeover check for newly created schedules. */
  setAutoAdoptCheck(check: ((ownerUserId: string) => boolean) | undefined): void {
    this.#shouldEmitCreated = check
  }

  async init(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    try {
      const parsed = scheduleObject(JSON.parse(await readFile(this.#path, "utf8")))
      if (!Array.isArray(parsed.tasks)) throw new Error("Invalid scheduled tasks file")
      const ids = new Set<string>()
      const startupEvents: SchedulePrivateEvent[] = []
      const graceMs = this.#misfireGraceMs()
      const now = this.#now()
      const nowIso = now.toISOString()
      const loaded: StoredTask[] = []
      for (const value of parsed.tasks) {
        const saved = scheduleObject(value)
        if (typeof saved.id !== "string" || !/^[\da-f-]{36}$/u.test(saved.id) || ids.has(saved.id) || !Array.isArray(saved.runs)) throw new Error("Invalid saved scheduled task")
        ids.add(saved.id)
        const task = { ...saved, ...scheduleInput(saved), actor: verified(saved.actor as AgentActor) } as unknown as StoredTask
        if (!Number.isFinite(Date.parse(task.createdAt)) || !Number.isFinite(Date.parse(task.updatedAt))) throw new Error("Invalid saved schedule timestamp")
        if (!task.enabled || task.trigger.kind === "manual") task.nextRunAt = undefined
        else if (!task.nextRunAt) task.nextRunAt = nextScheduleTime(task.trigger, now)
        else {
          const dueMs = Date.parse(task.nextRunAt)
          if (!Number.isFinite(dueMs)) throw new Error("Invalid saved schedule next run")
          // Drop stale holds that no longer apply to a directory Session target.
          if (task.deferredHold !== undefined && !directoryHoldActive(task)) delete task.deferredHold
          // A directory hold past grace stays due until the Workspace can accept it.
          if (!directoryHoldActive(task) && isMissedScheduleDeadline(dueMs, now.getTime(), graceMs)) {
            delete task.deferredHold
            await this.#recordMissedDeadline(task, task.nextRunAt, nowIso, startupEvents)
          }
          // Within grace (or held): keep the due nextRunAt so start()/tick() still dispatches it.
        }
        loaded.push(task)
      }
      this.#tasks = loaded
      if (Array.isArray(parsed.commandReceipts)) {
        this.#receipts = (parsed.commandReceipts as ScheduleCommandReceipt[])
          .filter(item => item && typeof item.operationId === "string" && typeof item.paramsHash === "string")
          .slice(-MAX_RECEIPTS)
      }
      if (Array.isArray(parsed.pendingEvents)) {
        this.#pendingEvents = (parsed.pendingEvents as SchedulePrivateEvent[])
          .filter(item => item && typeof item.id === "string" && typeof item.scheduleId === "string")
          .slice(-MAX_PENDING_EVENTS)
      }
      const recoveredEvents: SchedulePrivateEvent[] = [...startupEvents]
      for (const task of this.#tasks) for (const run of task.runs) {
        if (run.state !== "claimed") continue
        const creation = await this.#dependencies.agents.journal.command(run.createOperationId)
        const submission = await this.#dependencies.agents.journal.command(run.inputOperationId)
        const receipt = submission?.result as AgentReceipt | undefined
        run.sessionId ??= receipt?.sessionId ?? creation?.sessionId
        run.inputId ??= receipt?.inputId
        run.state = receipt?.inputId ? "running" : "interrupted"
        if (run.state === "interrupted") {
          run.finishedAt = this.#now().toISOString(); run.error = "Daemon stopped during dispatch; delivery was not repeated"
          if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) recoveredEvents.push(this.#runEvent("run_finished", task, run))
        }
      }
      await this.#save(this.#tasks, this.#receipts, [...this.#pendingEvents, ...recoveredEvents], { publicChanged: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    // Agent initialization recovers lost runs before scheduler initialization.
    for (const task of this.#tasks) for (const run of task.runs) {
      // An input can be retried before shutdown without its event reaching
      // the scheduler. Reconcile before flushing the previous turn's report.
      if (run.state === "running" || (task.subscription && run.inputId && ["failed", "interrupted"].includes(run.state))) {
        await this.#reconcile(task.id, run.id)
      }
    }
    for (const task of this.#tasks) {
      if (!shouldArchiveCompleted(task)) continue
      for (const run of task.runs) {
        if (run.reportOnly) continue
        await this.#maybeArchiveCompletedRun(task.id, run.id).catch(error =>
          console.error("Scheduled Session auto-archive recovery failed", message(error)))
      }
    }
    this.#unsubscribe = this.#dependencies.agents.onEvent(event => this.#event(event))
  }

  onChanged(listener: () => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener) }
  onPrivateEvent(listener: () => void): () => void { this.#privateListeners.add(listener); return () => this.#privateListeners.delete(listener) }
  /** Committed public state for central replication; delegation and operation IDs stay local. */
  snapshot(): ScheduledTask[] { return this.#tasks.map(publicTask) }

  /** Independent of public schedule replication. Keep the exact first payload
   * until acknowledged, so retries after a lost response use one receipt. */
  async flushHostedReports(post: (path: string, value: unknown) => Promise<unknown>): Promise<void> {
    let failed = false
    for (const task of this.#tasks) {
      const { subscription } = task
      if (!subscription) continue
      for (const run of task.runs.slice().reverse()) {
        if (this.#closed) return
        if (run.reportDelivery !== "pending" || !run.ownerUserId || !run.finishedAt) continue
        const userId = run.ownerUserId
        // An explicit input retry retains the schedule run ID. A late
        // acknowledgement must only settle the turn we actually posted.
        const findPending = (tasks: StoredTask[]) =>
          tasks.find(t => t.id === task.id && t.subscription === subscription)?.runs.find(candidate =>
            candidate.id === run.id && candidate.turnId === run.turnId && candidate.state === run.state
            && candidate.finishedAt === run.finishedAt && candidate.reportDelivery === "pending")
        const update = (change: (value: StoredRun) => void) => this.#serial(async () => {
          const tasks = structuredClone(this.#tasks)
          const current = findPending(tasks)
          if (this.#closed || !current) return false
          change(current)
          await this.#save(tasks, this.#receipts, this.#pendingEvents, { publicChanged: !current.pendingReport })
          return true
        })
        try {
          if (!await this.#dependencies.allowHostedReports?.()) {
            await update(value => {
              value.reportDelivery = "unavailable"
              delete value.pendingReport
            })
            await this.#maybeArchiveCompletedRun(task.id, run.id).catch(error =>
              console.error("Scheduled Session auto-archive after report failed", message(error)))
            continue
          }
          const facts = run.pendingReport ?? await buildHostedReport(this.#dependencies.agents.journal, run, task.title, userId)
          // Skip the entire Eve turn only for an explicit success from this
          // run. Missing evidence and skipped runs still need attention.
          if (run.notifyOn === "exceptions_only" && facts.outcome === "reported_success") {
            await update(value => {
              value.outcome = facts.outcome
              value.reportDelivery = "not_requested"
              delete value.pendingReport
            })
            await this.#maybeArchiveCompletedRun(task.id, run.id).catch(error =>
              console.error("Scheduled Session auto-archive after report failed", message(error)))
            continue
          }
          if (!run.pendingReport && !await update(value => {
            value.pendingReport = facts
            value.outcome = facts.outcome
          })) continue
          let delivered = false
          if (await this.#dependencies.allowHostedReports?.()) {
            if (this.#closed || !findPending(this.#tasks)) continue
            const receipt = scheduleObject(await post("/api/daemon/schedule-report", {
              userId, subscription, scheduleId: task.id, runId: run.id, facts,
            }))
            if (typeof receipt.delivered !== "boolean") throw new Error("Missing schedule report receipt")
            delivered = receipt.delivered
          }
          await update(value => {
            value.reportDelivery = delivered ? "delivered" : "unavailable"
            delete value.pendingReport
          })
          await this.#maybeArchiveCompletedRun(task.id, run.id).catch(error =>
            console.error("Scheduled Session auto-archive after report failed", message(error)))
        } catch { failed = true }
      }
    }
    if (failed) throw new Error("Scheduled run reports pending retry")
  }
  /** Internal daemon-only metadata for ownership verification and follow-up reconciliation. */
  inspectTask(scheduleId: string): {
    task: ScheduledTask
    ownerUserId: string
    createdByUserId: string
    version: number
    runMeta: Record<string, { ownerUserId: string; manualRunByUserId?: string; scheduleVersion: number }>
  } | undefined {
    const task = this.#tasks.find(item => item.id === scheduleId)
    if (!task) return undefined
    const runMeta: Record<string, { ownerUserId: string; manualRunByUserId?: string; scheduleVersion: number }> = {}
    for (const run of task.runs) {
      if (run.reportOnly) continue
      runMeta[run.id] = {
        ownerUserId: run.ownerUserId ?? task.actor.userId!,
        ...(run.manualRunByUserId ? { manualRunByUserId: run.manualRunByUserId } : {}),
        scheduleVersion: run.scheduleVersion ?? task.version ?? 1,
      }
    }
    return {
      task: publicTask(task),
      ownerUserId: task.actor.userId!,
      createdByUserId: (task.createdByActor ?? task.actor).userId!,
      version: task.version ?? 1,
      runMeta,
    }
  }
  /** Internal daemon-only check identifying sessions provisioned by a new-session schedule run (including before run.sessionId is saved). */
  isScheduleSession(sessionId: string, createOperationId?: string): boolean {
    return this.#tasks.some(task =>
      task.target.kind === "new"
      && task.runs.some(run => run.sessionId === sessionId || (!!createOperationId && run.createOperationId === createOperationId)))
  }
  /** Internal daemon-only check identifying inputs submitted by a scheduled task run (including on existing sessions). */
  isScheduleRunInput(sessionId: string, inputId?: string, inputOperationId?: string): boolean {
    return this.#tasks.some(task =>
      task.runs.some(run =>
        (run.sessionId === sessionId || (task.target.kind === "existing" && task.target.sessionId === sessionId))
        && ((!!inputId && run.inputId === inputId) || (!!inputOperationId && run.inputOperationId === inputOperationId))))
  }
  /** Internal daemon-only inspection of an idempotent command receipt. */
  commandReceipt(operationId: string): ScheduleCommandReceipt | undefined {
    const found = this.#receipts.find(item => item.operationId === operationId)
    return found ? structuredClone(found) : undefined
  }
  /** Unacknowledged durable private schedule events awaiting consumer SQLite commit. */
  pendingPrivateEvents(): SchedulePrivateEvent[] { return [...this.#pendingEvents] }

  /** Acknowledge consumed private events atomically without triggering public central sync. */
  ackPrivateEvents(ids: string[]): Promise<void> {
    if (!ids.length) return Promise.resolve()
    const acked = new Set(ids)
    return this.#serial(async () => {
      const remaining = this.#pendingEvents.filter(event => !acked.has(event.id))
      if (remaining.length === this.#pendingEvents.length) return
      await this.#save(this.#tasks, this.#receipts, remaining, { publicChanged: false, notifyPrivate: false })
    })
  }

  start(): void { if (!this.#closed) { this.#started = true; this.#arm() } }

  #serial<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.#queue.catch(() => {}).then(action)
    this.#queue = pending
    return pending
  }

  #track<T>(pending: Promise<T>): Promise<T> {
    this.#pending.add(pending)
    void pending.finally(() => this.#pending.delete(pending)).catch(() => {})
    return pending
  }

  async #save(
    tasks: StoredTask[],
    receipts: ScheduleCommandReceipt[] = this.#receipts,
    pendingEvents: SchedulePrivateEvent[] = this.#pendingEvents,
    options: { publicChanged?: boolean; notifyPrivate?: boolean } = {},
  ): Promise<void> {
    const boundedReceipts = receipts.slice(-MAX_RECEIPTS)
    for (const task of tasks) {
      if (!task.subscription) continue
      for (const run of task.runs) {
        if (run.finishedAt && task.actor.userId === run.ownerUserId && (!run.manualRunByUserId || run.manualRunByUserId === run.ownerUserId)) {
          run.reportDelivery ??= "pending"
        }
      }
    }
    const boundedEvents = pendingEvents.slice(-MAX_PENDING_EVENTS)
    const addedPrivate = boundedEvents.length > this.#pendingEvents.length
    const payload: Record<string, unknown> = { tasks }
    if (boundedReceipts.length) payload.commandReceipts = boundedReceipts
    if (boundedEvents.length) payload.pendingEvents = boundedEvents
    const temporary = `${this.#path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(payload), { mode: 0o600, flush: true })
      await rename(temporary, this.#path)
    } finally { await rm(temporary, { force: true }) }
    this.#tasks = tasks
    this.#receipts = boundedReceipts
    this.#pendingEvents = boundedEvents
    if (options.publicChanged !== false) {
      for (const listener of this.#listeners) listener()
      // An in-flight tick re-arms once after the pass finishes so claims cannot race siblings.
      if (!this.#ticking) this.#arm()
    }
    if (options.notifyPrivate ?? addedPrivate) {
      for (const listener of this.#privateListeners) listener()
    }
  }

  #runEvent(kind: "run_started" | "run_finished" | "run_skipped", task: StoredTask, run: StoredRun): SchedulePrivateEvent {
    return {
      id: randomUUID(),
      kind,
      scheduleId: task.id,
      scheduleTitle: task.title,
      scheduleVersion: run.scheduleVersion ?? task.version ?? 1,
      workspaceId: task.workspaceId,
      targetKind: targetKindOf(task),
      ...(task.target.kind === "existing" ? { targetSessionId: task.target.sessionId } : {}),
      ownerUserId: run.ownerUserId ?? task.actor.userId!,
      ...(run.manualRunByUserId ? { manualRunByUserId: run.manualRunByUserId } : {}),
      runId: run.id,
      runState: run.state,
      scheduledFor: run.scheduledFor,
      startedAt: run.startedAt,
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      ...(run.inputId ? { inputId: run.inputId } : {}),
      ...(run.error ? { error: run.error } : {}),
      createdAt: this.#now().toISOString(),
    }
  }

  #find(tasks: StoredTask[], id: unknown): StoredTask {
    const task = tasks.find(task => task.id === id)
    if (!task) throw new Error("Scheduled task was not found")
    return task
  }

  async #validateTarget(input: ScheduleInput): Promise<void> {
    const workspace = (await this.#dependencies.catalog.native.snapshot()).workspaces.find(workspace => workspace.id === input.workspaceId)
    if (!workspace) throw new Error("Scheduled task Workspace was not found")
    if (input.target.kind === "new") {
      this.#dependencies.providers.get(input.target.provider)
      if (input.target.context === "worktree") {
        const main = workspace.worktrees.find(tree => !tree.sessionId)
        await resolveWorktreeSources(main?.directories ?? [], input.target.baseBranch)
      }
    }
    else {
      const { session } = await this.#dependencies.agents.journal.read(input.target.sessionId)
      if (session.workspaceId !== input.workspaceId) throw new Error("Scheduled Session must belong to the selected Workspace")
      if (session.archiveState !== "active" || session.lifecycle !== "ready") throw new Error("Scheduled Session must be active and ready")
    }
  }

  #checkReceipt(operationId: string | undefined, method: ScheduleCommandReceipt["method"], actor: AgentActor, paramsHash: string): ScheduleCommandReceipt | undefined {
    if (!operationId) return undefined
    const existing = this.#receipts.find(item => item.operationId === operationId)
    if (!existing) return undefined
    if (existing.method !== method || existing.actorUserId !== actor.userId || existing.paramsHash !== paramsHash) {
      throw new Error("Schedule operation ID was already used with different parameters")
    }
    return existing
  }

  async handle(method: string, value: unknown, actor: AgentActor): Promise<unknown> {
    if (this.#closed) throw new Error("Scheduler is stopping")
    const owner = verified(actor)
    const params = scheduleObject(value)
    const operationId = scheduleOperationId(params.operationId)
    if (method === "scheduleRun") {
      if (operationId) {
        const paramsHash = hashParams("scheduleRun", { scheduleId: params.scheduleId })
        const existing = this.#checkReceipt(operationId, "scheduleRun", owner, paramsHash)
        if (existing) return structuredClone(existing.result)
      }
      return this.#track(this.#run(params.scheduleId, owner, undefined, operationId))
    }
    let retireAfterSave: { taskId: string; runs: StoredRun[]; cancelTurn: boolean } | undefined
    const outcome = await this.#serial(async () => {
      if (this.#closed) throw new Error("Scheduler is stopping")
      if (method === "scheduleList") return this.snapshot()
      const tasks = structuredClone(this.#tasks)
      const receipts = structuredClone(this.#receipts)
      const pendingEvents = [...this.#pendingEvents]
      const now = this.#now().toISOString()
      if (method === "scheduleCreate") {
        const input = scheduleInput(params.schedule)
        const plannedId = schedulePlannedId(params.scheduleId)
        const subscription = (params as { [hostedSubscription]?: string })[hostedSubscription]
        if (subscription && (!plannedId || input.target.kind !== "new" || input.target.context !== "worktree")) {
          throw new Error("Schedule reports require a new worktree")
        }
        if (plannedId && !operationId) throw new Error("A planned schedule ID requires an operation ID")
        const notifyOn = notificationPolicy(subscription, scheduleObject(params.schedule).notifyOn)
        const paramsHash = hashParams("scheduleCreate", { schedule: input, ...(plannedId ? { scheduleId: plannedId } : {}), ...(subscription && { subscription, notifyOn }) })
        const existing = this.#checkReceipt(operationId, "scheduleCreate", owner, paramsHash)
        if (existing) {
          const live = tasks.find(item => item.id === existing.scheduleId)
          return live ? publicTask(live) : structuredClone(existing.result)
        }
        if (plannedId && (tasks.some(item => item.id === plannedId) || receipts.some(item => item.scheduleId === plannedId))) {
          throw new Error("Planned schedule ID is already in use")
        }
        await this.#validateTarget(input)
        const id = plannedId ?? randomUUID()
        const task: StoredTask = {
          ...input, id, actor: owner, createdByActor: owner, version: 1, createdAt: now, updatedAt: now, runs: [], subscription, notifyOn,
          nextRunAt: input.enabled ? nextScheduleTime(input.trigger, this.#now()) : undefined,
        }
        tasks.push(task)
        const result = publicTask(task)
        if (operationId) {
          receipts.push({ operationId, method: "scheduleCreate", actorUserId: owner.userId!, paramsHash, scheduleId: id, status: "completed", result, createdAt: now })
        }
        if (this.#autoAdoptOwner(owner.userId)) {
          pendingEvents.push({
            id: randomUUID(), kind: "schedule_created", scheduleId: task.id, scheduleTitle: task.title,
            scheduleVersion: task.version ?? 1, workspaceId: task.workspaceId, targetKind: targetKindOf(task),
            ...(task.target.kind === "existing" ? { targetSessionId: task.target.sessionId } : {}),
            ownerUserId: owner.userId!, editorUserId: owner.userId!, createdAt: now,
          })
        }
        await this.#save(tasks, receipts, pendingEvents)
        return result
      }
      if (method === "scheduleDelete") {
        const paramsHash = hashParams("scheduleDelete", { scheduleId: params.scheduleId })
        const existing = this.#checkReceipt(operationId, "scheduleDelete", owner, paramsHash)
        if (existing) return null
        const task = this.#find(tasks, params.scheduleId)
        const nextTasks = tasks.filter(value => value.id !== task.id)
        for (const receipt of receipts) {
          if (receipt.scheduleId === task.id && receipt.method === "scheduleCreate") receipt.status = "deleted"
        }
        if (operationId) {
          receipts.push({ operationId, method: "scheduleDelete", actorUserId: owner.userId!, paramsHash, scheduleId: task.id, status: "deleted", result: null, createdAt: now })
        }
        if (this.#subscribed(task.id, task.actor.userId)) {
          pendingEvents.push({
            id: randomUUID(), kind: "schedule_deleted", scheduleId: task.id, scheduleTitle: task.title,
            scheduleVersion: (task.version ?? 1) + 1, workspaceId: task.workspaceId, targetKind: targetKindOf(task),
            ...(task.target.kind === "existing" ? { targetSessionId: task.target.sessionId } : {}),
            ownerUserId: task.actor.userId!, editorUserId: owner.userId!, createdAt: now,
          })
        }
        await this.#save(nextTasks, receipts, pendingEvents)
        return null
      }
      if (method !== "scheduleUpdate") throw new Error("Unknown schedule operation")
      if (params.cancelPrevious !== undefined && typeof params.cancelPrevious !== "boolean") {
        throw new Error("Invalid schedule cancelPrevious flag")
      }
      const cancelPrevious = params.cancelPrevious === true
      const changes = scheduleObject(params.changes)
      const paramsHash = hashParams("scheduleUpdate", {
        scheduleId: params.scheduleId,
        changes,
        ...(cancelPrevious ? { cancelPrevious: true } : {}),
      })
      const existing = this.#checkReceipt(operationId, "scheduleUpdate", owner, paramsHash)
      if (existing) {
        const live = tasks.find(item => item.id === existing.scheduleId)
        return live ? publicTask(live) : structuredClone(existing.result)
      }
      const task = this.#find(tasks, params.scheduleId)
      const input = scheduleInput({ ...task, ...changes })
      if (input.workspaceId !== task.workspaceId) throw new Error("A scheduled task's Workspace cannot be changed")
      // Pausing remains possible even if its provider or target has been removed.
      if (input.enabled || Object.keys(changes).some(key => key !== "enabled")) await this.#validateTarget(input)
      const previousOwnerUserId = task.actor.userId!
      const targetChanged = !sameScheduleTarget(task.target, input.target)
      const nextSessionId = input.target.kind === "existing" ? input.target.sessionId : undefined
      const runsToRetire = targetChanged
        ? task.runs.filter(run => run.sessionId && run.inputId && run.sessionId !== nextSessionId && !terminalWithoutSession(run.state)).map(run => ({ ...run }))
        : []
      const scopeChanged = input.prompt !== task.prompt
        || JSON.stringify(input.target) !== JSON.stringify(task.target)
        || Boolean(input.yolo) !== Boolean(task.yolo)
        || previousOwnerUserId !== owner.userId!
      const reschedule = JSON.stringify(input.trigger) !== JSON.stringify(task.trigger) || input.enabled !== task.enabled
      const nextVersion = (task.version ?? 1) + 1
      Object.assign(task, input, { actor: owner, version: nextVersion, updatedAt: now })
      if (task.subscription && (previousOwnerUserId !== owner.userId || task.target.kind !== "new" || task.target.context !== "worktree")) {
        delete task.subscription
        delete task.notifyOn
        for (const run of task.runs) {
          if (run.reportDelivery === "pending") run.reportDelivery = "unavailable"
          delete run.pendingReport
        }
      }
      if (changes.notifyOn !== undefined) task.notifyOn = notificationPolicy(task.subscription, changes.notifyOn)
      if (targetChanged) task.targetVersion = nextVersion
      // scheduleInput omits false YOLO and default archiveCompleted; drop saved flags when cleared.
      if (!input.yolo) delete task.yolo
      if (input.archiveCompleted !== false) delete task.archiveCompleted
      if (reschedule) {
        task.nextRunAt = input.enabled ? nextScheduleTime(input.trigger, this.#now()) : undefined
        delete task.deferredHold
      } else if (task.deferredHold !== undefined && !directoryHoldActive(task)) {
        // Leaving directory mode (or losing the due match) drops admission holds;
        // directory→directory model/mode/provider edits keep a matching hold.
        delete task.deferredHold
      }
      const result = publicTask(task)
      if (operationId) {
        receipts.push({ operationId, method: "scheduleUpdate", actorUserId: owner.userId!, paramsHash, scheduleId: task.id, status: "completed", result, createdAt: now })
      }
      if (this.#subscribed(task.id, owner.userId) || this.#subscribed(task.id, previousOwnerUserId)) {
        pendingEvents.push({
          id: randomUUID(), kind: "schedule_updated", scheduleId: task.id, scheduleTitle: task.title,
          scheduleVersion: nextVersion, workspaceId: task.workspaceId, targetKind: targetKindOf(task),
          ...(task.target.kind === "existing" ? { targetSessionId: task.target.sessionId } : {}),
          ownerUserId: owner.userId!, previousOwnerUserId, editorUserId: owner.userId!, scopeChanged, createdAt: now,
        })
      }
      if (runsToRetire.length) retireAfterSave = { taskId: task.id, runs: runsToRetire, cancelTurn: cancelPrevious }
      await this.#save(tasks, receipts, pendingEvents)
      return result
    })
    if (!retireAfterSave) return outcome
    await this.#track(this.#retireTargetRuns(retireAfterSave.taskId, retireAfterSave.runs, owner, retireAfterSave.cancelTurn))
    const updated = this.#tasks.find(item => item.id === retireAfterSave!.taskId)
    return updated ? publicTask(updated) : outcome
  }

  #arm(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    if (!this.#started || this.#closed) return
    const now = this.#now().getTime()
    const next = this.#tasks.filter(task => task.enabled && task.nextRunAt).map(task => Date.parse(task.nextRunAt!))
    if (!next.length) return
    const soonest = Math.min(...next)
    // Overdue dues that stayed deferred on a busy Workspace must not spin every 10ms.
    const delay = soonest <= now && this.#directoryDeferRetryMs > 0
      ? this.#directoryDeferRetryMs
      : Math.max(10, Math.min(60_000, soonest - now))
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.tick().catch(error => console.error("Schedule tick failed", message(error))).finally(() => this.#arm()) }, delay)
    this.#timer.unref()
  }

  /** Public for deterministic clock tests; the daemon normally drives this with its own timer. */
  async tick(): Promise<void> {
    if (this.#closed) return
    // Overlapping callers wait for the active pass instead of resolving against stale state.
    if (this.#tickPass) {
      await this.#tickPass
      return
    }
    let finish!: () => void
    this.#tickPass = new Promise<void>(resolve => { finish = resolve })
    this.#ticking = true
    try {
      const observedAt = this.#now()
      // Snapshot due IDs up front. Directory conflict guards need each prior claim to settle
      // before the next sibling is considered; freeze grace against this observation clock so
      // serial authorize/create/submit latency cannot mark later siblings as missed.
      // Busy Workspaces defer (keep nextRunAt); `start()` + journal reconcile re-arms later.
      // Do not hold the pass waiting on ACP turns — that would block unrelated dues past grace.
      const due = this.#tasks
        .filter(task => task.enabled && task.nextRunAt && Date.parse(task.nextRunAt) <= observedAt.getTime())
        .map(task => ({ id: task.id, scheduledFor: task.nextRunAt! }))
      let claimed = 0
      let deferred = 0
      for (const { id, scheduledFor } of due) {
        const result = await this.#track(this.#run(id, undefined, scheduledFor, undefined, observedAt))
          .catch(error => {
            console.error("Scheduled task dispatch failed", message(error))
            return undefined
          })
        if (result) claimed += 1
        else if (this.#tasks.find(task => task.id === id)?.nextRunAt === scheduledFor) deferred += 1
      }
      // Any remaining deferred dues need backoff, even if this pass also claimed other work.
      if (deferred > 0) {
        this.#directoryDeferRetryMs = Math.min(
          DIRECTORY_DEFER_RETRY_MAX_MS,
          Math.max(DIRECTORY_DEFER_RETRY_MIN_MS, this.#directoryDeferRetryMs * 2 || DIRECTORY_DEFER_RETRY_MIN_MS),
        )
      } else if (claimed > 0) {
        this.#directoryDeferRetryMs = 0
      }
    } finally {
      this.#ticking = false
      this.#tickPass = undefined
      finish()
      if (this.#started && !this.#closed) this.#arm()
    }
  }

  async #sessionPresence(sessionId: string): Promise<"missing" | "archived" | "present" | "unknown"> {
    try {
      const session = (await this.#dependencies.agents.journal.list()).find(session => session.id === sessionId)
      if (!session) return "missing"
      return session.archiveState === "archived" ? "archived" : "present"
    } catch { return "unknown" }
  }

  #release(run: StoredRun, reason: "missing" | "archived"): void {
    if (run.state !== "running") return
    run.state = "interrupted"
    run.finishedAt = run.finishedAt ?? this.#now().toISOString()
    run.error = reason === "archived" ? "Scheduled Session was archived" : "Scheduled Session is no longer available"
  }

  /** True when this run's input or turn should still count as scheduled overlap. */
  #pendingWork(run: StoredRun, snapshot: AgentSnapshot): boolean {
    if (!run.inputId) return run.state === "interrupted" && (snapshot.inputs.some(input => pendingInput(input.state)) || snapshot.turns.some(turn => activeTurn(turn.state)))
    const input = snapshot.inputs.find(input => input.id === run.inputId)
    if (input && pendingInput(input.state)) return true
    return snapshot.turns.some(turn => (turn.initialInputId === run.inputId || turn.id === input?.turnId || turn.id === input?.requestedTurnId) && activeTurn(turn.state))
  }

  async #activity(run: StoredRun): Promise<"blocking" | "anchor" | "idle" | "missing"> {
    const sessionId = run.sessionId
    if (!sessionId) return "idle"
    let snapshot: AgentSnapshot
    try { snapshot = await this.#dependencies.agents.journal.read(sessionId) }
    catch {
      const presence = await this.#sessionPresence(sessionId)
      if (presence === "missing") return "missing"
      if (presence === "archived") return "anchor"
      return "blocking"
    }
    if (!this.#pendingWork(run, snapshot)) return "idle"
    return snapshot.session.archiveState === "archived" ? "anchor" : "blocking"
  }

  async #overlap(task: StoredTask): Promise<{ blocking?: StoredRun; retained: StoredRun[] }> {
    let blocking: StoredRun | undefined
    const retained: StoredRun[] = []
    for (const run of task.runs) {
      if (!runMatchesTarget(task, run)) continue
      if (run.state === "claimed") { blocking ??= run; retained.push(run); continue }
      if (!run.sessionId || terminalWithoutSession(run.state)) continue
      const activity = await this.#activity(run)
      if (activity === "blocking") { blocking ??= run; retained.push(run) }
      else if (activity === "anchor") retained.push(run)
      else if (activity === "missing") this.#release(run, "missing")
    }
    return { blocking, retained }
  }

  async #retireTargetRuns(taskId: string, runs: StoredRun[], actor: AgentActor, cancelTurn: boolean): Promise<void> {
    for (const run of runs) {
      if (this.#closed || !run.sessionId || !run.inputId) continue
      let snapshot: AgentSnapshot
      try { snapshot = await this.#dependencies.agents.journal.read(run.sessionId) }
      catch { continue }
      if (snapshot.session.archiveState !== "active") continue
      const input = snapshot.inputs.find(item => item.id === run.inputId)
      if (input?.state === "pending") {
        await this.#dependencies.agents.handle("_deskfleet/input/withdraw", {
          sessionId: run.sessionId, inputId: run.inputId, operationId: randomUUID(),
        }, actor).catch(() => {})
      }
      if (cancelTurn) {
        const turn = snapshot.turns.find(item =>
          (item.id === input?.turnId || item.id === input?.requestedTurnId || item.initialInputId === run.inputId) && activeTurn(item.state))
        if (turn) {
          await this.#dependencies.agents.handle("_deskfleet/turn/cancel", {
            sessionId: run.sessionId, turnId: turn.id, operationId: randomUUID(), requireUnshared: true,
          }, actor).catch(() => {})
        }
      }
      await this.#reconcile(taskId, run.id)
    }
  }

  /**
   * Sibling directory schedules that already claimed this Workspace but have not
   * published a busy Session yet. Running/idle Sessions are covered by
   * `findBusyDirectoryConflicts`; previous-target claims must not block.
   */
  #siblingDirectoryConflict(tasks: StoredTask[], task: StoredTask): Error | undefined {
    if (task.target.kind !== "new" || task.target.context !== "directory") return undefined
    const holders: string[] = []
    for (const other of tasks) {
      if (other.id === task.id || other.workspaceId !== task.workspaceId) continue
      if (other.target.kind !== "new" || other.target.context !== "directory") continue
      for (const run of other.runs) {
        if (run.state !== "claimed" || !runMatchesTarget(other, run)) continue
        holders.push(run.sessionId ?? `schedule ${other.id}`)
      }
    }
    if (!holders.length) return undefined
    return directoryConflictError(task.workspaceId, holders.join(", "))
  }

  async #directoryConflict(tasks: StoredTask[], task: StoredTask): Promise<Error | undefined> {
    if (task.target.kind !== "new" || task.target.context !== "directory") return undefined
    const sibling = this.#siblingDirectoryConflict(tasks, task)
    if (sibling) return sibling
    const busy = await findBusyDirectoryConflicts(this.#dependencies.agents, task.workspaceId)
    if (!busy.length) return undefined
    return directoryConflictError(task.workspaceId, busy.join(", "))
  }

  async #skipClaimedRun(taskId: string, run: StoredRun, error: Error): Promise<ScheduleRun> {
    run.state = "skipped"
    run.finishedAt = this.#now().toISOString()
    run.error = message(error)
    await this.#updateRun(taskId, run, "run_skipped")
    return publicRun(run)
  }

  /**
   * Mark a claimed-but-undispatched automatic run skipped and restore its due `nextRunAt`
   * so a later tick can retry after a late directory reservation race. Emits `run_skipped`
   * so follow-up does not keep a ghost `run_started` without a terminal event.
   */
  #rewindAutomaticDirectoryClaim(taskId: string, run: StoredRun, scheduledFor: string, error: Error): Promise<undefined> {
    return this.#serial(async () => {
      const tasks = structuredClone(this.#tasks)
      const pendingEvents = [...this.#pendingEvents]
      const task = tasks.find(item => item.id === taskId)
      const index = task?.runs.findIndex(item => item.id === run.id) ?? -1
      if (!task || index < 0) return undefined
      run.state = "skipped"
      run.finishedAt = this.#now().toISOString()
      run.error = message(error)
      task.runs[index] = { ...run }
      task.nextRunAt = scheduledFor
      task.deferredHold = scheduledFor
      if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) {
        pendingEvents.push(this.#runEvent("run_skipped", task, run))
      }
      this.#directoryDeferRetryMs = Math.min(
        DIRECTORY_DEFER_RETRY_MAX_MS,
        Math.max(DIRECTORY_DEFER_RETRY_MIN_MS, this.#directoryDeferRetryMs * 2 || DIRECTORY_DEFER_RETRY_MIN_MS),
      )
      await this.#save(tasks, this.#receipts, pendingEvents)
      return undefined
    })
  }

  async #run(
    id: unknown,
    manualActor?: AgentActor,
    scheduledFor?: string,
    operationId?: string,
    /** When set by `tick()`, misfire grace is judged against this observation clock. */
    observedAt?: Date,
  ): Promise<ScheduleRun | undefined> {
    const claimed = await this.#serial(async () => {
      if (this.#closed) throw new Error("Scheduler is stopping")
      if (operationId && manualActor) {
        const paramsHash = hashParams("scheduleRun", { scheduleId: id })
        const existing = this.#checkReceipt(operationId, "scheduleRun", manualActor, paramsHash)
        if (existing) return { existing: structuredClone(existing.result) as ScheduleRun }
      }
      const tasks = structuredClone(this.#tasks)
      const receipts = structuredClone(this.#receipts)
      const pendingEvents = [...this.#pendingEvents]
      const task = this.#find(tasks, id)
      // Competing ticks may observe the same deadline; only its first claim wins.
      if (scheduledFor && (!task.enabled || task.nextRunAt !== scheduledFor)) return undefined
      const clock = this.#now()
      const now = clock.toISOString()
      const dueFor = scheduledFor ?? now
      const graceClock = observedAt ?? clock
      const { blocking, retained } = await this.#overlap(task)
      const conflict = blocking ? undefined : await this.#directoryConflict(tasks, task)
      // Defer automatic dues on a busy Workspace before misfire can consume them.
      if (conflict && scheduledFor) {
        if (!directoryHoldActive(task, scheduledFor)) {
          task.deferredHold = scheduledFor
          await this.#save(tasks, receipts, pendingEvents, { publicChanged: false })
        }
        return undefined
      }
      // Automatic ticks past the grace window record a missed occurrence instead of bursting late work.
      // A deadline already held for a busy directory Workspace stays eligible until it can run.
      if (
        scheduledFor
        && !directoryHoldActive(task, scheduledFor)
        && isMissedScheduleDeadline(Date.parse(scheduledFor), graceClock.getTime(), this.#misfireGraceMs())
      ) {
        delete task.deferredHold
        await this.#recordMissedDeadline(task, scheduledFor, now, pendingEvents)
        await this.#save(tasks, receipts, pendingEvents)
        const missed = task.runs[0]!
        return { task: structuredClone(task), run: { ...missed } }
      }
      const skipReason = blocking
        ? "The previous scheduled input is still active"
        : conflict?.message
      const run: StoredRun = {
        id: randomUUID(), createOperationId: randomUUID(), inputOperationId: randomUUID(),
        ownerUserId: task.actor.userId!, ...(manualActor ? { manualRunByUserId: manualActor.userId! } : {}),
        scheduleVersion: task.version ?? 1,
        notifyOn: task.notifyOn,
        state: skipReason ? "skipped" : "claimed",
        scheduledFor: dueFor, startedAt: now,
        ...(skipReason ? { finishedAt: now, error: skipReason } : {}),
      }
      // Preserve the private report outbox across history rotation. Bound a
      // prolonged outage independently of the normal 50-run history.
      this.#rotateRuns(task, run, retained)
      // Manual conflict skips must not drop an automatic directory hold on the same nextRunAt.
      if (!(skipReason && !scheduledFor && directoryHoldActive(task))) {
        delete task.deferredHold
      }
      if (scheduledFor) task.nextRunAt = nextScheduleTime(task.trigger, this.#now())
      if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) {
        pendingEvents.push(this.#runEvent(skipReason ? "run_skipped" : "run_started", task, run))
      }
      if (operationId && manualActor) {
        receipts.push({
          operationId, method: "scheduleRun", actorUserId: manualActor.userId!,
          paramsHash: hashParams("scheduleRun", { scheduleId: id }), scheduleId: task.id,
          status: "completed", result: publicRun(run), createdAt: now,
        })
      }
      await this.#save(tasks, receipts, pendingEvents)
      return { task: structuredClone(task), run: { ...run }, scheduledFor }
    })
    if (!claimed) return undefined
    if ("existing" in claimed) return claimed.existing
    const { task, run, scheduledFor: claimedFor } = claimed
    if (run.state === "skipped") return publicRun(run)
    try {
      const actor = await this.#dependencies.authorize(manualActor ?? task.actor)
      if (this.#closed) throw new Error("Scheduler stopped before dispatch")
      await this.#validateTarget(task)
      if (task.target.kind === "existing") {
        const sessionId = task.target.sessionId
        if (task.yolo) {
          await this.#dependencies.agents.handle("_deskfleet/session/yolo", { sessionId, operationId: randomUUID(), enabled: true }, actor)
        }
        // Persist the Session ID before submit so a lost response can still recover the receipt.
        run.sessionId = sessionId
        if (this.#closed) throw new Error("Scheduler stopped before input submission")
        const receipt = await this.#dependencies.agents.handle("_deskfleet/input/submit", {
          sessionId, operationId: run.inputOperationId, delivery: "backlog",
          content: [{ type: "text", text: task.subscription ? task.prompt + "\n\n" + reportInstructions : task.prompt }],
        }, actor) as AgentReceipt
        run.inputId = receipt.inputId
        run.state = "running"
        await this.#updateRun(task.id, run, "run_started")
      } else {
        const target = task.target
        if (target.context === "directory") {
          // Share MCP's admission table so in-flight schedule and tool creates cannot both claim the Workspace.
          try {
            await withDispatchReservation(
              this.#dependencies.agents as Parameters<typeof withDispatchReservation>[0],
              run.inputOperationId,
              { createId: run.createOperationId, directoryWorkspace: task.workspaceId },
              {},
              async () => {
                const snapshot = await this.#dependencies.agents.handle("_deskfleet/session/create", {
                  workspaceId: task.workspaceId, operationId: run.createOperationId, title: task.title, provider: target.provider,
                  context: "directory", ...target.configuration, yolo: task.yolo === true,
                }, actor) as AgentSnapshot
                run.sessionId = snapshot.session.id
                await this.#updateRun(task.id, run)
                if (snapshot.session.lifecycle !== "ready") throw new Error(snapshot.session.error ?? "Scheduled Session provisioning failed")
                if (this.#closed) throw new Error("Scheduler stopped before input submission")
                const receipt = await this.#dependencies.agents.handle("_deskfleet/input/submit", {
                  sessionId: snapshot.session.id, operationId: run.inputOperationId, delivery: "backlog",
                  content: [{ type: "text", text: task.subscription ? task.prompt + "\n\n" + reportInstructions : task.prompt }],
                }, actor) as AgentReceipt
                run.inputId = receipt.inputId
                run.state = "running"
                await this.#updateRun(task.id, run, "run_started")
              },
            )
          } catch (error) {
            if (isDirectoryConflictError(error) && !run.inputId) {
              if (claimedFor) return await this.#rewindAutomaticDirectoryClaim(task.id, run, claimedFor, error as Error)
              return await this.#skipClaimedRun(task.id, run, error as Error)
            }
            throw error
          }
        } else {
          // Pass explicit yolo boolean so manual/legacy schedules never inherit interactive auto-approval defaults.
          const snapshot = await this.#dependencies.agents.handle("_deskfleet/session/create", {
            workspaceId: task.workspaceId, operationId: run.createOperationId, title: task.title, provider: target.provider,
            ...(target.baseBranch && { baseBranch: target.baseBranch }),
            context: target.context, ...target.configuration, yolo: task.yolo === true,
          }, actor) as AgentSnapshot
          run.sessionId = snapshot.session.id
          await this.#updateRun(task.id, run)
          if (snapshot.session.lifecycle !== "ready") throw new Error(snapshot.session.error ?? "Scheduled Session provisioning failed")
          if (this.#closed) throw new Error("Scheduler stopped before input submission")
          const receipt = await this.#dependencies.agents.handle("_deskfleet/input/submit", {
            sessionId: snapshot.session.id, operationId: run.inputOperationId, delivery: "backlog",
            content: [{ type: "text", text: task.subscription ? task.prompt + "\n\n" + reportInstructions : task.prompt }],
          }, actor) as AgentReceipt
          run.inputId = receipt.inputId
          run.state = "running"
          await this.#updateRun(task.id, run, "run_started")
        }
      }
      await this.#reconcile(task.id, run.id)
      const saved = this.#tasks.find(value => value.id === task.id)?.runs.find(value => value.id === run.id)
      return publicRun(saved ?? run)
    } catch (error) {
      if (isDirectoryConflictError(error) && !run.inputId) {
        if (claimedFor) return await this.#rewindAutomaticDirectoryClaim(task.id, run, claimedFor, error as Error)
        return await this.#skipClaimedRun(task.id, run, error as Error)
      }
      let failure: "failed" | "interrupted" = "failed"
      if (run.sessionId && !run.inputId) {
        try {
          const command = await this.#dependencies.agents.journal.command(run.inputOperationId)
          const receipt = command?.result as AgentReceipt | undefined
          if (receipt?.inputId && receipt.sessionId === run.sessionId) {
            run.inputId = receipt.inputId; run.state = "running"
            await this.#updateRun(task.id, run, "run_started")
            await this.#reconcile(task.id, run.id)
            const saved = this.#tasks.find(value => value.id === task.id)?.runs.find(value => value.id === run.id)
            return publicRun(saved ?? run)
          }
          if (command?.status === "accepted" || command?.status === "uncertain") failure = "interrupted"
        } catch { failure = "interrupted" }
      }
      run.state = failure; run.finishedAt = this.#now().toISOString(); run.error = message(error)
      await this.#updateRun(task.id, run, "run_finished")
      return publicRun(run)
    }
  }

  #updateRun(taskId: string, run: StoredRun, emitKind?: "run_started" | "run_finished" | "run_skipped"): Promise<void> {
    return this.#serial(async () => {
      const tasks = structuredClone(this.#tasks)
      const pendingEvents = [...this.#pendingEvents]
      const task = tasks.find(task => task.id === taskId)
      const index = task?.runs.findIndex(value => value.id === run.id) ?? -1
      if (!task || index < 0) return
      task.runs[index] = { ...run }
      if (emitKind && this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) pendingEvents.push(this.#runEvent(emitKind, task, run))
      await this.#save(tasks, this.#receipts, pendingEvents)
    })
  }

  #event(event: AgentEvent): void {
    if (this.#closed || !["input", "turn", "run", "session"].includes(event.kind)) return
    for (const task of this.#tasks) for (const run of task.runs) {
      if (run.sessionId !== event.sessionId || !run.inputId) continue
      if (["running", "failed", "interrupted"].includes(run.state)) {
        void this.#track(this.#reconcile(task.id, run.id)).catch(error => console.error("Schedule result update failed", message(error)))
      } else if (
        run.state === "completed" && shouldArchiveCompleted(task) && !run.reportOnly && !run.autoArchived
        && !this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)
      ) {
        // Retry after a delayed follow-up or dirty worktree clears.
        void this.#track(this.#maybeArchiveCompletedRun(task.id, run.id)).catch(error =>
          console.error("Scheduled Session auto-archive failed", message(error)))
      }
    }
  }

  #reconcile(taskId: string, runId: string): Promise<void> {
    return this.#serial(async () => {
      const tasks = structuredClone(this.#tasks)
      const pendingEvents = [...this.#pendingEvents]
      const task = tasks.find(item => item.id === taskId)
      const run = task?.runs.find(run => run.id === runId)
      if (!task || !run || !["running", "failed", "interrupted"].includes(run.state) || !run.sessionId || !run.inputId) return
      const previous = JSON.stringify(run)
      const previousState = run.state
      const previousTurnId = run.turnId
      let snapshot: AgentSnapshot
      try { snapshot = await this.#dependencies.agents.journal.read(run.sessionId) }
      catch {
        const presence = await this.#sessionPresence(run.sessionId)
        if (presence !== "missing" && presence !== "archived") return
        this.#release(run, presence)
        if (JSON.stringify(run) === previous) return
        if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) pendingEvents.push(this.#runEvent("run_finished", task, run))
        await this.#save(tasks, this.#receipts, pendingEvents)
        return
      }
      const input = snapshot.inputs.find(input => input.id === run.inputId)
      const turn = snapshot.turns.find(turn => turn.id === input?.turnId)
        ?? snapshot.turns.find(turn => turn.id === input?.requestedTurnId)
        ?? snapshot.turns.findLast(turn => turn.initialInputId === run.inputId)
      if (turn) run.turnId = turn.id
      else delete run.turnId
      if (turn && activeTurn(turn.state)) {
        run.state = "running"; run.error = undefined; run.finishedAt = undefined
      } else if (turn) {
        run.state = turn.state === "completed" ? "completed" : turn.state === "interrupted" ? "interrupted" : "failed"
        run.error = turn.error ?? (turn.state === "cancelled" ? "Scheduled turn was cancelled" : undefined)
      } else if (input && ["failed", "withdrawn", "uncertain"].includes(input.state)) {
        run.state = input.state === "uncertain" ? "interrupted" : "failed"
        run.error = input.error ?? `Scheduled input is ${input.state}`
      } else if (snapshot.session.archiveState !== "active") {
        run.state = "interrupted"; run.error = "Scheduled Session was archived"
      } else if (input?.state === "pending") {
        const providerRun = snapshot.runs.at(-1)
        if (providerRun && (providerRun.state === "failed" || providerRun.state === "interrupted")) {
          run.state = providerRun.state; run.error = providerRun.error ?? "The Agent could not run the scheduled input"
        } else { run.state = "running"; run.error = undefined; run.finishedAt = undefined }
      } else return
      if (run.state === "running" || previousTurnId !== run.turnId) {
        delete run.reportDelivery
        delete run.pendingReport
        delete run.outcome
        delete run.finishedAt
      }
      if (run.state !== "running") run.finishedAt = turn?.endedAt ?? run.finishedAt ?? this.#now().toISOString()
      if (JSON.stringify(run) === previous) return
      if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId) && run.state !== "running" && previousState !== run.state) {
        pendingEvents.push(this.#runEvent("run_finished", task, run))
      }
      // A finished directory Session can free deferred siblings; drop defer backoff so #arm retries promptly.
      if (run.state !== "running" && previousState === "running") this.#directoryDeferRetryMs = 0
      await this.#save(tasks, this.#receipts, pendingEvents)
      if (run.state === "completed") {
        void this.#track(this.#maybeArchiveCompletedRun(taskId, runId)).catch(error =>
          console.error("Scheduled Session auto-archive failed", message(error)))
      }
    })
  }

  /**
   * Archive a completed new-Session run after any hosted report settles and the
   * worktree is clean (directory Sessions have no generated checkout to protect).
   */
  async #maybeArchiveCompletedRun(taskId: string, runId: string): Promise<void> {
    if (this.#closed) return
    const task = this.#tasks.find(item => item.id === taskId)
    const run = task?.runs.find(item => item.id === runId)
    if (!task || !run || run.autoArchived || !shouldArchiveCompleted(task) || run.state !== "completed" || !run.sessionId || !run.finishedAt) return
    // Private Super Agent follow-up reads Session evidence after completion; keep it active while subscribed.
    if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) return
    if (task.subscription) {
      if (!run.reportDelivery || run.reportDelivery === "pending") return
    }
    let snapshot: AgentSnapshot
    try { snapshot = await this.#dependencies.agents.journal.read(run.sessionId) }
    catch { return }
    if (snapshot.session.archiveState !== "active") {
      // Session already archived (including by a prior auto-archive before this flag existed).
      await this.#markAutoArchived(taskId, runId)
      return
    }
    if (!["ready", "provision_failed"].includes(snapshot.session.lifecycle)) return
    // Any later follow-up on this Session must block archive, not only the scheduled turn.
    if (snapshot.inputs.some(item => pendingInput(item.state))) return
    if (snapshot.turns.some(item => activeTurn(item.state))) return
    if (task.target.kind === "new" && task.target.context === "worktree") {
      const preferences = await this.#dependencies.catalog.sessionWorktreePreferences(run.sessionId)
      const inspection = await this.#dependencies.catalog.inspectSessionWorktreeCleanup(
        run.sessionId, preferences.cleanup.keepLocalChanges)
      if (!inspection?.hasCheckouts || inspection.protected) return
    }
    const actor = await this.#dependencies.authorize(task.actor)
    if (this.#closed) return
    // Recheck after awaits: a Super Agent subscriber may have attached meanwhile.
    if (this.#subscribed(task.id, run.ownerUserId ?? task.actor.userId)) return
    await this.#dependencies.agents.handle("_deskfleet/session/archive", {
      sessionId: run.sessionId, operationId: randomUUID(),
    }, actor)
    await this.#markAutoArchived(taskId, runId)
  }

  #markAutoArchived(taskId: string, runId: string): Promise<void> {
    return this.#serial(async () => {
      const tasks = structuredClone(this.#tasks)
      const run = tasks.find(item => item.id === taskId)?.runs.find(item => item.id === runId)
      if (!run || run.autoArchived) return
      run.autoArchived = true
      await this.#save(tasks, this.#receipts, this.#pendingEvents)
    })
  }

  async close(): Promise<void> {
    this.#closed = true; this.#started = false; clearTimeout(this.#timer); this.#unsubscribe?.()
    await Promise.allSettled([...this.#pending])
    await this.#queue.catch(() => {})
  }
}
