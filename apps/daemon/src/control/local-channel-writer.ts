import type { Writable } from "node:stream"
import { LOCAL_CHANNEL_BUFFER_BYTES, LOCAL_CHANNEL_BUFFER_MESSAGES, MAX_LOCAL_MESSAGE_BYTES } from "@deskfleet/protocol/control"

interface Delivery {
  peerId: string
  bytes: number
}

interface PendingFrame {
  sequence: number
  line: string
  bytes: number
  resolve(): void
  reject(error: Error): void
}

/** Ordered output and renderer delivery credit for one authenticated control socket. */
export class LocalChannelWriter {
  readonly #socket: Writable
  readonly #inFlight = new Map<number, Delivery>()
  readonly #waiting = new Map<string, PendingFrame>()
  #nextSequence = 0
  #bytes = 0
  #closed = false

  constructor(socket: Writable) {
    this.#socket = socket
    // Other control responses also use this socket and can temporarily fill it.
    socket.on("drain", () => this.#flush())
  }

  send(peerId: string, data: Buffer, isString: boolean): Promise<void> {
    if (this.#closed || this.#socket.destroyed || this.#socket.writableEnded) return Promise.reject(new Error("Local channel connection closed"))
    if (data.length > MAX_LOCAL_MESSAGE_BYTES) return Promise.reject(new Error("Local channel message is too large"))
    // Agent and terminal writers each serialize their sends. Only one frame per
    // granted peer can wait outside the shared delivery window.
    if (this.#waiting.has(peerId)) return Promise.reject(new Error("Local channel send already pending"))
    const sequence = ++this.#nextSequence
    const line = JSON.stringify({ event: { kind: "localChannelMessage", peerId, sequence, data: data.toString(isString ? "utf8" : "base64"), isString } }) + "\n"
    return new Promise((resolve, reject) => {
      this.#waiting.set(peerId, { sequence, line, bytes: Buffer.byteLength(line), resolve, reject })
      this.#flush()
    })
  }

  acknowledge(peerId: string, sequence: number): void {
    const delivery = this.#inFlight.get(sequence)
    if (!delivery || delivery.peerId !== peerId) return
    this.#inFlight.delete(sequence)
    this.#bytes -= delivery.bytes
    this.#flush()
  }

  close(peerId?: string): void {
    if (peerId === undefined) this.#closed = true
    for (const [id, frame] of this.#waiting) {
      if (peerId !== undefined && id !== peerId) continue
      this.#waiting.delete(id)
      frame.reject(new Error("Local channel connection closed"))
    }
    for (const [sequence, delivery] of this.#inFlight) {
      if (peerId !== undefined && delivery.peerId !== peerId) continue
      this.#inFlight.delete(sequence)
      this.#bytes -= delivery.bytes
    }
    this.#flush()
  }

  #flush(): void {
    if (this.#closed || this.#socket.destroyed || this.#socket.writableEnded) return
    for (const [peerId, frame] of this.#waiting) {
      if (this.#inFlight.size >= LOCAL_CHANNEL_BUFFER_MESSAGES || this.#bytes + frame.bytes > LOCAL_CHANNEL_BUFFER_BYTES
        || this.#socket.writableLength + frame.bytes > LOCAL_CHANNEL_BUFFER_BYTES) return
      this.#waiting.delete(peerId)
      this.#inFlight.set(frame.sequence, { peerId, bytes: frame.bytes })
      this.#bytes += frame.bytes
      this.#socket.write(frame.line)
      frame.resolve()
    }
  }
}
