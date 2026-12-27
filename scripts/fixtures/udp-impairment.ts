import assert from "node:assert/strict"
import { createSocket, type RemoteInfo } from "node:dgram"
import { once } from "node:events"
import type { IceServer } from "../../crates/node/index.ts"

const bandwidthBps = 12_000_000
const jitterMs = 40
const queueMs = 200

/**
 * Put a duplex bottleneck between one relay-only peer and coturn. No ICE
 * rewriting or DataChannel interception. Both SCTP data and ACKs use this path.
 */
export async function impairTurn(server: IceServer, seed: number, lossPercent: number) {
  const host = "127.0.0.1"
  const port = Number(server.urls[0]!.match(/:(\d+)\?/u)![1])
  const socket = createSocket("udp4")
  socket.bind(0, host)
  await once(socket, "listening")
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let peer: RemoteInfo | undefined
  let enabled = false

  function direction(state: number) {
    const totals = { forwardedBytes: 0, lostPackets: 0, overflow: 0 }
    let serialized = 0, delivery = 0, packets = 0, propagation = 0
    const random = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) / 0x100000000
    }
    function forward(data: Buffer, destination: { port: number; address: string }) {
      const send = () => socket.send(data, destination.port, destination.address)
      if (!enabled) return send()
      const now = performance.now()
      const bytes = data.length + 28 // IPv4 and UDP
      const duration = bytes * 8000 / bandwidthBps
      const end = Math.max(serialized, now) + duration
      if (end - now > queueMs) { totals.overflow++; return }
      serialized = end
      if (random() * 100 < lossPercent) { totals.lostPackets++; return }
      // Preserve FIFO ordering as the propagation delay varies. A jitter spike
      // can hold a burst behind it, but cannot release it above the link rate.
      // Draw jitter per packet train. Independent draws per packet would
      // make a busy FIFO converge to a nearly constant worst-case delay.
      if (packets++ % 16 === 0) propagation = random() * jitterMs
      delivery = Math.max(delivery + duration, end + propagation)
      const timer = setTimeout(() => {
        timers.delete(timer)
        totals.forwardedBytes += bytes
        send()
      }, Math.ceil(delivery - now))
      timers.add(timer)
    }
    return { totals, forward }
  }

  const up = direction(seed), down = direction((seed * 31) >>> 0)
  socket.on("message", (data, source) => {
    if (source.port === port && source.address === host) {
      if (peer) down.forward(data, peer)
    } else {
      peer ??= source
      if (source.port === peer.port && source.address === peer.address) up.forward(data, { port, address: host })
    }
  })
  return {
    server: { ...server, urls: [`turn:${host}:${socket.address().port}?transport=udp`] },
    enable() {
      enabled = true
      console.log(JSON.stringify({ event: "udp-impairment", seed, lossPercent, jitterMs, bandwidthBps, queueMs }))
    },
    verify(minimumBytes: number) {
      console.log(JSON.stringify({ event: "udp-traffic", up: up.totals, down: down.totals }))
      for (const { totals } of [up, down]) {
        assert.ok(totals.forwardedBytes >= minimumBytes, "File traffic bypassed UDP bottleneck")
        assert.ok(totals.lostPackets > 0, "No packet loss exercised")
      }
    },
    async close() {
      for (const timer of timers) clearTimeout(timer)
      await new Promise<void>(resolve => socket.close(resolve))
    },
  }
}
