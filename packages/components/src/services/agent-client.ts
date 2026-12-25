import type { AgentSignalingApi } from "@deskfleet/client/agent"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { MessageChannelConnection, type ChannelSession, type ChannelState } from "@deskfleet/client/message-channel-connection"
import { AGENT_CHANNEL, AGENT_CHUNK_BYTES, AGENT_MESSAGE_BYTES } from "@deskfleet/protocol/agent"
import { AgentMessageDecoder } from "./agent-stream.ts"

export type AgentConnectionState = ChannelState
export type AgentNotification = { method: string; params: unknown }
type RpcId = number | string
interface RpcRequest extends AgentNotification { id: RpcId }
interface PendingRequest {
  resolve(result: unknown): void
  reject(error: Error): void
  timeout?: ReturnType<typeof setTimeout>
}
interface PeerSession extends ChannelSession {
  sending: Promise<void>
  queuedBytes: number
  decoder: AgentMessageDecoder
  historyRestore?: boolean
  historyRanges?: boolean
}
const errorOf = (value: unknown): Error => value instanceof Error ? value : new Error(String(value))
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

/** One ACP channel multiplexes Sessions. Closing a viewer never stops their providers. */
export class AgentClient {
  readonly #transport: MessageChannelConnection<PeerSession>
  readonly #notification: (notification: AgentNotification) => void
  readonly #request?: (request: RpcRequest) => Promise<unknown>
  readonly #pending = new Map<number, PendingRequest>()
  #nextId = 0

  constructor(
    api: AgentSignalingApi,
    state: (state: AgentConnectionState, error?: string, relayDeniedReason?: RelayDeniedReason) => void,
    notification: (notification: AgentNotification) => void,
    request?: (request: RpcRequest) => Promise<unknown>,
  ) {
    this.#notification = notification
    this.#request = request
    this.#transport = new MessageChannelConnection(api, {
      name: "Agent", label: AGENT_CHANNEL, channelError: "Agent DataChannel failed", state,
      attach: transport => {
        transport.channel.binaryType = "arraybuffer"
        transport.channel.bufferedAmountLowThreshold = 64 * 1024
        const session: PeerSession = {
          ...transport, sending: Promise.resolve(), queuedBytes: 0,
          decoder: new AgentMessageDecoder(value => this.#message(session, value)),
        }
        return session
      },
      receive(session, data) {
        if (!(data instanceof ArrayBuffer)) throw new Error("Expected ACP byte frames")
        if (data.byteLength > AGENT_CHUNK_BYTES) throw new Error("ACP frame exceeds the 16 KiB limit")
        session.decoder.write(new Uint8Array(data))
      },
      released: error => {
        for (const request of this.#pending.values()) { clearTimeout(request.timeout); request.reject(error) }
        this.#pending.clear()
      },
    })
  }

  connect(): Promise<void> { return this.#transport.connect() }

  get historyRestore(): boolean { return this.#transport.current?.historyRestore === true }
  get historyRanges(): boolean { return this.#transport.current?.historyRanges === true }

  async call<T>(method: string, params: unknown): Promise<T> {
    const connection = this.connect()
    await connection
    if (this.#transport.ready !== connection) throw new Error("Agent connection closed")
    const session = this.#transport.current!
    const request = !session.historyRanges || !object(params) ? params
      : method === "_deskfleet/session/subscribe" ? { compact: true, ...params }
      : method === "_deskfleet/session/history" ? { contentPage: 0, ...params } : params
    const compress = (method === "_deskfleet/session/history" || method === "_deskfleet/session/subscribe" && session.historyRestore)
      && object(request) && typeof DecompressionStream !== "undefined"
    const result = await new Promise<unknown>((resolve, reject) => {
      const id = ++this.#nextId
      const sending = this.#send({ jsonrpc: "2.0", id, method, params: compress ? { ...request, responseEncoding: "gzip" } : request })
      const pending: PendingRequest = { resolve, reject }
      this.#pending.set(id, pending)
      void sending.then(() => {
        if (!this.#pending.has(id)) return
        pending.timeout = setTimeout(() => {
          this.#pending.delete(id)
          const error = new Error(`Agent ${method} response timed out`)
          reject(error)
          // Initialization happens once per channel. A new handshake needs a fresh channel.
          if (method === "initialize" && this.#transport.current) this.#transport.fail(this.#transport.current, error)
        }, 60_000)
      }, error => {
        this.#pending.delete(id)
        reject(errorOf(error))
      })
    })
    if (method === "initialize" && object(result) && object(result.agentCapabilities)) {
      if (this.#transport.current !== session) throw new Error("Agent connection closed")
      const meta = result.agentCapabilities._meta
      session.historyRestore = object(meta) && object(meta.deskfleet) && meta.deskfleet.historyRestore === true
      session.historyRanges = object(meta) && object(meta.deskfleet) && meta.deskfleet.historyRanges === true
    }
    if (compress && object(result) && result.encoding === "gzip" && typeof result.data === "string") {
      const compressed = Uint8Array.from(atob(result.data), char => char.charCodeAt(0))
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))
      const reader = stream.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > AGENT_MESSAGE_BYTES) { await reader.cancel(); throw new Error("Agent message exceeds the 32 MiB limit") }
        chunks.push(value)
      }
      // Decode may outlive the channel after its JSON-RPC reply left #pending.
      if (this.#transport.current !== session) throw new Error("Agent connection closed")
      const decoder = new TextDecoder("utf-8", { fatal: true })
      return JSON.parse(chunks.map(chunk => decoder.decode(chunk, { stream: true })).join("") + decoder.decode()) as T
    }
    return result as T
  }

  #send(message: unknown): Promise<void> {
    const session = this.#transport.current
    if (!session || session.channel.readyState !== "open") return Promise.reject(new Error("Agent connection closed"))
    const bytes = new TextEncoder().encode(JSON.stringify(message) + "\n")
    if (bytes.length - 1 > AGENT_MESSAGE_BYTES) return Promise.reject(new Error("Agent message exceeds the 32 MiB limit"))
    if (session.queuedBytes + bytes.length > AGENT_MESSAGE_BYTES + 1) return Promise.reject(new Error("Agent send queue is full"))
    session.queuedBytes += bytes.length
    const sending = session.sending.then(async () => {
      const negotiated = session.channel.preferredChunkBytes ?? session.peer?.sctp?.maxMessageSize
      const chunkSize = negotiated && Number.isFinite(negotiated) ? Math.min(AGENT_CHUNK_BYTES, negotiated) : AGENT_CHUNK_BYTES
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        await this.#capacity(session)
        if (this.#transport.current !== session || session.channel.readyState !== "open") throw new Error("Agent connection closed")
        session.channel.send(bytes.subarray(offset, offset + chunkSize))
      }
    }).finally(() => { session.queuedBytes -= bytes.length })
    session.sending = sending.catch(error => this.#transport.fail(session, errorOf(error)))
    return sending
  }

  #capacity(session: PeerSession): Promise<void> {
    const channel = session.channel
    if (channel.bufferedAmount <= 256 * 1024) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        channel.removeEventListener("bufferedamountlow", ready)
        channel.removeEventListener("close", closed)
        channel.removeEventListener("error", closed)
      }
      const ready = () => { cleanup(); resolve() }
      const closed = () => { cleanup(); reject(new Error("Agent connection closed")) }
      channel.addEventListener("bufferedamountlow", ready, { once: true })
      channel.addEventListener("close", closed, { once: true })
      channel.addEventListener("error", closed, { once: true })
      if (channel.readyState !== "open" || this.#transport.current !== session) closed()
      else if (channel.bufferedAmount <= 64 * 1024) ready()
    })
  }

  #message(session: PeerSession, value: unknown): void {
    if (!object(value) || value.jsonrpc !== "2.0") throw new Error("Invalid agent JSON-RPC message")
    if (typeof value.method === "string") {
      if (typeof value.id === "number" || typeof value.id === "string") {
        const id = value.id
        const handleRequest = this.#request
        if (!handleRequest) {
          void this.#send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Client method is not supported" } }).catch(error => this.#transport.fail(session, errorOf(error)))
          return
        }
        const request = { id, method: value.method, params: value.params }
        void Promise.resolve().then(() => handleRequest(request)).then(result => {
          if (this.#transport.current === session) return this.#send({ jsonrpc: "2.0", id, result })
        }, error => {
          if (this.#transport.current === session) return this.#send({ jsonrpc: "2.0", id, error: { code: -32000, message: errorOf(error).message } })
        }).catch(error => this.#transport.fail(session, errorOf(error)))
      } else this.#notification({ method: value.method, params: value.params })
      return
    }
    if (typeof value.id !== "number") throw new Error("Invalid agent response ID")
    const pending = this.#pending.get(value.id)
    if (!pending) return
    this.#pending.delete(value.id)
    clearTimeout(pending.timeout)
    if (object(value.error)) {
      const error = new Error(typeof value.error.message === "string" ? value.error.message : "Agent operation failed")
      if (object(value.error.data) && typeof value.error.data.code === "string") {
        Object.assign(error, { code: value.error.data.code })
      }
      pending.reject(error)
    }
    else if ("result" in value) pending.resolve(value.result)
    else pending.reject(new Error("Invalid agent response"))
  }

  close(): void { this.#transport.close() }
}
