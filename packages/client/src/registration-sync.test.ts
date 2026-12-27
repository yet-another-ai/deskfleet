import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { RegistrationSync, applySessionChanges, type ChangePage, type SyncBatch, type SyncObservation } from "./registration-sync.ts"

const page = (cursor: number, start?: number, epoch = "a", end = cursor): ChangePage => ({
  cursor: String(cursor), epoch, through: String(end),
  changes: start === undefined ? [] : Array.from({ length: end - start }, (_, i) => ({
    seq: String(start + i + 1), sessionId: String(start + i + 1),
  })),
})
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const advance = (ms = 10) => vi.advanceTimersByTimeAsync(ms)
const row = (machineId: string, cursor: number, epoch = "a") =>
  ({ machineId, cursor: String(cursor), epoch, name: "node", online: true, rosterSeq: "0" })
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }) })
afterEach(() => { vi.useRealTimers() })

test("a cut captured before loading the baseline closes the lost-final-hint race", async () => {
  let head = 0
  const applied: string[] = []
  const sync = new RegistrationSync(async (_, __, pos) => page(head, pos && Number(pos.after)), () => "u")
  sync.watch("t", "m", async batch => {
    if (batch.baseline) { await wait(30); head++ }
    applied.push(...batch.sessionIds)
  })
  await advance(40)
  expect(applied).toEqual(["1"])
  sync.dispose()
})

test("a broken page cannot advance through a hole and recovery reads a new baseline", async () => {
  const positions: (string | undefined)[] = []
  const batches: SyncBatch[] = []
  let head = 0
  const sync = new RegistrationSync(async (_, __, pos) => {
    positions.push(pos?.after)
    if (pos?.after === "0" && head === 2) return page(2, 1)
    return page(head, pos && Number(pos.after))
  }, () => "u")
  sync.watch("t", "m", async batch => { batches.push(batch) })
  await advance()
  head = 2
  sync.hint("t", "m")
  await advance(240)
  expect(batches).toHaveLength(1)
  await advance(50)
  expect(positions).toEqual([undefined, "0", "0", undefined, "2"])
  expect(batches[1]).toMatchObject({ baseline: true, through: "2", sessionIds: [] })
  sync.dispose()
})

test("the slowest listener must acknowledge before the next page and retry uses the same cursor", async () => {
  let head = 0, failures = 1
  const reads: string[] = [], applied: string[] = []
  const sync = new RegistrationSync(async (_, __, pos) => {
    if (!pos) return page(head)
    reads.push(pos.after)
    return page(head, Number(pos.after), "a", Math.min(Number(pos.after) + 2, head))
  }, () => "u")
  sync.watch("t", "m", async batch => {
    if (!batch.baseline && failures-- > 0) throw new Error("write failed")
  })
  sync.watch("t", "m", async batch => {
    await wait(50)
    applied.push(batch.through)
  })
  await advance(100)
  head = 5
  sync.hint("t", "m")
  await advance(20)
  for (let i = 0; i < 2000; i++) sync.hint("t", "m")
  await advance(270)
  expect(reads).toEqual(["0", "0"])
  await advance(240)
  expect(applied).toEqual(["0", "2", "2", "4", "5"])
  expect(reads).toEqual(["0", "0", "0", "2", "4"])
  sync.dispose()
})

test("a poisoned delta recovers via an authoritative replacement without an early ack", async () => {
  let head = 0
  const reads: (string | undefined)[] = [], applied: string[] = []
  const sync = new RegistrationSync(async (_, __, pos) => {
    reads.push(pos?.after)
    return page(head, pos && Number(pos.after))
  }, () => "u")
  sync.watch("t", "m", async batch => {
    if (!batch.baseline) throw new Error("scoped lookup unavailable")
    applied.push(batch.through)
  })
  await advance()
  head = 1
  sync.hint("t", "m")
  await advance(1000)
  expect(applied).toEqual(["0"])
  head = 2
  await advance(900)
  expect(reads).toEqual([undefined, "0", "0", "0", "0", undefined, "2"])
  expect(applied).toEqual(["0", "2"])
  sync.dispose()
})

test("switching owners releases blocked lanes and fencing rejects late responses even after switching back", async () => {
  let scope = "u1", release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const seen: string[] = []
  const sync = new RegistrationSync(async (_, id, pos) => {
    if (id !== "new") await gate
    return page(0, pos && 0)
  }, () => scope)
  for (const id of ["1", "2", "3", "4", "5"]) sync.watch("t", id, async () => { seen.push(id) })
  await advance()
  sync.clear()
  scope = "u2"
  sync.watch("t", "new", async () => { seen.push("new") })
  await advance()
  scope = "u1"
  release()
  await advance()
  expect(seen).toEqual(["new"])
  sync.dispose()
})

test("an observed replacement fences the previous registration before its apply resumes", async () => {
  let epoch = "a", head = 0
  const seen: string[] = []
  const sync = new RegistrationSync(async (_, __, pos) => page(head, pos && Number(pos.after), epoch), () => "owner")
  sync.watch("t", "m", async batch => {
    if (!batch.baseline) await wait(100)
    if (batch.valid()) seen.push(batch.epoch + batch.through)
  })
  await advance()
  head++
  sync.hint("t", "m")
  await advance()
  epoch = "b"
  head = 0
  sync.reconcile("t", [row("m", 0, epoch)])
  await advance(150)
  expect(seen).toEqual(["a0", "b0"])
  sync.dispose()
})

test("idle probes are constant work per subscription and a busy registration yields between pages", async () => {
  let busy = false, active = 0, peak = 0
  const reads: string[] = [], applied: string[] = []
  const sync = new RegistrationSync(async (_, id, pos) => {
    peak = Math.max(peak, ++active)
    reads.push(id)
    await wait(10)
    active--
    const head = busy ? id === "0" ? 1000 : 1 : 0
    const after = Number(pos?.after ?? head)
    return page(head, after, "a", Math.min(head, after + 128))
  }, () => "u")
  const roster = Array.from({ length: 25 }, (_, i) => row(String(i), 0))
  for (const item of roster) sync.watch("t", item.machineId, async batch => {
    if (!batch.baseline) applied.push(item.machineId)
  })
  await advance(300)
  expect(reads.length).toBe(50)
  for (let n = 0; n < 100; n++) sync.reconcile("t", roster)
  await advance(100)
  expect(reads.length).toBe(50)
  busy = true
  sync.pause(true)
  for (const machine of roster) sync.hint("t", machine.machineId)
  await advance(10)
  expect(reads.length).toBe(50)
  sync.pause(false)
  await advance(300)
  expect(peak).toBe(4)
  expect(new Set(applied.slice(0, 25)).size).toBe(25)
  expect(applied).toHaveLength(24 + 8)
  sync.dispose()
})

test("a failed Session cannot starve later IDs, with four scoped reads at most", async () => {
  let active = 0, peak = 0, done = 0
  const applied = applySessionChanges(Array.from({ length: 128 }, (_, i) => String(i)), async id => {
    peak = Math.max(peak, ++active)
    await wait(10)
    active--
    if (id === "1") throw new Error(id)
    done++
  })
  const failure = expect(applied).rejects.toThrow("1")
  await advance(400)
  await failure
  expect([peak, active, done]).toEqual([4, 0, 127])
})

test("CI latency budget with simulated 50ms RTT, coalesced bursts and one scoped read per change", async () => {
  let head = 0, reads = 0, start = 0
  const samples: SyncObservation[] = [], latencies: number[] = []
  const sync = new RegistrationSync(async (_, __, pos) => {
    reads++
    await wait(50)
    const result = page(head, pos && Number(pos.after))
    for (const change of result.changes) change.ageMs = 75
    return result
  }, () => "user", sample => samples.push(sample))
  sync.watch("team", "m", async batch => {
    if (batch.baseline) return
    await applySessionChanges(batch.sessionIds, async () => { await wait(50) })
    setTimeout(() => latencies.push(performance.now() - start), 16)
  })
  await advance(125)
  for (let i = 0; i < 200; i++) {
    start = performance.now()
    // Local commit, publication RTT, one-way hint, change page, projection, frame.
    setTimeout(() => { head++ }, 50)
    setTimeout(() => { for (let j = 0; j < 100; j++) sync.hint("team", "m") }, 75)
    await advance(1200)
  }
  latencies.sort((a, b) => a - b)
  expect(latencies).toHaveLength(200)
  expect(latencies[189]).toBeLessThan(300)
  expect(latencies[197]).toBeLessThan(1000)
  expect(reads).toBe(202)
  expect(samples.at(-1)).toMatchObject({ result: "delta", changes: 1, oldestChangeMs: 75, readMs: 50, applyMs: 50 })
  sync.dispose()
})
