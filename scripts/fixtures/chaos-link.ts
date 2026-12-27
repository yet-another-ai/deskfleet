import assert from "node:assert/strict"
import { once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { SyncLink } from "./sync-cluster.ts"

/** Each endpoint owns a TCP proxy. Only new sockets follow a changed target.
 * Pausing the upstream reader preserves bytes. A blackhole discards them
 * without delivering close, error, FIN or RST to the client. */
export class ChaosLink extends SyncLink {
  readonly #proxy = createServer(down => this.#accept(down))
  readonly #connections = new Set<{ up: Socket; down: Socket; silent: boolean }>()
  #frozen = false
  holdReplies = false
  requests = 0
  reconnects = 0
  pending = 0
  discarded = 0
  #port = 0

  static async open(target: string) {
    const link = new ChaosLink(target)
    link.#proxy.listen(0, "127.0.0.1")
    await once(link.#proxy, "listening")
    const address = link.#proxy.address()
    assert(address && typeof address !== "string")
    link.#port = address.port
    return link
  }

  override socket = (url: string) => {
    const socket = new WebSocket("ws://127.0.0.1:" + this.#port + new URL(url).pathname)
    socket.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data))
      if (msg.type === "request") this.requests++
      if (msg.type === "ready") this.reconnects++
    })
    return socket
  }

  #accept(down: Socket) {
    const up = connect(Number(new URL(this.target).port), "127.0.0.1")
    const pair = { up, down, silent: false }
    this.#connections.add(pair)
    const dispose = () => { this.#connections.delete(pair); up.destroy(); down.destroy() }
    const upstreamClosed = () => { if (!pair.silent) dispose() }
    up.on("close", upstreamClosed).on("error", upstreamClosed)
    down.on("close", dispose).on("error", dispose)
    const pipe = (from: Socket, to: Socket) => {
      from.on("data", chunk => {
        if (pair.silent || (this.holdReplies && from === down)) { this.discarded++; return }
        if (!to.write(chunk)) from.pause()
      })
      to.on("drain", () => { if (!this.#frozen || from !== up) from.resume() })
    }
    pipe(up, down)
    pipe(down, up)
    if (this.#frozen) up.pause()
  }

  // Do not let a backend heartbeat timeout leak a FIN through the fault.
  // New sockets remain healthy, so only the client's own deadlines can heal it.
  blackhole() {
    assert(this.#connections.size)
    this.discarded = 0
    for (const pair of this.#connections) pair.silent = true
  }

  freeze(on: boolean) {
    this.#frozen = on
    for (const { up } of this.#connections) {
      if (on) up.pause()
      else up.resume()
    }
  }

  drop() {
    for (const { down } of this.#connections) down.destroy()
  }

  // Capture an actual response before pausing delivery. A later POST can
  // commit in the interim, even if the older GET is still pending locally.
  #intercept?: { suffix: string; received: () => void; release: Promise<void> }
  holdNext(suffix: string) {
    let release!: () => void, receive!: () => void
    const received = new Promise<void>(resolve => { receive = resolve })
    this.#intercept = { suffix, received: receive, release: new Promise<void>(resolve => { release = resolve }) }
    return { received, release }
  }

  override fetch: typeof fetch = async (input, init) => {
    this.pending++
    try {
      const response = await this.send(input, init)
      const hold = this.#intercept
      if (hold && new URL(response.url).pathname.endsWith(hold.suffix)) {
        this.#intercept = undefined
        hold.received()
        await Promise.race([hold.release, delay(3000, undefined, { ref: false })])
      }
      return response
    } finally { this.pending-- }
  }

  async close() {
    this.drop()
    await new Promise<void>(resolve => this.#proxy.close(() => resolve()))
  }
}
