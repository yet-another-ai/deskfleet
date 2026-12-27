import { setImmediate as turn } from "node:timers/promises"
import { expect, test, vi } from "vitest"
import { quintTraces } from "../../../scripts/quint-traces.ts"
import { RegistrationSync, type SyncBatch, type SyncPosition } from "./registration-sync.ts"

interface Step {
  op: string
  applied: number
  generation: number
  cut: number
  head: number
  epoch: number
  reset: boolean
}

async function replay(steps: Step[]) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  let epoch = 1, head = 0, floor = 0, dirty = false
  let applied = -1, generation = 0
  let hold = false
  let pending: { batch: SyncBatch; release(success: boolean): void } | undefined
  const errors: string[] = []
  function publish() {
    if (dirty) head++
    dirty = false
  }
  function start() {
    const sync = new RegistrationSync(async (_team, _machine, position?: SyncPosition) => {
      const after = Number(position?.after)
      const reset = !!position && (after < floor || position.epoch !== String(epoch))
      if (position && (after !== applied || String(generation) !== position.epoch)) errors.push("acknowledged a different cut")
      const changes = position && !reset
        ? Array.from({ length: head - after }, (_, i) => ({ seq: String(after + i + 1), sessionId: String(after + i + 1) }))
        : []
      return { epoch: String(epoch), through: String(head), cursor: String(head), changes, reset }
    }, () => "account")
    sync.watch("t", "m", async batch => {
      if (hold) {
        const success = await new Promise<boolean>(release => { pending = { batch, release } })
        if (!success) throw new Error("projection rejected")
      }
      if (!batch.valid()) return
      if (!batch.baseline) {
        const ids = Array.from({ length: Number(batch.through) - applied }, (_, i) => String(applied + i + 1))
        if (ids.join() !== batch.sessionIds.join() || !ids.length) errors.push("missing or duplicate Session")
      }
      applied = Number(batch.through)
      generation = Number(batch.epoch)
    })
    return sync
  }
  let sync = start()
  function probe() {
    sync.reconcile("t", [{ machineId: "m", epoch: String(epoch), cursor: String(head), name: "M", online: true, rosterSeq: "0" }])
  }
  async function finish(success: boolean) {
    pending?.release(success)
    pending = undefined
    await turn()
  }
  try {
    await vi.advanceTimersByTimeAsync(10)
    for (const state of steps) {
      switch (state.op) {
        case "write": dirty = true; break
        case "publish": publish(); break // no socket signal
        case "prune": floor = head; break
        case "replace": epoch++; head = floor = 0; dirty = false; break
        case "probe":
          hold = true
          probe()
          await vi.advanceTimersByTimeAsync(12_000)
          expect(pending?.batch.reset).toBe(state.reset)
          break
        case "apply": case "fail":
          await finish(state.op === "apply")
          break
        case "restart":
          sync.dispose()
          await finish(true)
          hold = false
          sync = start()
          await vi.advanceTimersByTimeAsync(10)
          break
        case "duplicate":
          sync.hint("t", "m")
          sync.hint("t", "m")
          await vi.advanceTimersByTimeAsync(10)
          break
        case "recover":
          publish()
          hold = false
          await finish(true)
          probe()
          await vi.advanceTimersByTimeAsync(12_000)
          break
        default: throw new Error(state.op)
      }
      expect(errors, state.op).toEqual([])
      expect([head, epoch, applied, generation, Number(pending?.batch.through ?? -1)], state.op)
        .toEqual([state.head, state.epoch, state.applied, state.generation, state.cut])
    }
  } finally {
    sync.dispose()
    await finish(true)
    vi.useRealTimers()
  }
}

test("an older frozen page does not acknowledge a newer commit", async () => {
  const initial = { epoch: 1, generation: 1, reset: false, applied: 0, cut: -1, head: 0 }
  await replay([
    { ...initial, op: "write" }, { ...initial, op: "publish", head: 1 },
    { ...initial, op: "probe", head: 1, cut: 1 }, { ...initial, op: "write", head: 1, cut: 1 },
    { ...initial, op: "publish", head: 2, cut: 1 }, { ...initial, op: "apply", head: 2, applied: 1 },
    { ...initial, op: "recover", head: 2, applied: 2 },
  ])
})

for (const { file, steps } of quintTraces<Step>("client_sync_convergence")) {
  test(`Quint sync convergence ${file}`, () => replay(steps))
}
