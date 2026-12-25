import assert from "node:assert/strict"
import test from "node:test"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import type { AgentSessionRecord } from "@deskfleet/protocol/agent"
import type { AgentJournal, HistoryCursor } from "../agent/store.ts"
import { HistorySync } from "./history-sync.ts"

function fixture(lastEventSeq: string) {
  const session = (id: string) => ({ id, lastEventSeq }) as AgentSessionRecord
  const reads: Record<string, HistoryCursor>[] = []
  const events = (after: string) => Array.from({ length: Math.min(200, Number(lastEventSeq) - Number(after)) },
    (_, i) => ({ seq: String(Number(after) + i + 1) }))
  const journal = {
    async historyCaptures(cursors: Record<string, HistoryCursor>) {
      reads.push(cursors)
      return Object.entries(cursors).map(([id, cursor]) => {
        const baseSeq = cursor.snapshotSeq ?? cursor.afterSeq
        return {
          ...(baseSeq !== "0" && { baseSeq }),
          snapshot: { session: session(id), runs: [], turns: [], inputs: [] },
          events: events(cursor.afterSeq), commands: [], revision: "7",
        }
      })
    },
    async historyPages(cursors: Record<string, string>) {
      return Object.fromEntries(Object.entries(cursors).map(([id, after]) => [id, events(after)]))
    },
  } as unknown as AgentJournal
  return { journal, session, reads }
}

test("snapshot ACKs can lead the journal and a rollback resets only a confirmed missing base", async () => {
  const { journal, session, reads } = fixture("251")
  const pages: { baseSeq?: string; snapshotSeq?: string; events: { seq: string }[] }[] = []
  const sync = new HistorySync(journal, async (_path, body) => {
    const page = body as typeof pages[number]
    pages.push(page)
    if (pages.length === 2) throw new Error("offline")
    if (pages.length === 3) throw new HttpError(409, "missing", undefined, "history_base_missing")
    return { lastEventSeq: page.events.at(-1)!.seq }
  }, () => true)
  await assert.rejects(sync.flush([session("1")]), /offline/)
  await sync.flush([session("1")])
  assert.deepEqual(reads.map(row => row["1"]), [
    { afterSeq: "0", afterRevision: "-1" },
    { afterSeq: "200", afterRevision: "7", snapshotSeq: "251" },
    { afterSeq: "0", afterRevision: "-1" },
  ])
  assert.deepEqual(pages.map(p => [p.baseSeq, p.snapshotSeq, p.events[0]?.seq]), [
    [undefined, undefined, "1"], [undefined, "251", "201"], ["251", undefined, "201"],
    [undefined, undefined, "1"], [undefined, "251", "201"],
  ])
})

test("automatic replay yields to new Sessions and schedules edits made behind a queued cursor", async () => {
  const rows = [{ id: "1", lastEventSeq: "3" }]
  const events = (after: string) => [{ seq: String(Number(after) + 1) }]
  const journal = {
    async historyCaptures(cursors: Record<string, HistoryCursor>) {
      return Object.entries(cursors).map(([id, cursor]) => ({
        snapshot: { session: { ...rows.find(row => row.id === id) } },
        events: events(cursor.afterSeq), commands: [], revision: "7",
      }))
    },
    async historyPages(cursors: Record<string, string>) {
      return Object.fromEntries(Object.entries(cursors).map(([id, after]) => [id, events(after)]))
    },
  } as unknown as AgentJournal
  const sent: string[] = []
  const sync = new HistorySync(journal, async (_path, body) => {
    const page = body as { sessionId: string; events: { seq: string }[] }
    const lastEventSeq = page.events[0]!.seq
    sent.push(page.sessionId + "/" + lastEventSeq)
    return { lastEventSeq }
  }, () => true)
  const flush = () => sync.flush(rows as AgentSessionRecord[], false)
  await flush()
  assert.equal(sync.hasMore, true)
  rows.push({ id: "2", lastEventSeq: "1" })
  rows[0]!.lastEventSeq = "4"
  sync.changed("1")
  await flush()
  assert.deepEqual(sent, ["1/1", "1/2", "2/1", "1/3"])
  assert.equal(sync.hasMore, true)
  await flush()
  assert.equal(sent.at(-1), "1/4")
  assert.equal(sync.hasMore, false)
})

test("a missing snapshot in a batch only replays the affected Session", async () => {
  const { journal, session, reads } = fixture("1")
  const sync = new HistorySync(journal, async (_path, body) => {
    if (!Array.isArray(body)) return { lastEventSeq: "1" }
    return body.map(({ sessionId, baseSeq }) => sessionId === "2" && baseSeq
      ? { sessionId, code: "history_base_missing", error: "missing" }
      : { sessionId, lastEventSeq: "1" })
  }, () => true)
  const sessions = [session("1"), session("2")]
  await sync.flush(sessions)
  for (const { id } of sessions) sync.changed(id)
  await sync.flush(sessions)
  await sync.flush(sessions)
  assert.deepEqual(reads.map(row => Object.keys(row)), [["1", "2"], ["1", "2"], ["2"]])
  assert.deepEqual(reads.at(-1), { "2": { afterSeq: "0", afterRevision: "-1" } })
})

test("an oversized receipt travels alone and a lost middle page cannot starve later batches or commit the cursor", async () => {
  const sessions = Array.from({ length: 17 }, (_, i) => ({ id: String(i + 1), lastEventSeq: "1" }) as AgentSessionRecord)
  const large = "界".repeat(2_800_000)
  const starts: string[] = []
  const journal = {
    async historyCaptures(cursors: Record<string, HistoryCursor>) {
      return Object.entries(cursors).map(([id, cursor]) => {
        if (id === "1") starts.push(cursor.afterRevision)
        return {
          snapshot: { session: sessions[Number(id) - 1] }, revision: "9",
          events: cursor.afterSeq === "0" ? [{ seq: "1" }] : [],
          commands: id === "1" ? [{ id: "1" }] : [],
          ...(id === "1" && { nextReceipt: { afterId: "1", afterRevision: "0", through: "9" } }),
        }
      })
    },
    async historyReceipts(_id: string, cursor: { afterId: string; through: string }) {
      assert.equal(cursor.through, "9")
      return cursor.afterId === "1"
        ? { commands: [{ id: "2", large }], nextReceipt: { afterId: "2", afterRevision: "0", through: "9" } }
        : { commands: [{ id: "3" }] }
    },
  } as unknown as AgentJournal
  const sent: string[] = []
  let lose = true
  const sync = new HistorySync(journal, async (_path, body) => {
    const batch = Array.isArray(body) ? body : [body]
    for (const page of batch) {
      const key = page.commands[0]?.id
      sent.push(key ?? `other-${page.sessionId}`)
      if (key) {
        assert.equal(page.receiptRevision, "9")
        assert.equal(!!page.moreCommands, key !== "3")
      }
      if (key === "2") {
        assert.equal(batch.length, 1)
        assert.equal(page.snapshot, undefined)
        assert.deepEqual(page.events, [])
        if (lose) { lose = false; throw new Error("middle page lost") }
      }
    }
    return Array.isArray(body) ? batch.map(({ sessionId }) => ({ sessionId, lastEventSeq: "1" })) : { lastEventSeq: "1" }
  }, () => true)
  await assert.rejects(sync.flush(sessions), /middle page lost/)
  assert.ok(sent.indexOf("other-17") < sent.indexOf("2"))
  await sync.flush(sessions)
  await sync.flush(sessions)
  assert.deepEqual(starts, ["-1", "-1"])
  assert.deepEqual(sent.filter(key => !key.startsWith("other-")), ["1", "2", "1", "2", "3"])
})
