import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { MessageChannelConnection, type ChannelSession, type ChannelState, type ChannelSignaling } from "@deskfleet/client/message-channel-connection"
import {
  MAX_TERMINAL_MESSAGE_BYTES,
  TERMINAL_CHANNEL,
  TERMINAL_CHUNK_BYTES,
  type TerminalEvent,
  type TerminalMessage,
  type TerminalMethods,
} from "@deskfleet/protocol/terminal"

export type TerminalConnectionState = ChannelState
export type TerminalListener = (event: TerminalEvent, acknowledge: () => void) => void

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

interface InputEntry {
  data: Uint8Array
  offset: number
  resolve: () => void
  reject: (error: Error) => void
}

interface InputQueue {
  session: ChannelSession
  bytes: number
  entries: InputEntry[]
}

const errorOf = (error: unknown): Error => error instanceof Error ? error : new Error(String(error))

export function encodeTerminalBytes(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

export function decodeTerminalBytes(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
}

/** An ordered message channel. Terminal processes belong to the daemon, independently of this connection. */
export class TerminalClient {
  readonly #transport: MessageChannelConnection<ChannelSession>
  readonly #event: (event: TerminalEvent) => void
  readonly #pending = new Map<number, PendingRequest>()
  readonly #listeners = new Map<string, TerminalListener>()
  readonly #detaching = new Map<string, Promise<void>>()
  readonly #inputQueues = new Map<string, InputQueue>()
  #nextId = 0

  constructor(
    api: ChannelSignaling,
    state: (state: TerminalConnectionState, error?: string, relayDeniedReason?: RelayDeniedReason) => void = () => {},
    event: (event: TerminalEvent) => void = () => {},
  ) {
    this.#event = event
    this.#transport = new MessageChannelConnection(api, {
      name: "Terminal", label: TERMINAL_CHANNEL, channelError: "Terminal data channel failed", state,
      reportRelayAfterOpen: true,
      attach: session => session,
      receive: (session, data) => this.#message(session, data),
      released: error => {
        for (const request of this.#pending.values()) { clearTimeout(request.timeout); request.reject(error) }
        this.#pending.clear()
        this.#detaching.clear()
      },
      failed: error => {
        for (const [sessionId, listener] of this.#listeners) listener({ kind: "error", sessionId, error: error.message }, () => {})
      },
    })
  }

  connect(): Promise<void> { return this.#transport.connect() }

  async call<M extends keyof TerminalMethods>(method: M, params: TerminalMethods[M]["params"]): Promise<TerminalMethods[M]["result"]> {
    if (method === "attach") {
      const detaching = this.#detaching.get(params.sessionId)
      if (detaching) await detaching
    }
    const connection = this.connect()
    await connection
    if (this.#transport.ready !== connection) throw new Error("Terminal connection closed")
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId
      const timeout = setTimeout(() => {
        if (this.#transport.current) this.#transport.fail(this.#transport.current, new Error(`Terminal ${method} timed out`))
      }, 60_000)
      this.#pending.set(id, { resolve: (result) => resolve(result as TerminalMethods[M]["result"]), reject, timeout })
      try { this.#send({ id, method, params }) }
      catch (error) {
        clearTimeout(timeout)
        this.#pending.delete(id)
        reject(errorOf(error))
      }
    })
  }

  subscribe(sessionId: string, listener: TerminalListener): () => void {
    const sendDetach = () => {
      // Never reconnect just to detach from a dead peer.
      if (this.#transport.current?.channel.readyState !== "open") return
      const detaching = this.call("detach", { sessionId }).then(() => {}, () => {}).finally(() => {
        if (this.#detaching.get(sessionId) === detaching) this.#detaching.delete(sessionId)
      })
      this.#detaching.set(sessionId, detaching)
    }
    if (this.#listeners.has(sessionId)) sendDetach()
    this.#listeners.set(sessionId, listener)
    return () => {
      if (this.#listeners.get(sessionId) !== listener) return
      this.#listeners.delete(sessionId)
      sendDetach()
    }
  }

  /** Coalesce keys while a write is in flight; bound paste/input without a round trip per key. */
  input(sessionId: string, data: string): Promise<void> {
    const session = this.#transport.current
    if (!session || session.channel.readyState !== "open") return Promise.reject(new Error("Terminal is disconnected"))
    const bytes = new TextEncoder().encode(data)
    const existing = this.#inputQueues.get(sessionId)
    const queue = existing ?? { session, bytes: 0, entries: [] }
    if (queue.session !== session) return Promise.reject(new Error("Terminal connection closed"))
    if (bytes.byteLength + queue.bytes > 256 * 1024) return Promise.reject(new Error("Terminal input exceeds the 256 KiB pending limit"))
    if (bytes.byteLength === 0) return Promise.resolve()
    queue.bytes += bytes.byteLength
    this.#inputQueues.set(sessionId, queue)
    const result = new Promise<void>((resolve, reject) => {
      queue.entries.push({ data: bytes, offset: 0, resolve, reject })
    })
    if (!existing) void this.#flushInput(sessionId, queue)
    return result
  }

  async #flushInput(sessionId: string, queue: InputQueue): Promise<void> {
    const completed: InputEntry[] = []
    try {
      while (queue.entries.length > 0) {
        if (this.#transport.current !== queue.session) throw new Error("Terminal connection closed")
        const data = new Uint8Array(Math.min(queue.bytes, TERMINAL_CHUNK_BYTES))
        let offset = 0
        while (offset < data.length) {
          const entry = queue.entries[0]!
          const length = Math.min(data.length - offset, entry.data.length - entry.offset)
          data.set(entry.data.subarray(entry.offset, entry.offset + length), offset)
          offset += length
          entry.offset += length
          if (entry.offset === entry.data.length) completed.push(queue.entries.shift()!)
        }
        await this.call("input", { sessionId, data: encodeTerminalBytes(data) })
        queue.bytes -= data.length
        for (const entry of completed.splice(0)) entry.resolve()
      }
    } catch (error) {
      for (const entry of [...completed, ...queue.entries]) entry.reject(errorOf(error))
    } finally {
      if (this.#inputQueues.get(sessionId) === queue) this.#inputQueues.delete(sessionId)
    }
  }

  #send(message: unknown): void {
    const session = this.#transport.current
    if (!session || session.channel.readyState !== "open") throw new Error("Terminal is disconnected")
    if (session.channel.bufferedAmount > 1024 * 1024) throw new Error("Terminal send buffer is full")
    session.channel.send(JSON.stringify(message))
  }

  #message(session: ChannelSession, data: unknown): void {
    if (this.#transport.current !== session) return
    try {
      if (typeof data !== "string" || data.length > MAX_TERMINAL_MESSAGE_BYTES) throw new Error("Invalid terminal message")
      const message = JSON.parse(data) as TerminalMessage
      if ("event" in message) {
        const event = message.event
        this.#event(event)
        const listener = this.#listeners.get(event.sessionId)
        const acknowledge = () => {
          if (event.kind !== "output" || this.#transport.current !== session) return
          if (listener && this.#listeners.get(event.sessionId) !== listener) return
          try { this.#send({ ack: { sessionId: event.sessionId, offset: event.offset } }) }
          catch (error) { this.#transport.fail(session, errorOf(error)) }
        }
        if (listener) listener(event, acknowledge)
        else acknowledge()
      } else {
        const request = this.#pending.get(message.id)
        if (!request) return
        clearTimeout(request.timeout)
        this.#pending.delete(message.id)
        if (message.error !== undefined) request.reject(new Error(message.error))
        else request.resolve(message.result)
      }
    } catch (error) {
      this.#transport.fail(session, errorOf(error))
    }
  }

  close(): void {
    this.#listeners.clear()
    this.#transport.close()
  }
}
