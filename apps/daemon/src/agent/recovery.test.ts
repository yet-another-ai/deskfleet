import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { openInMemoryCatalog } from "@deskfleet/native"
import { recoverInterruptedSessions } from "./recovery.ts"
import { AgentJournal, timestamp } from "./store.ts"

test("restart recovery commits readable Sessions across pages and reports unreadable snapshots", async t => {
  const native = await openInMemoryCatalog("restart recovery")
  t.after(() => native.close())
  const journal = new AgentJournal(native)
  await journal.init()
  for (let i = 0; i < 102; i++) {
    await journal.create({
      id: await journal.id(), operationId: randomUUID(), actor: journal.actor(), method: "_deskfleet/session/create",
      params: {}, isCanonical: true, status: "accepted", receivedAt: timestamp(),
    }, undefined, "Interrupted", "directory", "fixture")
  }
  const ids = await journal.recoveryIds()
  assert.equal(ids.length, 102)
  const badId = ids[50]!
  const readMany = journal.readMany.bind(journal)
  const pages = t.mock.method(journal, "readMany", async (ids: string[]) => {
    if (ids.includes(badId)) throw new Error("Invalid snapshot in batch")
    return readMany(ids)
  })
  const read = journal.read.bind(journal)
  const cause = new Error("Invalid snapshot")
  const singles = t.mock.method(journal, "read", async (id: string) => {
    if (id === badId) throw cause
    return read(id)
  })

  await assert.rejects(recoverInterruptedSessions(journal), error => {
    assert.ok(error instanceof AggregateError)
    assert.ok(error.message.includes(badId))
    assert.deepEqual(error.errors, [cause])
    return true
  })
  assert.deepEqual(await journal.recoveryIds(), [badId])
  assert.deepEqual(pages.mock.calls.map(call => call.arguments[0]), [ids.slice(0, 100), ids.slice(100)])
  assert.deepEqual(singles.mock.calls.map(call => call.arguments[0]), ids.slice(0, 100))

  singles.mock.restore()
  // The batch still fails, but a successful individual read completes recovery on retry.
  await recoverInterruptedSessions(journal)
  assert.deepEqual(await journal.recoveryIds(), [])
})
