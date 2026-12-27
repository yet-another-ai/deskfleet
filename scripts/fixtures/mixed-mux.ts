import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { AgentChannel } from "../../apps/daemon/src/agent/channel.ts"
import { TerminalChannel } from "../../apps/daemon/src/terminals/channel.ts"
import type { TerminalSessions } from "../../apps/daemon/src/terminals/terminals.ts"
import type { MachineMuxRegistry, MuxTarget } from "../../packages/client/src/mux-client.ts"
import type { MuxStream } from "../../packages/client/src/mux/connection.ts"
import { MUX_FRAME_BYTES, MUX_HEADER_BYTES, MUX_WINDOW_BYTES } from "../../packages/protocol/src/mux.ts"

const sessionId = "shell"
// Force the producer to exhaust stream credit and resume on consumption.
const gatePage = [{ seq: "1", text: "x".repeat(2 * MUX_WINDOW_BYTES) }]
// Non-gate comparisons keep Agent traffic constant without saturating the peer.
const comparePage = [{ seq: "1", text: "x".repeat(4 * 1024) }]
let historyPage = gatePage

/** Only the journal and PTY are fixtures. Keep ACP and terminal framing, request
 * queues, credit and acknowledgement paths live on the file transfer's peer. */
export function acceptMixedStream(stream: MuxStream) {
  const failed = (error: unknown) => stream.close(error instanceof Error ? error : new Error(String(error)))
  if (stream.purpose === "agent") {
    const channel = new AgentChannel({
      journal: { identity: { originId: "benchmark", machineId: "loopback" } },
      onEvent: () => () => {},
      async handle(method) {
        assert.equal(method, "_deskfleet/session/history")
        return historyPage
      },
    }, { kind: "user", userId: "benchmark" }, data => stream.send(data), failed, MUX_FRAME_BYTES - MUX_HEADER_BYTES)
    return {
      receive(data: string | Uint8Array) {
        assert.ok(data instanceof Uint8Array)
        channel.receive(data)
      },
      close: () => channel.close(),
    }
  }
  assert.equal(stream.purpose, "terminal")
  const sessions = {
    snapshot: () => ({ summary: { id: sessionId, status: "running" }, end: 0 }),
    subscribe: () => () => {}, claim() {}, release() {},
    async input(id: string, data: Buffer) {
      assert.equal(id, sessionId)
      assert.equal(data.toString(), "x")
    },
  } as unknown as TerminalSessions
  const channel = new TerminalChannel(sessions, (data, lane) => stream.send(data, lane), failed, id => id === sessionId)
  return {
    receive(data: string | Uint8Array) {
      assert.equal(typeof data, "string")
      void channel.receive(Buffer.from(data), true).catch(failed)
    },
    close: () => channel.close(),
  }
}

function distribution(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b)
  return { count: sorted.length, p99Ms: sorted[Math.ceil(sorted.length * .99) - 1]!, maxMs: sorted.at(-1)! }
}

export type TerminalScenario = "none" | "silent" | "typing" | "closed"

type MixedRunner = (direction: string, transfer: () => Promise<void>) => Promise<void>

async function prepareMixed(registry: MachineMuxRegistry, target: MuxTarget, scenario: TerminalScenario) {
  const agent = await registry.open(target, "agent")
  assert.ok(agent, "Mixed traffic requires fixed4-v1")
  let terminal = scenario === "none" ? undefined : await registry.open(target, "terminal")
  if (scenario !== "none") assert.ok(terminal, "Mixed traffic requires fixed4-v1")
  let ready = scenario === "none", received = 0, issued = 0, history = 0, requested = 0
  let failure: unknown, line = ""
  let sent: number[] = [], latencies: number[] = [], gaps: number[] = [], last = 0
  function failed(error: unknown) { failure ??= error }
  async function until(done: () => boolean) {
    const deadline = performance.now() + 30_000
    while (!done()) {
      if (failure) throw failure
      if (performance.now() >= deadline) throw new Error("Mixed Mux stream stalled")
      await delay(5)
    }
    if (failure) throw failure
  }
  agent.onClose = error => failed(error ?? new Error("Mux stream closed"))
  if (terminal) terminal.onClose = error => failed(error ?? new Error("Mux stream closed"))
  agent.onData = data => {
    assert.ok(data instanceof Uint8Array)
    line += Buffer.from(data).toString()
    if (!line.endsWith("\n")) return
    const message = JSON.parse(line)
    line = ""
    assert.equal(message.id, history + 1)
    if (message.id === 1) assert.equal(message.result.protocolVersion, 1)
    else assert.deepEqual(message.result, historyPage)
    history++
  }
  if (terminal) {
    terminal.onData = data => {
      const message = JSON.parse(String(data))
      if (message.event) {
        if (message.event.kind === "ready") ready = true
        return
      }
      assert.equal(message.error, undefined)
      if (message.id === 0) return
      const now = performance.now()
      assert.equal(message.id, received + 1)
      received++
      gaps.push(now - last)
      last = now
      latencies.push(now - sent[latencies.length]!)
    }
  }
  const rpc = (method: string, params: object) => agent.send(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: ++requested, method, params }) + "\n"))
  await rpc("initialize", { protocolVersion: 1 })
  if (terminal) {
    await terminal.send(JSON.stringify({ id: 0, method: "attach", params: { sessionId } }))
    await until(() => ready && history === 1)
    if (scenario === "closed") {
      terminal.onClose = undefined
      terminal.close()
      terminal = undefined
    }
  } else {
    await until(() => history === 1)
  }
  return {
    failed, until, rpc,
    metrics: () => ({ received, issued, history, requested, sent, latencies, gaps }),
    resetMetrics() { sent = []; latencies = []; gaps = []; last = performance.now() },
    issueInput() {
      assert.ok(terminal)
      sent.push(performance.now())
      void terminal.send(JSON.stringify({ id: ++issued, method: "input", params: { sessionId, data: "eA==" } })).catch(failed)
    },
  }
}

/** Active mixed load used by the Linux TURN gate: 16 ms terminal input plus Agent history. */
export async function mixedLoad(registry: MachineMuxRegistry, target: MuxTarget): Promise<MixedRunner> {
  historyPage = gatePage
  const mixed = await prepareMixed(registry, target, "typing")
  return async (direction, transfer) => {
    const initial = mixed.metrics().history
    mixed.resetMetrics()
    const timer = setInterval(() => {
      mixed.issueInput()
      const { requested, history } = mixed.metrics()
      if (requested === history) void mixed.rpc("_deskfleet/session/history", { sessionId, afterSeq: "0" }).catch(mixed.failed)
    }, 16)
    try { await transfer() }
    finally { clearInterval(timer) }
    const during = mixed.metrics().gaps.length, historyDuring = mixed.metrics().history - initial
    await mixed.until(() => {
      const { received, issued, requested, history } = mixed.metrics()
      return received === issued && requested === history
    })
    const receiveGaps = distribution(mixed.metrics().gaps), roundTrip = distribution(mixed.metrics().latencies)
    console.log(JSON.stringify({ event: "mixed-mux", direction, historyPages: historyDuring, during, receiveGaps, roundTrip }))
    assert.ok(historyDuring > 0 && during >= 20, "Insufficient history or terminal progress under load")
    assert.equal(mixed.metrics().received, mixed.metrics().issued)
    assert.ok(receiveGaps.p99Ms < 1000, "Interactive p99 gap exceeded 1000 ms")
    assert.ok(roundTrip.maxMs < 5000, "Interactive traffic stalled for 5 seconds")
  }
}

/** Non-gate comparison: constant Agent load with none/silent/typing/closed terminal states. */
export async function terminalScenarioLoad(registry: MachineMuxRegistry, target: MuxTarget, scenario: TerminalScenario): Promise<MixedRunner> {
  historyPage = comparePage
  const mixed = await prepareMixed(registry, target, scenario)
  return async (direction, transfer) => {
    const initial = mixed.metrics().history
    mixed.resetMetrics()
    let firstResumeMs: number | undefined
    let transferFinished = false
    const historyTimer = setInterval(() => {
      const { requested, history } = mixed.metrics()
      if (requested === history) void mixed.rpc("_deskfleet/session/history", { sessionId, afterSeq: "0" }).catch(mixed.failed)
    }, 16)
    let typingTimer: ReturnType<typeof setInterval> | undefined
    const transferPromise = transfer().finally(() => { transferFinished = true })
    if (scenario === "typing") {
      const idleStarted = performance.now()
      // Remain silent while bulk traffic is in flight, then measure the first keystroke.
      while (!transferFinished && performance.now() - idleStarted < 250) await delay(10)
      if (!transferFinished) {
        const receivedBefore = mixed.metrics().received
        mixed.resetMetrics()
        mixed.issueInput()
        await mixed.until(() => mixed.metrics().received > receivedBefore || transferFinished)
        firstResumeMs = mixed.metrics().latencies[0]
        if (firstResumeMs !== undefined) {
          console.log(JSON.stringify({ event: "terminal-resume", direction, scenario, firstInputRoundTripMs: firstResumeMs, idleBeforeResumeMs: performance.now() - idleStarted }))
        }
        typingTimer = setInterval(() => { if (!transferFinished) mixed.issueInput() }, 16)
      }
    }
    try { await transferPromise }
    finally {
      clearInterval(historyTimer)
      if (typingTimer) clearInterval(typingTimer)
    }
    const historyDuring = mixed.metrics().history - initial
    if (scenario === "typing") {
      await mixed.until(() => {
        const { received, issued, requested, history } = mixed.metrics()
        return received === issued && requested === history
      })
      const { gaps, latencies, received, issued } = mixed.metrics()
      const receiveGaps = gaps.length ? distribution(gaps) : undefined
      const roundTrip = latencies.length ? distribution(latencies) : undefined
      console.log(JSON.stringify({ event: "mixed-mux", direction, scenario, historyPages: historyDuring, during: gaps.length, receiveGaps, roundTrip, firstInputRoundTripMs: firstResumeMs }))
      assert.ok(historyDuring > 0, "Insufficient history progress under load")
      assert.equal(received, issued)
      if (receiveGaps) assert.ok(receiveGaps.p99Ms < 1000, "Interactive p99 gap exceeded 1000 ms")
      if (roundTrip) assert.ok(roundTrip.maxMs < 5000, "Interactive traffic stalled for 5 seconds")
    } else {
      await mixed.until(() => mixed.metrics().requested === mixed.metrics().history)
      console.log(JSON.stringify({ event: "mixed-mux", direction, scenario, historyPages: historyDuring, during: 0 }))
      assert.ok(historyDuring > 0, "Insufficient history progress under load")
    }
  }
}
