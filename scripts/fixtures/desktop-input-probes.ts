import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { DESKTOP_INPUT_CHANNEL, DesktopInputChannel } from "../../apps/daemon/src/desktop/input.ts"
import type { NativePeer } from "../../crates/node/index.ts"
import { encodeDesktopInput } from "../../packages/protocol/src/desktop-input.ts"

/** Exercise the reliable protobuf input lane under load. Stop at the OS
 * injection boundary so a benchmark cannot affect an operator's desktop. */
export async function desktopInputProbes(sender: NativePeer, fail: (reason: unknown) => void) {
  const sent: number[] = [], gaps: number[] = [], latencies: number[] = []
  let last = 0
  const host = new DesktopInputChannel({
    selectDesktopInputChannels() {},
    setDesktopAudio() {},
    async setDesktopControl() {},
    async sendText(_label, text) { assert.equal(JSON.parse(text).type, "ready") },
    async sendDesktopInput(text) {
      assert.deepEqual(JSON.parse(text), { type: "releaseAll" })
      const now = performance.now()
      gaps.push(now - last)
      last = now
      latencies.push(now - sent[latencies.length]!)
    },
  }, () => {}, () => {}, () => {}, "protobuf-v1")
  await host.receive({ kind: "dataChannelOpen", label: DESKTOP_INPUT_CHANNEL })
  await host.started(true)
  function send() {
    const epoch = sent.push(performance.now())
    const bytes = encodeDesktopInput({ type: "input", epoch, event: { type: "releaseAll" } })
    void sender.sendData(DESKTOP_INPUT_CHANNEL, Buffer.from(bytes)).catch(fail)
  }
  last = performance.now()
  const timer = setInterval(send, 16)
  send()
  return {
    receive: host.receive.bind(host),
    async finish(direction: string) {
      clearInterval(timer)
      const deadline = performance.now() + 1000
      while (latencies.length < sent.length && performance.now() < deadline) await delay(1)
      assert.equal(latencies.length, sent.length, "Desktop input lost under bulk load")
      assert.ok(gaps.length >= 2, "Bulk sample too short for input probes")
      const p99 = (samples: number[]) => samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * .99) - 1]!
      const receiveGaps = { count: gaps.length, p99Ms: p99(gaps) }, latencyP99Ms = p99(latencies)
      console.log(JSON.stringify({ event: "desktop-input", direction, receiveGaps, latencyP99Ms }))
      assert.ok(receiveGaps.p99Ms < 250 && latencyP99Ms < 250, "Desktop input exceeded 250 ms p99")
    },
    close() { clearInterval(timer); host.close() },
  }
}
