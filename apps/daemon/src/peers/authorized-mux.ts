import type { NativePeer, PeerEvent } from "@deskfleet/native"
import { MuxConnection, type MuxStream } from "@deskfleet/client/mux/connection"
import { MUX_LABELS, MUX_PREVIEW_STOPPED, type MuxLane } from "@deskfleet/protocol/mux"

export interface MuxHandler {
  receive(data: string | Uint8Array): void
  close(): void | Promise<void>
}

function opened() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  void promise.catch(() => {})
  return { promise, resolve, reject }
}

/** The authorized peer owns one connection; each stream owns only its viewer/service. */
export class AuthorizedMux {
  readonly #peer: NativePeer
  readonly #authorize: () => void
  readonly #connection: MuxConnection
  readonly #opened = new Map<MuxLane, ReturnType<typeof opened>>()
  readonly #handlers = new Map<MuxStream, MuxHandler>()
  readonly #closing = new Map<MuxStream, Promise<void>>()
  #closed = false

  constructor(options: {
    peer: NativePeer
    authorize(): void
    create(stream: MuxStream): MuxHandler
    failed(error: unknown): void
  }) {
    this.#peer = options.peer
    this.#authorize = options.authorize
    for (const lane of Object.keys(MUX_LABELS) as MuxLane[]) this.#opened.set(lane, opened())
    this.#connection = new MuxConnection({
      role: "server",
      send: (lane, bytes) => this.#send(lane, bytes),
      accept: stream => {
        this.#authorize()
        const handler = options.create(stream)
        this.#handlers.set(stream, handler)
        stream.onData = data => {
          this.#authorize()
          handler.receive(data)
        }
        stream.onClose = () => { this.#closeHandler(stream) }
      },
      failed: options.failed,
    })
  }

  receive(event: PeerEvent): void {
    if (this.#closed || !["data", "dataChannelOpen"].includes(event.kind)) return
    const lane = (Object.keys(MUX_LABELS) as MuxLane[]).find(lane => MUX_LABELS[lane] === event.label)
    if (!lane) throw new Error("Unexpected channel on a Mux peer")
    this.#authorize()
    if (event.kind === "dataChannelOpen") this.#opened.get(lane)!.resolve()
    else {
      if (event.isString || !event.data) throw new Error("Mux channels require binary frames")
      this.#connection.receive(lane, event.data)
    }
  }

  async #send(lane: MuxLane, bytes: Uint8Array): Promise<void> {
    await this.#opened.get(lane)!.promise
    if (this.#closed) throw new Error("Mux peer closed")
    this.#authorize()
    await this.#peer.sendData(MUX_LABELS[lane], Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), true)
  }

  #closeHandler(stream: MuxStream): void {
    const handler = this.#handlers.get(stream)
    if (!handler) return
    this.#handlers.delete(stream)
    const pending = Promise.resolve().then(() => handler.close())
    this.#closing.set(stream, pending)
    // Cleanup belongs to the retired stream. Report it without failing siblings,
    // and retain the rejection for the eventual peer cleanup barrier.
    void pending.then(() => this.#closing.delete(stream), error => {
      if (!this.#closed) console.error("Mux stream cleanup failed", error)
    })
  }

  async closePreviews(): Promise<number> {
    const previews = [...this.#handlers.keys()].filter(stream => stream.purpose === "preview")
    for (const stream of previews) stream.close(new Error(MUX_PREVIEW_STOPPED))
    await this.#waitForCleanup(previews)
    return previews.length
  }

  async #waitForCleanup(streams: Iterable<MuxStream>): Promise<void> {
    const results = await Promise.allSettled(Array.from(streams, stream => this.#closing.get(stream)))
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, "Failed to close Mux streams")
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true
      const error = new Error("Mux peer closed")
      for (const ready of this.#opened.values()) ready.reject(error)
      this.#connection.close(error)
      for (const stream of this.#handlers.keys()) this.#closeHandler(stream)
    }
    await this.#waitForCleanup(this.#closing.keys())
  }
}
