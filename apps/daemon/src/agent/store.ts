import { randomUUID } from "node:crypto"
import { formatErrorMessage } from "@deskfleet/protocol/error-message"
import { isSubagentNotification } from "@deskfleet/protocol/agent-session-scope"
import { compactCommandEvent, compactCommandResult } from "@deskfleet/protocol/agent-command-results"
import { AgentLiveState } from "./live.ts"
import { AGENT_HISTORY_MAX_EVENTS, AGENT_MESSAGE_BYTES } from "@deskfleet/protocol/agent"
import type {
  AgentActor, AgentCommand, AgentCommit, AgentEvent, AgentEventDraft,
  AgentPreview, AgentSessionContext, AgentSessionRecord, AgentSnapshot, AgentTurn, SessionOrigin,
} from "@deskfleet/protocol/agent"

export interface HistoryCursor { afterSeq: string; afterRevision: string; snapshotSeq?: string }
export interface ReceiptCursor { afterRevision: string; afterId?: string | null; through: string }
export interface ReceiptPage { commands: AgentCommand[]; nextReceipt?: ReceiptCursor }
export interface HistoryCapture extends ReceiptPage {
  /** A proven detail watermark permits a header-only update. */
  baseSeq?: string
  snapshot: AgentSnapshot
  events: AgentEvent[]
  revision: string
}

interface RuntimeQuery {
  inputId?: string
  turnId?: string
  permissionId?: string
  elicitationId?: string
  generation?: number
  includeSteering?: boolean
  includeLatestTurn?: boolean
  includeCounts?: boolean
}

export interface AgentTelemetry {
  runState: string
  busy: boolean
  activeTurnId?: string
  pendingInputCount: number
  pendingPermissionCount: number
  pendingElicitationCount: number
}

export interface AgentCleanupTurn {
  state: AgentTurn["state"]
  startedAt: string
  endedAt?: string
}

export interface AgentCleanupState {
  session: AgentSessionRecord
  busy: boolean
  latestInputCreatedAt?: string
  latestTurn?: AgentCleanupTurn
  firstUserActor?: AgentActor
}

export interface AgentPersistence {
  agentHistoryPages(cursors: string): Promise<string>
  agentHistoryCaptures(cursors: string): Promise<string>
  agentHistoryReceipts(sessionId: string, cursor: string): Promise<string>
  agentIdentity(): Promise<string>
  agentAllocateId(): Promise<string>
  agentList(): Promise<string>
  agentSyncIndex(sessionIds: string[]): Promise<string>
  agentSyncOutbox(after: string, limit: number): Promise<string>
  agentSyncAck(versions: string[]): Promise<void>
  agentSession(sessionId: string): Promise<string>
  agentRuntime(sessionId: string, options: string): Promise<string>
  agentViewerSnapshot(sessionId: string): Promise<string>
  agentTelemetry(sessionIds: string[]): Promise<string>
  agentSystemBacklogs(): Promise<string>
  agentResultCandidates(): Promise<string>
  agentResultEvidence(sessionId: string): Promise<string>
  agentPendingRequests(sessionId: string): Promise<string>
  agentSnapshot(sessionId: string): Promise<string>
  agentPromptContext(sessionId: string): Promise<string>
  agentConfigurationEvents(sessionId: string, through: string): Promise<string>
  agentSnapshots(sessionIds: string[]): Promise<string>
  agentCleanupStates(sessionIds: string[]): Promise<string>
  agentRecoveryIds(): Promise<string>
  agentHistory(sessionId: string, afterSeq: string, limit: number, pageBytes?: number, tail?: boolean): Promise<string>
  agentCommand(operationId: string): Promise<string>
  agentCommands(sessionId: string): Promise<string>
  agentCommandsSince(sessionId: string, afterRevision: string): Promise<string>
  agentAdmissionDeleted(operationId: string): Promise<boolean>
  agentCommit(transaction: string): Promise<string>
  agentCreateSession(request: string): Promise<string>
}

export const timestamp = () => new Date().toISOString()
export const errorMessage = (error: unknown): string => formatErrorMessage(error)

/** Bound SQLite parameters and the number of full snapshots crossing the native bridge at once. */
export function* sessionIdPages(ids: string[]) {
  for (let offset = 0; offset < ids.length; offset += 100) yield ids.slice(offset, offset + 100)
}

const STREAM_COMMIT_MS = 5_000
const HISTORY_READ_SIZE = 200
const MAX_ACP_BATCH_EVENTS = 128

export type JournalPriority = "high" | "normal"

interface QueueEntry {
  run: () => Promise<void>
}
interface SessionQueue {
  running: boolean
  high: QueueEntry[]
  normal: QueueEntry[]
}
interface PendingAcpUpdate {
  prepare: (current: AgentSessionRecord) => { events: AgentEventDraft[]; session?: AgentSessionRecord } | undefined
  resolve: () => void
  reject: (error: unknown) => void
}
interface PendingStream {
  preview: AgentPreview
  session: AgentSessionRecord
  timer: ReturnType<typeof setTimeout>
}

/** A turn in these states may still reach or hear from its provider. */
export const liveTurn = (turn: Pick<AgentTurn, "state">) => ["starting", "running", "cancelling"].includes(turn.state)

export function requireActiveSession(session: AgentSessionRecord): void {
  if (session.archiveState !== "active") throw new Error("Restore this Session before starting or changing its execution")
}

export class AgentSessionNotFoundError extends Error {
  readonly code = "AGENT_SESSION_NOT_FOUND"
  constructor(message = "Agent Session was not found") {
    super(message)
    this.name = "AgentSessionNotFoundError"
  }
}

/** The journal's queue orders commits, never the lifetime of an ACP request. */
export class AgentJournal {
  readonly live = new AgentLiveState()
  readonly native: AgentPersistence
  readonly #queues = new Map<string, SessionQueue>()
  readonly #acpBatches = new Map<string, PendingAcpUpdate[]>()
  readonly #listeners = new Set<(event: AgentEvent) => void>()
  readonly #receiptListeners = new Set<(sessionId: string) => void>()
  readonly #previewListeners = new Set<(preview: AgentPreview) => void>()
  readonly #streams = new Map<string, PendingStream>()
  identity!: { originId: string; machineId: string }

  constructor(native: AgentPersistence) { this.native = native }
  async init(): Promise<void> { this.identity = JSON.parse(await this.native.agentIdentity()) }
  actor(): AgentActor {
    return { kind: "local_token", sourceMachine: { originId: this.identity.originId, id: this.identity.machineId } }
  }
  id(): Promise<string> { return this.native.agentAllocateId() }
  async list(): Promise<AgentSessionRecord[]> { return JSON.parse(await this.native.agentList()) }
  async session(id: string): Promise<AgentSessionRecord> {
    const session = JSON.parse(await this.native.agentSession(id)) as AgentSessionRecord | null
    if (!session) throw new AgentSessionNotFoundError()
    return session
  }
  /** Working set only. Never expose this as a complete conversation. */
  runtime(id: string, options: RuntimeQuery & { includeCounts: true }): Promise<AgentSnapshot & { turnCount: number; consumedTurnCount: number }>
  runtime(id: string, options?: RuntimeQuery): Promise<AgentSnapshot & { provisioningHasInput?: boolean }>
  async runtime(id: string, options: RuntimeQuery = {}): Promise<AgentSnapshot> {
    const snapshot = JSON.parse(await this.native.agentRuntime(id, JSON.stringify(options)))
    if (!snapshot) throw new AgentSessionNotFoundError()
    return snapshot
  }
  async viewerSnapshot(id: string): Promise<AgentSnapshot> {
    const snapshot = JSON.parse(await this.native.agentViewerSnapshot(id))
    if (!snapshot) throw new AgentSessionNotFoundError()
    return snapshot
  }
  async telemetry(ids: string[]): Promise<Record<string, AgentTelemetry>> {
    return JSON.parse(await this.native.agentTelemetry(ids))
  }
  async systemBacklogs(): Promise<AgentSessionRecord[]> { return JSON.parse(await this.native.agentSystemBacklogs()) }
  async resultCandidates(): Promise<string[]> { return JSON.parse(await this.native.agentResultCandidates()) }
  async resultEvidence(id: string): Promise<AgentSnapshot | null> { return JSON.parse(await this.native.agentResultEvidence(id)) }
  async pendingRequests(id: string): Promise<Pick<AgentSnapshot, "session" | "permissions" | "elicitations">> {
    const pending = JSON.parse(await this.native.agentPendingRequests(id))
    if (!pending) throw new AgentSessionNotFoundError()
    const [session, permissions, elicitations] = pending
    return { session, permissions, elicitations }
  }
  async promptContext(id: string): Promise<{ adhd: boolean; hasTask: boolean }> {
    const [adhd, hasTask] = JSON.parse(await this.native.agentPromptContext(id))
    return { adhd, hasTask }
  }
  async configurationEvents(id: string, through: string): Promise<AgentEvent[]> {
    return JSON.parse(await this.native.agentConfigurationEvents(id, through))
  }
  async read(id: string): Promise<AgentSnapshot> {
    const snapshot = JSON.parse(await this.native.agentSnapshot(id)) as AgentSnapshot | null
    if (!snapshot) throw new AgentSessionNotFoundError()
    return snapshot
  }
  async readMany(ids: string[]): Promise<AgentSnapshot[]> {
    return JSON.parse(await this.native.agentSnapshots(ids))
  }
  async cleanupStates(ids: string[]): Promise<AgentCleanupState[]> {
    return JSON.parse(await this.native.agentCleanupStates(ids))
  }
  async recoveryIds(): Promise<string[]> { return JSON.parse(await this.native.agentRecoveryIds()) }
  async command(operationId: string): Promise<AgentCommand | null> {
    const command = JSON.parse(await this.native.agentCommand(operationId)) as AgentCommand | null
    return command && compactCommandResult(command)
  }
  async commands(sessionId: string): Promise<AgentCommand[]> {
    return (JSON.parse(await this.native.agentCommands(sessionId)) as AgentCommand[]).map(compactCommandResult)
  }
  async historyPages(cursors: Record<string, string>): Promise<Record<string, AgentEvent[]>> {
    const pages = JSON.parse(await this.native.agentHistoryPages(JSON.stringify(cursors))) as Record<string, AgentEvent[]>
    for (const id of Object.keys(pages)) pages[id] = pages[id]!.map(compactCommandEvent)
    return pages
  }
  async historyReceipts(id: string, cursor: ReceiptCursor): Promise<ReceiptPage> {
    const page = JSON.parse(await this.native.agentHistoryReceipts(id, JSON.stringify(cursor))) as ReceiptPage
    return { ...page, commands: page.commands.map(compactCommandResult) }
  }
  async historyCaptures(cursors: Record<string, HistoryCursor>): Promise<HistoryCapture[]> {
    const captures = JSON.parse(await this.native.agentHistoryCaptures(JSON.stringify(cursors))) as HistoryCapture[]
    return captures.map(capture => ({ ...capture, events: capture.events.map(compactCommandEvent),
      commands: capture.commands.map(compactCommandResult) }))
  }
  async commandsSince(sessionId: string, afterRevision: string): Promise<{ commands: AgentCommand[]; revision: string }> {
    const changes = JSON.parse(await this.native.agentCommandsSince(sessionId, afterRevision)) as { commands: AgentCommand[]; revision: string }
    return { ...changes, commands: changes.commands.map(compactCommandResult) }
  }
  /** Publish receipt changes so synchronization observes outcomes after domain events. */
  async saveCommand(command: AgentCommand): Promise<void> {
    if (!command.sessionId) { await this.commit(undefined, { command }); return }
    const sessionId = command.sessionId
    await this.serial(sessionId, async () => {
      const session = JSON.parse(await this.native.agentSession(sessionId)) as AgentSessionRecord | null
      await this.commit(session ?? undefined, {
        command,
        ...(session ? { events: [this.event(sessionId, "command", command, { commandId: command.id })] } : {}),
      })
    }, { priority: "high" })
  }
  /** Records a command's result once its effects are committed. */
  complete(command: AgentCommand, result: unknown): Promise<void> {
    return this.saveCommand({ ...command, status: "completed", result, completedAt: timestamp() })
  }
  async history(id: string, afterSeq: string, limit = 100, pageBytes = AGENT_MESSAGE_BYTES, tail = false): Promise<AgentEvent[]> {
    const size = Math.max(1, Math.min(limit, AGENT_HISTORY_MAX_EVENTS))
    if (tail || pageBytes < AGENT_MESSAGE_BYTES) {
      const json = await this.native.agentHistory(id, afterSeq, size, Math.min(pageBytes, AGENT_MESSAGE_BYTES), tail)
      return (JSON.parse(json) as AgentEvent[]).map(compactCommandEvent)
    }
    const events: AgentEvent[] = []
    let cursor = afterSeq
    let bytes = 0
    while (events.length < size) {
      const readSize = Math.min(HISTORY_READ_SIZE, size - events.length)
      const json = await this.native.agentHistory(id, cursor, readSize)
      const page = JSON.parse(json) as AgentEvent[]
      events.push(...page)
      if (page.length < readSize || events.length === size) break
      // Stop reading more rows once there is enough history for a wire page.
      bytes += Buffer.byteLength(json)
      if (bytes >= Math.min(pageBytes, AGENT_MESSAGE_BYTES)) break
      cursor = page.at(-1)!.seq
    }
    return events.map(compactCommandEvent)
  }
  serial<T>(id: string, action: () => Promise<T>, options: { flushStreaming?: boolean; priority?: JournalPriority } = {}): Promise<T> {
    const priority = options.priority ?? "normal"
    if (priority === "normal") this.#acpBatches.delete(id)
    return this.#enqueue(id, priority, async () => {
      if (options.flushStreaming !== false) await this.#flushStream(id)
      return action()
    })
  }
  /** Coalesce consecutive background ACP updates (and any buffered text stream) into one transaction. */
  appendAcp(
    id: string,
    prepare: (current: AgentSessionRecord) => { events: AgentEventDraft[]; session?: AgentSessionRecord } | undefined,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const open = this.#acpBatches.get(id)
      if (open && open.length < MAX_ACP_BATCH_EVENTS) {
        open.push({ prepare, resolve, reject })
        return
      }
      const batch: PendingAcpUpdate[] = [{ prepare, resolve, reject }]
      this.#acpBatches.set(id, batch)
      void this.#enqueue(id, "normal", () => this.#commitAcpBatch(id, batch))
    })
  }
  #enqueue<T>(id: string, priority: JournalPriority, action: () => Promise<T>): Promise<T> {
    let queue = this.#queues.get(id)
    if (!queue) {
      queue = { running: false, high: [], normal: [] }
      this.#queues.set(id, queue)
    }
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        run: async () => {
          try { resolve(await action()) }
          catch (error) { reject(error) }
        },
      }
      if (priority === "high") queue.high.push(entry)
      else queue.normal.push(entry)
      if (!queue.running) void this.#drainQueue(id, queue)
    })
  }
  async #drainQueue(id: string, queue: SessionQueue): Promise<void> {
    queue.running = true
    try {
      while (queue.high.length || queue.normal.length) {
        const next = queue.high.shift() ?? queue.normal.shift()!
        await next.run()
      }
    } finally {
      queue.running = false
      if (!queue.high.length && !queue.normal.length && this.#queues.get(id) === queue) {
        this.#queues.delete(id)
      }
    }
  }
  async #commitAcpBatch(id: string, batch: PendingAcpUpdate[]): Promise<void> {
    if (this.#acpBatches.get(id) === batch) this.#acpBatches.delete(id)
    try {
      const pendingStream = this.#streams.get(id)
      const baseSession = pendingStream?.session ?? await this.session(id)
      let currentSession = baseSession
      let sessionChanged = false
      const batchEvents: AgentEventDraft[] = []
      for (const item of batch) {
        const prepared = item.prepare(currentSession)
        if (!prepared) continue
        if (prepared.session) {
          currentSession = prepared.session
          sessionChanged = true
        }
        batchEvents.push(...prepared.events)
      }
      if (batchEvents.length > 0) {
        if (pendingStream) clearTimeout(pendingStream.timer)
        const events = pendingStream ? [...pendingStream.preview.events, ...batchEvents] : batchEvents
        await this.commit(baseSession, { ...(sessionChanged ? { session: currentSession } : {}), events })
        if (pendingStream) this.#streams.delete(id)
      }
      for (const item of batch) item.resolve()
    } catch (error) {
      for (const item of batch) item.reject(error)
    }
  }
  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
  /** Committed receipts without events include Session creation and repeated read marks. */
  onReceipt(listener: (sessionId: string) => void): () => void {
    this.#receiptListeners.add(listener)
    return () => this.#receiptListeners.delete(listener)
  }
  #notifyReceipt(sessionId: string): void {
    for (const listener of this.#receiptListeners) listener(sessionId)
  }
  onPreview(listener: (preview: AgentPreview) => void): () => void {
    this.#previewListeners.add(listener)
    return () => this.#previewListeners.delete(listener)
  }
  preview(id: string): AgentPreview | undefined {
    const preview = this.#streams.get(id)?.preview
    return preview && { ...preview, events: preview.events.slice() }
  }
  /** Display text immediately, then persist it at most five seconds after the first chunk. */
  stream(event: AgentEventDraft, failed: (error: unknown) => void): Promise<void> {
    return this.serial(event.sessionId, async () => {
      let pending = this.#streams.get(event.sessionId)
      if (!pending) {
        const session = await this.session(event.sessionId)
        const timer = setTimeout(() => {
          void this.serial(event.sessionId, async () => {}).catch(failed)
        }, STREAM_COMMIT_MS)
        timer.unref()
        pending = {
          session, timer,
          preview: { sessionId: event.sessionId, streamId: randomUUID(), baseSeq: session.lastEventSeq, offset: 0, events: [] },
        }
        this.#streams.set(event.sessionId, pending)
      }
      const offset = pending.preview.events.length
      pending.preview.events.push(event)
      const preview = { ...pending.preview, offset, events: [event] }
      for (const listener of this.#previewListeners) listener(preview)
    }, { flushStreaming: false })
  }
  async #flushStream(id: string): Promise<void> {
    const pending = this.#streams.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    // Keep the tail available until persistence succeeds. A failed write must
    // not turn already displayed text into an acknowledged history cursor.
    await this.commit(pending.session, { events: pending.preview.events })
    this.#streams.delete(id)
  }
  event(sessionId: string, kind: AgentEvent["kind"], payload: AgentEvent["payload"], context: Partial<AgentEventDraft> = {}): AgentEventDraft {
    return { sessionId, kind, payload, createdAt: timestamp(), ...context }
  }
  async commit(current: AgentSnapshot | AgentSessionRecord | undefined, changes: AgentCommit): Promise<AgentEvent[]> {
    const session = current && ("session" in current ? current.session : current)
    const msgAt = changes.events?.findLast(event =>
      event.kind === "acp" && "update" in event.payload && !isSubagentNotification(event.payload)
      && event.payload.update.sessionUpdate === "agent_message_chunk")?.createdAt
    if (session && msgAt) {
      const base = changes.session ?? session
      if (!base.lastMessageAt || msgAt > base.lastMessageAt) changes = { ...changes, session: { ...base, lastMessageAt: msgAt } }
    }
    const terminal = (turn: AgentTurn) => ["completed", "cancelled", "interrupted", "failed"].includes(turn.state)
    if (session && changes.turns?.some(terminal)) {
      // Only a transition from a live turn can advance the unread watermark.
      const snapshot = current && "session" in current ? current : await this.runtime(session.id)
      const finished = new Set(changes.turns.filter(turn => terminal(turn)
        && snapshot.turns.some(previous => previous.id === turn.id && !terminal(previous))).map(turn => turn.id))
      if (finished.size) {
        const events = [...changes.events ?? []]
        const index = events.findLastIndex(event => event.kind === "turn"
          && finished.has((event.payload as AgentTurn).id) && terminal(event.payload as AgentTurn))
        if (index < 0) throw new Error("Finishing a turn requires its journal event")
        const { markedUnreadSeq: _cleared, ...baseSession } = changes.session ?? session
        const completed = { ...baseSession,
          lastCompletedSeq: String(BigInt(session.lastEventSeq) + BigInt(index) + 1n) }
        if (!events.some(event => event.kind === "session")) events.push(this.event(session.id, "session", completed))
        changes = { ...changes, session: completed, events }
      }
    }
    const transaction: AgentCommit = session ? {
      sessionId: session.id, expectedSeq: session.lastEventSeq,
      ...changes,
    } : changes
    const result = JSON.parse(await this.native.agentCommit(JSON.stringify({ ...transaction,
      ...(transaction.command ? { command: compactCommandResult(transaction.command) } : {}),
      ...(transaction.events ? { events: transaction.events.map(compactCommandEvent) } : {}),
    }))) as { events: AgentEvent[] }
    for (const event of result.events) {
      for (const listener of this.#listeners) listener(event)
    }
    if (session && transaction.command && !result.events.length) this.#notifyReceipt(session.id)
    return result.events
  }
  async create(command: AgentCommand, workspaceId: string | undefined, title: string, context: AgentSessionContext, provider: string, accounting: { admissionGeneration?: string; inheritedTurnCount?: number; yolo?: boolean; yoloActor?: AgentActor; superAgent?: boolean; origin?: SessionOrigin } = {}): Promise<AgentSessionRecord> {
    const result = JSON.parse(await this.native.agentCreateSession(JSON.stringify({
      command, provider, title, context, ...accounting, ...(workspaceId ? { workspaceId } : {}),
    }))) as { session: AgentSessionRecord }
    this.#notifyReceipt(result.session.id)
    return result.session
  }
}
