import type { DesktopEvent, IceCandidate, TerminalOffer } from "@deskfleet/protocol/control"
import { DataChannelErrorEvent, type DataChannel } from "./data-channel.ts"
import { bufferIceCandidates, createPeerDisconnectGuard, PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"
import { RelayConnectionError, relayFailureError, type RelayDeniedReason } from "./relay.ts"

export interface ChannelSignaling {
  connectChannel?(sessionId: string): DataChannel
  prepare?(sessionId: string): Promise<RTCIceServer[]>
  offer(options: TerminalOffer): Promise<{ sdp: string }>
  candidate(sessionId: string, candidate: IceCandidate): Promise<void>
  close(sessionId: string): Promise<void>
  onEvent(listener: (event: DesktopEvent) => void): () => void
  /** Grant context for transport failures. Authorization and operation errors keep their own cause. */
  connectionFailure?(sessionId: string): string | undefined
  connectionFailureReason?(sessionId: string): RelayDeniedReason | null | undefined
}

export type ChannelState = "idle" | "connecting" | "connected" | "error"
export interface ChannelSession { channel: DataChannel; peer?: RTCPeerConnection }

interface ChannelProtocol<S extends ChannelSession> {
  name: string
  channelError: string
  label: string
  state(state: ChannelState, error?: string, reason?: RelayDeniedReason): void
  attach(channel: ChannelSession): S
  receive(session: S, data: unknown): void
  released(error: Error): void
  failed?(error: Error): void
  reportRelayAfterOpen?: boolean
}

interface Attempt<S> {
  ready: Promise<void>
  resolve(): void
  reject(error: Error): void
  setupTimeout?: ReturnType<typeof setTimeout>
  dispose?(): void
  session?: S
}

/** One attempt owns its grant, SDP exchange, ICE buffers and ordered channel. */
export class MessageChannelConnection<S extends ChannelSession> {
  readonly #api: ChannelSignaling
  readonly #protocol: ChannelProtocol<S>
  #attempt?: Attempt<S>

  constructor(api: ChannelSignaling, protocol: ChannelProtocol<S>) {
    this.#api = api
    this.#protocol = protocol
  }

  get current(): S | undefined { return this.#attempt?.session }
  get ready(): Promise<void> | undefined { return this.#attempt?.ready }

  connect(): Promise<void> {
    if (this.#attempt) return this.#attempt.ready
    let resolve!: () => void, reject!: (error: Error) => void
    const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no })
    const attempt = { ready, resolve, reject }
    this.#attempt = attempt
    this.#protocol.state("connecting")
    void this.#open(attempt).catch(error => this.#end(attempt, error instanceof Error ? error : new Error(String(error)), true))
    return ready
  }

  async #open(attempt: Attempt<S>): Promise<void> {
    const api = this.#api, protocol = this.#protocol
    const id = crypto.randomUUID()
    const active = () => this.#attempt === attempt
    const closeGrant = () => { void api.close(id).catch(() => {}) }
    if (!active()) return

    let channel: DataChannel | undefined, peer: RTCPeerConnection | undefined
    let unsubscribe = () => {}, established = false, remoteReady = false
    const fail = (error: Error) => this.#end(attempt, error, true)
    const transportFailed = (message: string) => {
      if (!active()) return
      const error = established && !protocol.reportRelayAfterOpen ? new Error(message)
        : relayFailureError(api.connectionFailureReason?.(id), new Error(api.connectionFailure?.(id) ?? message))
      fail(error)
    }
    attempt.setupTimeout = setTimeout(() => transportFailed(protocol.name + " connection timed out"), PEER_SETUP_TIMEOUT_MS)
    const iceServers = !api.connectChannel && api.prepare ? await api.prepare(id) : []
    if (!active()) { closeGrant(); return }

    const disconnects = createPeerDisconnectGuard(() => transportFailed(protocol.name + " connection lost"))
    const localIce = bufferIceCandidates(candidate => api.candidate(id, candidate), fail)
    const remoteIce = bufferIceCandidates(candidate => peer!.addIceCandidate({
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMlineIndex, usernameFragment: candidate.usernameFragment,
    }), fail)
    attempt.dispose = () => {
      disconnects.clear()
      localIce.stop()
      remoteIce.stop()
      unsubscribe()
      if (peer) peer.onicecandidate = peer.onconnectionstatechange = null
      if (channel) {
        channel.onopen = channel.onclose = channel.onerror = channel.onmessage = null
        channel.close()
      }
      peer?.close()
      closeGrant()
    }

    if (api.connectChannel) channel = api.connectChannel(id)
    else {
      peer = new RTCPeerConnection({ iceServers })
      channel = peer.createDataChannel(protocol.label, { ordered: true })
    }
    const session = protocol.attach({ channel, peer })
    attempt.session = session
    function ready() {
      if (!active() || established || !remoteReady || channel?.readyState !== "open") return
      established = true
      clearTimeout(attempt.setupTimeout)
      disconnects.clear()
      protocol.state("connected")
      attempt.resolve()
    }
    channel.onopen = ready
    channel.onclose = () => transportFailed(protocol.name + " connection closed")
    channel.onerror = event => event instanceof DataChannelErrorEvent ? fail(event.error)
      : transportFailed(protocol.channelError)
    channel.onmessage = ({ data }) => {
      if (!active()) return
      try { protocol.receive(session, data) }
      catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
    }
    if (!peer) { remoteReady = true; ready(); return }

    const connectionState = (state: string) => {
      if (["failed", "closed"].includes(state.toLowerCase())) transportFailed(protocol.name + " connection closed")
      else if (active()) disconnects.update(state)
    }
    unsubscribe = api.onEvent(event => {
      if (event.sessionId !== id || !active()) return
      if (event.kind === "iceCandidate") remoteIce.enqueue(event.candidate)
      else if (event.kind === "error") fail(new Error(event.error))
      else connectionState(event.state)
    })
    peer.onconnectionstatechange = () => connectionState(peer!.connectionState)
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate) return
      const value = candidate.toJSON()
      localIce.enqueue({
        candidate: value.candidate ?? "", sdpMid: value.sdpMid ?? undefined,
        sdpMlineIndex: value.sdpMLineIndex ?? undefined, usernameFragment: value.usernameFragment ?? undefined,
      })
    }
    const offer = await peer.createOffer()
    if (!active()) return
    await peer.setLocalDescription(offer)
    if (!active()) return
    const answer = await api.offer({ sessionId: id, sdp: offer.sdp! })
    // The daemon may only have registered this peer after the first close arrived.
    if (!active()) { closeGrant(); return }
    localIce.start()
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp })
    if (!active()) return
    remoteReady = true
    remoteIce.start()
    ready()
  }

  fail(session: S, error: Error): void {
    const attempt = this.#attempt
    if (attempt?.session === session) this.#end(attempt, error, true)
  }

  #end(attempt: Attempt<S>, error: Error, failed: boolean): void {
    if (this.#attempt !== attempt) return
    this.#attempt = undefined
    clearTimeout(attempt.setupTimeout)
    attempt.dispose?.()
    attempt.reject(error)
    if (attempt.session) this.#protocol.released(error)
    if (failed) {
      if (error instanceof RelayConnectionError) this.#protocol.state("error", error.message, error.relayDeniedReason)
      else this.#protocol.state("error", error.message)
      if (attempt.session) this.#protocol.failed?.(error)
    }
  }

  close(): void {
    if (this.#attempt) this.#end(this.#attempt, new Error(this.#protocol.name + " connection closed"), false)
    this.#protocol.state("idle")
  }
}
