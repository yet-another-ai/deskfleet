import { HttpError } from "@deskfleet/client/request-diagnostics"
import type { AgentEvent, AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentJournal, HistoryCapture, ReceiptCursor, ReceiptPage } from "../agent/store.ts"
import type { DirtySession } from "./sync-outbox.ts"

type Post = (path: string, body: unknown) => Promise<unknown>
type Result = { sessionId: string; lastEventSeq?: string; error?: string; code?: string }
export interface HistoryProgress { sessionId: string; lastEventSeq: string; snapshotSeq: string; receiptRevision: string | null }

const SESSION_BATCH = 16
const UPLOAD_BYTES = 8 * 1024 * 1024

// Only cursors survive a round. No snapshot or receipt bodies wait behind
// another Session's backlog. The snapshot and receipt bounds stay fixed.
interface Replay {
  id: string
  bound: string
  revision: string
  cursor?: ReceiptCursor
  recover: boolean
}

function prepare(replay: Replay, events: AgentEvent[], receipts?: ReceiptPage, first?: HistoryCapture) {
  const { id: sessionId, bound: snapshotSeq, revision } = replay
  const { session, runs, turns } = first?.snapshot ?? {}
  const state = first
    ? first.baseSeq ? { baseSeq: first.baseSeq, snapshot: { session, runs, turns } } : { snapshot: first.snapshot }
    : { snapshotSeq }
  const upload = () => ({
    sessionId, ...state, events, commands: receipts?.commands ?? [],
    ...(receipts && { receiptRevision: revision, ...(receipts.nextReceipt && { moreCommands: true }) }),
  })
  const size = () => Buffer.byteLength(JSON.stringify(upload())) + 1
  let bytes = size()
  // An indivisible record may use the single-upload allowance. Send it
  // alone, and re-read deferred lists at their unchanged cursors next round.
  if (bytes > UPLOAD_BYTES && events.length && (first || receipts?.commands.length)) {
    events = []
    bytes = size()
  }
  if (bytes > UPLOAD_BYTES && first && receipts?.commands.length) {
    receipts = undefined
    bytes = size()
  }
  if (bytes - 1 > 64 * 1024 * 1024) throw new Error("An individual history record exceeds the server upload limit")
  return { replay, body: upload(), bytes, next: receipts ? receipts.nextReceipt : replay.cursor }
}
type Page = ReturnType<typeof prepare>

function* groups(pages: Page[], retrySeparately: Set<string>) {
  let group: Page[] = [], bytes = 2
  for (const page of pages) {
    if (retrySeparately.has(page.replay.id)) {
      if (group.length) yield group
      yield [page]
      group = []
      bytes = 2
      continue
    }
    if (group.length && bytes + page.bytes > UPLOAD_BYTES) {
      yield group
      group = []
      bytes = 2
    }
    group.push(page)
    bytes += page.bytes
  }
  if (group.length) yield group
}

export class HistorySync {
  readonly #journal: AgentJournal
  readonly #post: Post
  readonly #enabled: () => boolean
  readonly #events = new Map<string, string>()
  readonly #snapshots = new Map<string, string>()
  readonly #commands = new Map<string, string>()
  readonly #pending = new Set<string>()
  readonly #urgent = new Set<string>()
  readonly #retryAfter = new Map<string, number>()
  readonly #retrySeparately = new Set<string>()
  readonly #retired = new Set<string>()
  readonly #inFlight = new Set<string>()
  readonly #continuations = new Map<string, Replay>()
  #recapture = false

  get hasMore(): boolean { return this.#continuations.size > 0 || this.#recapture }

  constructor(journal: AgentJournal, post: Post, enabled: () => boolean) {
    this.#journal = journal
    this.#post = post
    this.#enabled = enabled
  }

  changed(id: string): void {
    this.#pending.add(id)
    this.#urgent.add(id)
  }

  repair(id: string): void {
    // A periodic check of a long, fixed capture is not itself a new write.
    if (!this.#inFlight.has(id) && !this.#continuations.has(id)) this.#pending.add(id)
  }

  covers({ sessionId: id, eventSeq, receiptRevision }: DirtySession): boolean {
    return (eventSeq === null || (BigInt(this.#events.get(id) ?? "-1") >= BigInt(eventSeq)
      && BigInt(this.#snapshots.get(id) ?? "-1") >= BigInt(eventSeq)))
      && (receiptRevision === null || BigInt(this.#commands.get(id) ?? "-1") >= BigInt(receiptRevision))
  }

  // Admission itself is a wakeup. A provisioned Session can have durable
  // events before the registration starts observing its journal.
  reconcile(previous: ReadonlySet<string>, members: ReadonlySet<string>): void {
    for (const id of members) if (!previous.has(id)) this.#pending.add(id)
    for (const id of previous) if (!members.has(id)) this.#retired.add(id)
    for (const id of this.#pending) if (!members.has(id)) { this.#pending.delete(id); this.#urgent.delete(id) }
  }

  #failed(id: string): void {
    this.#pending.add(id)
    this.#retryAfter.set(id, Date.now() + 5_000)
  }

  get retryDelay(): number | undefined {
    let due = Infinity
    for (const time of this.#retryAfter.values()) due = Math.min(due, time)
    if (Number.isFinite(due)) return Math.max(0, due - Date.now())
  }

  // Use the authenticated registration's durable server cursors. A snapshot
  // can lead the contiguous journal and must never stand in for its ACK.
  resume(rows: { session: AgentSessionRecord; commandRevision: string }[], progress: HistoryProgress[]): string[] {
    const byId = new Map(progress.map(p => [p.sessionId, p]))
    this.#events.clear()
    this.#snapshots.clear()
    this.#commands.clear()
    this.#retired.clear()
    this.#urgent.clear()
    this.#inFlight.clear()
    this.#continuations.clear()
    this.#recapture = false
    const present = new Set(rows.map(row => row.session.id))
    for (const id of this.#pending) if (!present.has(id)) this.#pending.delete(id)
    this.#retryAfter.clear()
    this.#retrySeparately.clear()
    const changed = []
    for (const { session, commandRevision } of rows) {
      const p = byId.get(session.id)
      if (!p || BigInt(p.lastEventSeq) > BigInt(session.lastEventSeq) || BigInt(p.snapshotSeq) > BigInt(session.lastEventSeq)) {
        this.#pending.add(session.id)
        changed.push(session.id)
        continue
      }
      this.#events.set(session.id, p.lastEventSeq)
      this.#snapshots.set(session.id, p.snapshotSeq)
      if (p.lastEventSeq !== session.lastEventSeq) this.#pending.add(session.id)
      if (p.snapshotSeq !== session.lastEventSeq) {
        this.#pending.add(session.id)
        changed.push(session.id)
      }
      if (p.receiptRevision !== null && BigInt(p.receiptRevision) <= BigInt(commandRevision)) {
        this.#commands.set(session.id, p.receiptRevision)
      }
      if (this.#commands.get(session.id) !== commandRevision) this.#pending.add(session.id)
    }
    return changed
  }

  // A complete read (including an explicit shutdown drain) compares all
  // watermarks. Automatic passes reuse the acknowledged membership by
  // reference and touch only dirty IDs and unfinished pages.
  async flush(sessions: AgentSessionRecord[] | ReadonlySet<string>, manual = true): Promise<void> {
    const present = Array.isArray(sessions) ? new Set(sessions.map(session => session.id)) : sessions
    // The catalog can change while a batch awaits I/O. Only the owner of
    // the next pass may discard cursors referenced by the previous one.
    for (const id of this.#retired) {
      this.#continuations.delete(id)
      this.#events.delete(id)
      this.#commands.delete(id)
      this.#snapshots.delete(id)
      this.#retrySeparately.delete(id)
      this.#retryAfter.delete(id)
      if (!present.has(id)) this.#pending.delete(id)
    }
    this.#retired.clear()
    if (Array.isArray(sessions)) {
      for (const id of this.#continuations.keys()) if (!present.has(id)) this.#continuations.delete(id)
      for (const id of this.#retryAfter.keys()) if (!present.has(id)) this.#retryAfter.delete(id)
      for (const { id, lastEventSeq } of sessions) {
        const seq = this.#events.get(id)
        const bound = this.#continuations.get(id)?.bound ?? seq
        if (!bound || BigInt(lastEventSeq) > BigInt(bound)) this.#pending.add(id)
      }
    }
    // Give newly changed Sessions half the first batch, while the oldest
    // backlog and unfinished pages always get their own turn.
    const selected = new Set<string>()
    const eligible = (id: string) => present.has(id) && !this.#continuations.has(id)
      && (manual || (this.#retryAfter.get(id) ?? 0) <= Date.now())
    if (!manual) for (const id of this.#urgent) {
      if (eligible(id)) selected.add(id)
      if (selected.size === SESSION_BATCH / 2) break
    }
    let more = false
    for (const id of this.#pending) {
      if (!eligible(id) || selected.has(id)) continue
      if (!manual && selected.size === SESSION_BATCH) { more = true; break }
      selected.add(id)
    }
    const ids = [...selected]
    const errors: unknown[] = []
    this.#inFlight.clear()
    for (let start = 0; start < ids.length && this.#enabled(); start += SESSION_BATCH) {
      const batch = ids.slice(start, start + SESSION_BATCH).filter(id => !this.#retired.has(id))
      if (!batch.length) continue
      for (const id of batch) {
        this.#inFlight.add(id)
        this.#pending.delete(id)
        this.#urgent.delete(id)
        this.#retryAfter.delete(id)
      }
      await this.#capture(batch, errors)
    }
    // Automatic passes issue at most one continuation group and rotate its
    // remaining cursors behind the unserved group. Receipt pages are indivisible.
    // A manual drain, including shutdown, finishes all outstanding pages.
    // Map insertion order provides a FIFO without copying the entire queue
    // on each pass. Delete before I/O so a further page joins at the back.
    while (this.#continuations.size && this.#enabled()) {
      const batch: Replay[] = []
      for (const item of this.#continuations.values()) {
        if (batch.length && item.cursor) break
        this.#continuations.delete(item.id)
        if (this.#retired.has(item.id)) continue
        this.#inFlight.add(item.id)
        batch.push(item)
        if (item.cursor || batch.length === SESSION_BATCH) break
      }
      if (batch.length) await this.#continue(batch, errors)
      if (!manual) break
    }
    // A queued Session may have changed after its fixed capture. The lane
    // consumed that wakeup while finishing the old pages, so schedule it again.
    this.#recapture = more || [...this.#inFlight].some(id =>
      !this.#continuations.has(id) && this.#pending.has(id) && !this.#retryAfter.has(id))
    this.#inFlight.clear()
    if (manual && this.#recapture && this.#enabled()) await this.flush(sessions)
    if (errors.length) throw errors[0]
  }

  async #capture(ids: string[], errors: unknown[], recover = true): Promise<void> {
    if (!this.#enabled()) { for (const id of ids) this.#pending.add(id); return }
    const cursors = Object.fromEntries(ids.map(id => [id, {
      afterSeq: this.#events.get(id) ?? "0", afterRevision: this.#commands.get(id) ?? "-1",
      ...(this.#snapshots.has(id) && this.#snapshots.get(id) !== this.#events.get(id) && { snapshotSeq: this.#snapshots.get(id) }),
    }]))
    let captures: HistoryCapture[]
    try { captures = await this.#journal.historyCaptures(cursors) }
    catch (error) {
      // Oversized groups are split before native serialization. Isolate
      // unreadable local records with the same bounded subdivision.
      if (ids.length === 1) { this.#failed(ids[0]!); errors.push(error); return }
      const middle = Math.ceil(ids.length / 2)
      await this.#capture(ids.slice(0, middle), errors, recover)
      await this.#capture(ids.slice(middle), errors, recover)
      return
    }
    const pages: Page[] = []
    for (const capture of captures) {
      const { id, lastEventSeq: bound } = capture.snapshot.session
      const cursor = { afterRevision: cursors[id]!.afterRevision, through: capture.revision }
      try {
        const receipts = capture.nextReceipt && !capture.commands.length ? undefined : capture
        pages.push(prepare({ id, bound, revision: capture.revision, cursor, recover }, capture.events, receipts, capture))
      } catch (error) { this.#failed(id); errors.push(error) }
    }
    await this.#publish(pages, errors)
  }

  async #continue(batch: Replay[], errors: unknown[]): Promise<void> {
    if (!this.#enabled()) {
      for (const item of batch) this.#continuations.set(item.id, item)
      return
    }
    const cursors = Object.fromEntries(batch.filter(({ id, bound, cursor }) => !cursor && BigInt(this.#events.get(id)!) < BigInt(bound))
      .map(({ id }) => [id, this.#events.get(id)!]))
    let pages: Page[]
    try {
      const events = Object.keys(cursors).length ? await this.#journal.historyPages(cursors) : {}
      const first = batch[0]!
      const receipts = first.cursor ? await this.#journal.historyReceipts(first.id, first.cursor) : undefined
      pages = batch.map(item => prepare(item,
        (events[item.id] ?? []).filter(event => BigInt(event.seq) <= BigInt(item.bound)), receipts))
    } catch (error) {
      if (batch.length === 1) { this.#failed(batch[0]!.id); errors.push(error); return }
      const middle = Math.ceil(batch.length / 2)
      await this.#continue(batch.slice(0, middle), errors)
      await this.#continue(batch.slice(middle), errors)
      return
    }
    await this.#publish(pages, errors)
  }

  async #publish(pages: Page[], errors: unknown[]): Promise<void> {
    const restart: string[] = []
    for (const batch of groups(pages, this.#retrySeparately)) {
      const group = batch.filter(page => !this.#retired.has(page.replay.id))
      if (!group.length) continue
      if (!this.#enabled()) {
        for (const { replay } of group) this.#pending.add(replay.id)
        continue
      }
      let results: Result[]
      try { results = await this.#send(group) }
      catch (error) {
        for (const { replay: { id } } of group) {
          this.#failed(id)
          if (group.length > 1) this.#retrySeparately.add(id)
        }
        errors.push(error)
        continue
      }
      for (const [index, page] of group.entries()) {
        const { id, recover } = page.replay
        const result = results[index]
        if (recover && result?.sessionId === id && result.code === "history_base_missing") {
          this.#events.delete(id)
          this.#snapshots.delete(id)
          this.#commands.delete(id)
          restart.push(id)
          continue
        }
        try {
          const continuation = this.#advance(page, result)
          if (continuation) this.#continuations.set(id, continuation)
        } catch (error) {
          this.#failed(id)
          errors.push(error)
        }
      }
    }
    if (restart.length) await this.#capture(restart, errors, false)
  }

  #advance({ replay, body, next }: Page, result: Result | undefined): Replay | undefined {
    const { id, bound, revision } = replay
    if (!result || result.sessionId !== id) throw new Error("Backend returned an invalid Session acknowledgement")
    if (result.error) throw new Error(result.error)
    const cursor = this.#events.get(id) ?? "0"
    const ack = result.lastEventSeq
    if (typeof ack !== "string" || !/^\d+$/u.test(ack) || BigInt(ack) < BigInt(cursor)) throw new Error("Backend returned an invalid history acknowledgement")
    this.#events.set(id, ack)
    if ("snapshot" in body) this.#snapshots.set(id, bound)
    // The server commits this independently from the event watermark.
    if (body.receiptRevision !== undefined && !body.moreCommands) this.#commands.set(id, revision)
    if (BigInt(ack) < BigInt(bound) && ack === cursor && (body.events.length || !("snapshot" in body) && !replay.cursor)) {
      throw new Error("Backend did not acknowledge history progress")
    }
    if (next || BigInt(ack) < BigInt(bound)) return { ...replay, cursor: next }
    this.#retrySeparately.delete(id)
  }

  async #send(group: Page[]): Promise<Result[]> {
    if (group.length === 1) {
      const body = group[0]!.body
      try {
        const result = await this.#post("/api/daemon/history", body) as { lastEventSeq: string }
        return [{ sessionId: body.sessionId, lastEventSeq: result.lastEventSeq }]
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 409 && error.code === "history_base_missing")) throw error
        return [{ sessionId: body.sessionId, code: error.code, error: error.message }]
      }
    }
    const results = await this.#post("/api/daemon/history/batch", group.map(page => page.body))
    if (!Array.isArray(results) || results.length !== group.length) throw new Error("Backend returned an invalid history batch acknowledgement")
    return results as Result[]
  }
}
