import { HttpError } from "@deskfleet/client/request-diagnostics"
import type { AgentEvent, AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentJournal, HistoryCapture } from "../agent/store.ts"

type Post = (path: string, body: unknown) => Promise<unknown>
type Page = { capture: HistoryCapture; events: AgentEvent[]; commandOffset: number; first: boolean }
type Result = { sessionId: string; lastEventSeq?: string; error?: string; code?: string }
export interface HistoryProgress { sessionId: string; lastEventSeq: string; snapshotSeq: string; receiptRevision: string | null }

const SESSION_BATCH = 16
const HISTORY_PAGE = 200

function upload({ capture, events, commandOffset, first }: Page) {
  const { snapshot, baseSeq } = capture
  const { session, runs, turns } = snapshot
  const state = baseSeq ? { baseSeq, snapshot: { session, runs, turns } } : { snapshot }
  return {
    sessionId: session.id,
    ...(first || commandOffset < capture.commands.length ? {
      receiptRevision: capture.revision,
      ...(commandOffset + HISTORY_PAGE < capture.commands.length ? { moreCommands: true } : {}),
    } : {}),
    ...(first ? state : { snapshotSeq: session.lastEventSeq }),
    events, commands: capture.commands.slice(commandOffset, commandOffset + HISTORY_PAGE),
  }
}

// Keep aggregate requests well below the backend's 64 MiB single-upload limit.
// A single large Session retains the same upload allowance as before.
function* groups(pages: Page[], retrySeparately: Set<string>) {
  if (pages.length === 1) { yield pages; return }
  let group: Page[] = [], bytes = 0
  for (const page of pages) {
    if (retrySeparately.has(page.capture.snapshot.session.id)) {
      if (group.length) yield group
      yield [page]
      group = []
      bytes = 0
      continue
    }
    const size = Buffer.byteLength(JSON.stringify(upload(page))) + 1
    if (group.length && bytes + size > 8 * 1024 * 1024) {
      yield group
      group = []
      bytes = 0
    }
    group.push(page)
    bytes += size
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
  readonly #retryAfter = new Map<string, number>()
  readonly #retrySeparately = new Set<string>()

  constructor(journal: AgentJournal, post: Post, enabled: () => boolean) {
    this.#journal = journal
    this.#post = post
    this.#enabled = enabled
  }

  changed(id: string): void { this.#pending.add(id) }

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
    const present = new Set(rows.map(row => row.session.id))
    for (const id of this.#pending) if (!present.has(id)) this.#pending.delete(id)
    this.#retryAfter.clear()
    this.#retrySeparately.clear()
    const changed = []
    for (const { session, commandRevision } of rows) {
      const p = byId.get(session.id)
      if (!p || BigInt(p.lastEventSeq) > BigInt(session.lastEventSeq) || BigInt(p.snapshotSeq) > BigInt(session.lastEventSeq)) {
        changed.push(session.id)
        continue
      }
      this.#events.set(session.id, p.lastEventSeq)
      this.#snapshots.set(session.id, p.snapshotSeq)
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

  async flush(sessions: AgentSessionRecord[], manual = true): Promise<void> {
    const present = new Set(sessions.map(session => session.id))
    for (const id of this.#retryAfter.keys()) if (!present.has(id)) this.#retryAfter.delete(id)
    const ids = sessions.filter(session => {
      if (!manual && (this.#retryAfter.get(session.id) ?? 0) > Date.now()) return false
      const seq = this.#events.get(session.id)
      return !seq || BigInt(session.lastEventSeq) > BigInt(seq) || this.#pending.has(session.id)
    }).map(session => session.id)
    const errors: unknown[] = []
    for (let start = 0; start < ids.length && this.#enabled(); start += SESSION_BATCH) {
      const batch = ids.slice(start, start + SESSION_BATCH)
      // Changes published after capture must survive the current acknowledgement.
      for (const id of batch) {
        this.#pending.delete(id)
        this.#retryAfter.delete(id)
      }
      await this.#capture(batch, errors)
    }
    if (errors.length) throw errors[0]
  }

  async #capture(ids: string[], errors: unknown[], recover = true): Promise<void> {
    const cursors = Object.fromEntries(ids.map(id => [id, {
      afterSeq: this.#events.get(id) ?? "0", afterRevision: this.#commands.get(id) ?? "-1",
      ...(this.#snapshots.has(id) && this.#snapshots.get(id) !== this.#events.get(id) && { snapshotSeq: this.#snapshots.get(id) }),
    }]))
    let captures: HistoryCapture[]
    try { captures = await this.#journal.historyCaptures(cursors) }
    catch (error) {
      // An unreadable local record must not starve the other Sessions in its page.
      if (ids.length === 1) { this.#failed(ids[0]!); errors.push(error); return }
      const middle = Math.ceil(ids.length / 2)
      await this.#capture(ids.slice(0, middle), errors, recover)
      await this.#capture(ids.slice(middle), errors, recover)
      return
    }
    const restart: string[] = []
    let pages: Page[] = captures.map(capture => ({ capture, events: capture.events, commandOffset: 0, first: true }))
    while (pages.length && this.#enabled()) {
      const remaining: Page[] = []
      for (const group of groups(pages, this.#retrySeparately)) {
        if (!this.#enabled()) {
          for (const page of group) this.#pending.add(page.capture.snapshot.session.id)
          continue
        }
        let results: Result[]
        try { results = await this.#send(group) }
        catch (error) {
          for (const page of group) {
            const { id } = page.capture.snapshot.session
            this.#failed(id)
            // An aggregate can exceed proxy size or time limits even when each upload fits.
            if (group.length > 1) this.#retrySeparately.add(id)
          }
          errors.push(error)
          continue
        }
        for (const [index, page] of group.entries()) {
          const id = page.capture.snapshot.session.id
          const result = results[index]
          if (recover && result?.sessionId === id && result.code === "history_base_missing") {
            // The server lost its stored snapshot. Drop only this Session's
            // cursors and retry once from disk after the other pages finish.
            this.#events.delete(id)
            this.#snapshots.delete(id)
            this.#commands.delete(id)
            restart.push(id)
            continue
          }
          try {
            if (this.#advance(page, result)) remaining.push(page)
          } catch (error) {
            this.#failed(page.capture.snapshot.session.id)
            errors.push(error)
          }
        }
      }
      pages = await this.#nextEvents(remaining, errors)
    }
    for (const page of pages) this.#pending.add(page.capture.snapshot.session.id)
    if (restart.length && this.#enabled()) await this.#capture(restart, errors, false)
  }

  #advance(page: Page, result: Result | undefined): boolean {
    const session = page.capture.snapshot.session
    if (!result || result.sessionId !== session.id) throw new Error("Backend returned an invalid Session acknowledgement")
    if (result.error) throw new Error(result.error)
    const cursor = this.#events.get(session.id) ?? "0"
    const next = result.lastEventSeq
    if (typeof next !== "string" || !/^\d+$/u.test(next) || BigInt(next) < BigInt(cursor)) throw new Error("Backend returned an invalid history acknowledgement")
    this.#events.set(session.id, next)
    if (page.first) this.#snapshots.set(session.id, session.lastEventSeq)
    page.commandOffset += HISTORY_PAGE
    page.first = false
    page.events = []
    if (BigInt(next) < BigInt(session.lastEventSeq)) {
      if (next === cursor) throw new Error("Backend did not acknowledge history progress")
      return true
    }
    if (page.commandOffset < page.capture.commands.length) return true
    this.#retrySeparately.delete(session.id)
    this.#commands.set(session.id, page.capture.revision)
    return false
  }

  async #nextEvents(pages: Page[], errors: unknown[]): Promise<Page[]> {
    const unfinished = pages.filter(({ capture: { snapshot: { session } } }) =>
      BigInt(this.#events.get(session.id)!) < BigInt(session.lastEventSeq))
    if (!unfinished.length || !this.#enabled()) return pages
    const cursors = Object.fromEntries(unfinished.map(({ capture: { snapshot: { session } } }) =>
      [session.id, this.#events.get(session.id)!]))
    try {
      const events = await this.#journal.historyPages(cursors)
      for (const page of unfinished) {
        const { id, lastEventSeq } = page.capture.snapshot.session
        page.events = (events[id] ?? []).filter(event => BigInt(event.seq) <= BigInt(lastEventSeq))
      }
      return pages
    } catch {
      // Isolate a damaged record while preserving successful Sessions' acknowledgements.
      const failed = new Set<Page>()
      for (const page of unfinished) {
        const { id, lastEventSeq } = page.capture.snapshot.session
        try { page.events = (await this.#journal.history(id, cursors[id]!, HISTORY_PAGE)).filter(event => BigInt(event.seq) <= BigInt(lastEventSeq)) }
        catch (error) { failed.add(page); this.#failed(id); errors.push(error) }
      }
      return pages.filter(page => !failed.has(page))
    }
  }

  async #send(group: Page[]): Promise<Result[]> {
    if (group.length === 1) {
      const body = upload(group[0]!)
      try {
        const result = await this.#post("/api/daemon/history", body) as { lastEventSeq: string }
        return [{ sessionId: body.sessionId, lastEventSeq: result.lastEventSeq }]
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 409 && error.code === "history_base_missing")) throw error
        return [{ sessionId: body.sessionId, code: error.code, error: error.message }]
      }
    }
    const results = await this.#post("/api/daemon/history/batch", group.map(upload))
    if (!Array.isArray(results) || results.length !== group.length) throw new Error("Backend returned an invalid history batch acknowledgement")
    return results as Result[]
  }
}
