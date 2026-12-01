import type { AgentEvent, AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentJournal, HistoryCapture } from "../agent/store.ts"

type Post = (path: string, body: unknown) => Promise<unknown>
type Page = { capture: HistoryCapture; events: AgentEvent[]; commandOffset: number; first: boolean }
type Result = { sessionId: string; lastEventSeq?: string; error?: string }

const SESSION_BATCH = 16
const HISTORY_PAGE = 200

function upload({ capture, events, commandOffset, first }: Page) {
  const { snapshot } = capture
  return {
    sessionId: snapshot.session.id,
    ...(first ? { snapshot } : { snapshotSeq: snapshot.session.lastEventSeq }),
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
  readonly #commands = new Map<string, string>()
  readonly #pending = new Set<string>()
  readonly #retrySeparately = new Set<string>()

  constructor(journal: AgentJournal, post: Post, enabled: () => boolean) {
    this.#journal = journal
    this.#post = post
    this.#enabled = enabled
  }

  changed(id: string): void { this.#pending.add(id) }

  async flush(sessions: AgentSessionRecord[]): Promise<void> {
    const ids = sessions.filter(session => {
      const seq = this.#events.get(session.id)
      return !seq || BigInt(session.lastEventSeq) > BigInt(seq) || this.#pending.has(session.id)
    }).map(session => session.id)
    const errors: unknown[] = []
    for (let start = 0; start < ids.length && this.#enabled(); start += SESSION_BATCH) {
      const batch = ids.slice(start, start + SESSION_BATCH)
      // Changes published after capture must survive the current acknowledgement.
      for (const id of batch) this.#pending.delete(id)
      await this.#capture(batch, errors)
    }
    if (errors.length) throw errors[0]
  }

  async #capture(ids: string[], errors: unknown[]): Promise<void> {
    const cursors = Object.fromEntries(ids.map(id => [id, {
      afterSeq: this.#events.get(id) ?? "0", afterRevision: this.#commands.get(id) ?? "-1",
    }]))
    let captures: HistoryCapture[]
    try { captures = await this.#journal.historyCaptures(cursors) }
    catch (error) {
      // An unreadable local record must not starve the other Sessions in its page.
      if (ids.length === 1) { this.#pending.add(ids[0]!); errors.push(error); return }
      const middle = Math.ceil(ids.length / 2)
      await this.#capture(ids.slice(0, middle), errors)
      await this.#capture(ids.slice(middle), errors)
      return
    }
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
            this.#pending.add(id)
            // An aggregate can exceed proxy size or time limits even when each upload fits.
            if (group.length > 1) this.#retrySeparately.add(id)
          }
          errors.push(error)
          continue
        }
        for (const [index, page] of group.entries()) {
          try {
            if (this.#advance(page, results[index])) remaining.push(page)
          } catch (error) {
            this.#pending.add(page.capture.snapshot.session.id)
            errors.push(error)
          }
        }
      }
      pages = await this.#nextEvents(remaining, errors)
    }
    for (const page of pages) this.#pending.add(page.capture.snapshot.session.id)
  }

  #advance(page: Page, result: Result | undefined): boolean {
    const session = page.capture.snapshot.session
    if (!result || result.sessionId !== session.id) throw new Error("Backend returned an invalid Session acknowledgement")
    if (result.error) throw new Error(result.error)
    const cursor = this.#events.get(session.id) ?? "0"
    const next = result.lastEventSeq
    if (typeof next !== "string" || !/^\d+$/u.test(next) || BigInt(next) < BigInt(cursor)) throw new Error("Backend returned an invalid history acknowledgement")
    this.#events.set(session.id, next)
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
        catch (error) { failed.add(page); this.#pending.add(id); errors.push(error) }
      }
      return pages.filter(page => !failed.has(page))
    }
  }

  async #send(group: Page[]): Promise<Result[]> {
    if (group.length === 1) {
      const body = upload(group[0]!)
      const result = await this.#post("/api/daemon/history", body) as { lastEventSeq: string }
      return [{ sessionId: body.sessionId, lastEventSeq: result.lastEventSeq }]
    }
    const results = await this.#post("/api/daemon/history/batch", group.map(upload))
    if (!Array.isArray(results) || results.length !== group.length) throw new Error("Backend returned an invalid history batch acknowledgement")
    return results as Result[]
  }
}
