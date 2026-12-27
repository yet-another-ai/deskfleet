import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { HttpCentralClient } from "../packages/client/src/http-central.ts"
import { RegistrationSync } from "../packages/client/src/registration-sync.ts"

// Exercise the HTTP client and account reader over loopback with a fixed
// delay on both sides of each handler. No daemon, database or UI required.
let head = 0, pages = 0, summaries = 0
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://localhost")
  await delay(25)
  const cursor = String(head)
  const after = url.searchParams.get("after")
  let body: unknown = {}
  if (url.pathname.endsWith("/sync/changes")) {
    pages++
    const changes = after && after !== cursor ? [{ seq: cursor, sessionId: "17" }] : []
    body = { epoch: "r", cursor, through: cursor, changes }
  } else if (url.pathname.endsWith("/sessions") && url.searchParams.get("sessionId") === "17") {
    summaries++
    body = { sessions: [{ session: { id: "17", lastEventSeq: cursor } }] }
  } else if (url.pathname.endsWith("/sync/watermarks")) {
    body = { machines: [{ machineId: "2", name: "Node", epoch: "r", online: true, cursor, rosterSeq: "0" }] }
  } else if (url.pathname === "/commit" && req.method === "POST") head++
  else res.statusCode = 404
  await delay(25)
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(body))
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
const address = server.address()
assert(address && typeof address !== "string")
const serverUrl = `http://127.0.0.1:${address.port}`
const api = new HttpCentralClient({
  account: { serverUrl, token: "local-test" }, persist: async () => {}, authorize: async () => {},
})
const events = new EventEmitter()
const reader = new RegistrationSync((team, machine, position) => api.syncChanges(team, machine, position),
  () => "local-test", sample => { events.emit(sample.result) })
const signal = AbortSignal.timeout(60_000)
try {
  const ready = once(events, "current", { signal })
  reader.watch("1", "2", async batch => {
    if (batch.baseline) return
    const rows = await api.sessions("1", "2", batch.sessionIds[0])
    assert.equal(rows[0]?.session.lastEventSeq, batch.through)
  })
  await ready
  const times: number[] = []
  for (let i = 0; i <= 100; i++) {
    const applied = once(events, "delta", { signal })
    const start = performance.now()
    const response = await fetch(serverUrl + "/commit", { method: "POST", signal })
    assert(response.ok)
    await response.json()
    if (i === 100) {
      // No further signal. Wait a full foreground probe interval.
      await delay(3000)
      reader.reconcile("1", (await api.syncWatermarks("1")).machines)
    } else {
      await delay(25)
      for (let j = 0; j < 100; j++) reader.hint("1", "2")
    }
    await applied
    times.push(Math.round(performance.now() - start))
  }
  const silentMs = times.pop()
  times.sort((a, b) => a - b)
  assert.deepEqual([head, pages, summaries], [101, 103, 101])
  console.log({ head, pages, summaries, silentMs, p50Ms: times[49], p95Ms: times[94], p99Ms: times[98] })
} finally {
  reader.dispose()
  api.dispose()
  server.close()
}
