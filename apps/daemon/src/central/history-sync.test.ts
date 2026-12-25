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
    { afterSeq: "200", afterRevision: "-1", snapshotSeq: "251" },
    { afterSeq: "0", afterRevision: "-1" },
  ])
  assert.deepEqual(pages.map(p => [p.baseSeq, p.snapshotSeq, p.events[0]?.seq]), [
    [undefined, undefined, "1"], [undefined, "251", "201"], ["251", undefined, "201"],
    [undefined, undefined, "1"], [undefined, "251", "201"],
  ])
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
