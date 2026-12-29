import { Deferred } from "./core/deferred.ts"
import type { CentralApi, PeerGrant } from "./central.ts"
import type { IceCandidate } from "./desktop-media.ts"
import { bindIceCandidate, bufferIceCandidates, createPeerDisconnectGuard, PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"
import { observePeerGrant, type PeerConnectionTelemetry } from "./peer-telemetry.ts"
import { relayFailureError } from "./relay.ts"

export type PeerSignaling = Pick<CentralApi, "createPeer" | "offerPeer" | "candidatePeer" | "closePeer" | "onEvent">

export interface SignaledPeer {
  offer(): Promise<string>
  answer(sdp: string): Promise<void>
  candidate(value: IceCandidate): Promise<void>
  close(): Promise<void>
}

export interface PeerEvents {
  candidate(value: IceCandidate): void
  open(): void
  fail(error: Error): void
}

interface PeerSetup<P extends SignaledPeer> {
  purpose: "files" | "ports" | "mux"
  signal?: AbortSignal
  create(ice: RTCIceServer[], events: PeerEvents & {
    readonly closed: boolean
    state(value: string): void
    protocolError(error: Error): void
  }): Promise<P>
  failed?(error: Error): void
  closed?(error: Error): void
  unsupported?(error: unknown): boolean
}

/** Only a rejection of the grant or offer can select a different transport. */
export class UnsupportedPeerPurpose extends Error {}

/** Own one grant from issuance through revocation, including late native and server responses. */
export async function connectSignaledPeer<P extends SignaledPeer>(
  central: PeerSignaling, target: { teamId: string; machineId: string }, options: PeerSetup<P>,
) {
  const { purpose, signal } = options
  const label = { files: "File", ports: "Port", mux: "Machine" }[purpose]
  let grant: PeerGrant | undefined, peer: P | undefined, telemetry: PeerConnectionTelemetry | undefined
  let opened = false, offered = false, answered = false, disconnected = false, closed = false
  let localSdp = "", remoteSdp = ""
  let closing: Promise<void> | undefined, lifetime: ReturnType<typeof setTimeout> | undefined
  const localIce = bufferIceCandidates(candidate => central.candidatePeer(grant!.peerId, bindIceCandidate(candidate, localSdp)), fail,
    purpose === "ports" ? "concurrent" : "ordered")
  const remoteIce = bufferIceCandidates(candidate => peer!.candidate(bindIceCandidate(candidate, remoteSdp)), fail)
  const disconnects = createPeerDisconnectGuard(() => transportFailed(new Error(`${label} peer disconnected`)))
  const setup = setTimeout(() => transportFailed(new Error(`${label} connection timed out`)), PEER_SETUP_TIMEOUT_MS)
  const { promise: ready, resolve, reject } = new Deferred<P>()

  function close(error = new Error(`${label} connection is closed`)): Promise<void> {
    if (closed) return closing ?? Promise.resolve()
    closed = true
    clearTimeout(setup); clearTimeout(lifetime); disconnects.clear()
    localIce.stop(); remoteIce.stop()
    unsubscribe()
    signal?.removeEventListener("abort", abort)
    reject(error)
    options.closed?.(error)
    const released = grant && central.closePeer(grant.peerId).catch(() => {})
    const local = peer?.close() ?? Promise.resolve()
    // An unreachable server must never hold a local listening socket open.
    closing = purpose === "ports" ? local : Promise.allSettled([local, released]).then(() => {})
    return closing
  }
  function fail(error: Error, connectionFailure = true): void {
    if (closed) return
    if (connectionFailure) telemetry?.failed()
    void close(error).catch(() => {})
    options.failed?.(error)
  }
  function abort() {
    fail(new Error(purpose === "mux" ? "Machine account changed" : `${label} connection was cancelled`), false)
  }
  function transportFailed(error: Error) {
    // A previously connected direct Mux can be re-established after suspension.
    const reason = purpose === "mux" && opened && answered ? undefined : grant?.relayDeniedReason
    fail(relayFailureError(reason, error))
  }
  function state(value: string) {
    if (closed) return
    const normalized = value.toLowerCase()
    disconnected = normalized === "disconnected"
    if (normalized === "failed" || normalized === "closed") {
      transportFailed(new Error(purpose === "mux" ? "Machine connection lost" : `${label} peer closed`))
    } else if (purpose !== "files") disconnects.update(normalized)
  }
  function checkReady() {
    if (closed || !peer || !opened || !answered) return
    clearTimeout(setup)
    if (purpose === "ports") disconnects.clear()
    telemetry?.connected()
    resolve(peer)
  }

  const unsubscribe = central.onEvent(event => {
    if (event.type === "accountChanged") {
      if (purpose === "mux") abort()
      else fail(new Error(`Account changed; reconnect ${purpose}`), false)
      return
    }
    if (!grant || (event.type !== "peerEvent" && event.type !== "peerRevoked") || event.peerId !== grant.peerId) return
    if (event.type === "peerRevoked") {
      // Rejected Mux offers are revoked before the server returns the precise unsupported error.
      if (options.unsupported && !offered && event.reason === "negotiation_failed") return
      fail(new Error(event.reason), false)
      return
    }
    const value = event.event
    if (value.kind === "iceCandidate" && "candidate" in value) remoteIce.enqueue(value.candidate as IceCandidate)
    else if (value.kind === "stateChanged" && "state" in value) state(String(value.state))
    else if (value.kind === "error") fail(new Error("error" in value ? String(value.error) : `${label} peer failed`))
  })

  function signalingError(error: unknown): never {
    if (options.unsupported?.(error)) throw new UnsupportedPeerPurpose("Unsupported peer purpose", { cause: error })
    throw error
  }
  async function negotiate() {
    grant = await central.createPeer(target.teamId, target.machineId, purpose).catch(signalingError)
    if (closed) { await central.closePeer(grant.peerId); return }
    telemetry = observePeerGrant(purpose, grant, target.teamId)
    const remaining = Date.parse(grant.authorization.expiresAt) - Date.now()
    const expired = purpose === "mux" ? "Peer authorization has expired" : `${label} authorization expired`
    if (!Number.isFinite(remaining) || remaining <= 0) throw new Error(expired)
    lifetime = setTimeout(() => fail(new Error(purpose === "mux" ? expired : `${expired}; reconnect to continue`), false), remaining)
    peer = await options.create(grant.iceServers, {
      get closed() { return closed }, state, candidate: localIce.enqueue, fail: transportFailed,
      protocolError: fail, open() { opened = true; checkReady() },
    })
    if (closed) { await peer.close(); return }
    localSdp = await peer.offer()
    if (closed) return
    const answer = await central.offerPeer(grant.peerId, localSdp).catch(signalingError)
    if (closed) return
    offered = true
    localIce.start()
    remoteSdp = answer.sdp
    await peer.answer(remoteSdp)
    if (closed) return
    answered = true
    remoteIce.start()
    checkReady()
  }

  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  // Settle independently of a stalled grant, native factory or exchange.
  else void negotiate().catch(error => {
    if (closed) return
    if (!(error instanceof UnsupportedPeerPurpose)) telemetry?.failed()
    void close(error instanceof Error ? error : new Error(String(error))).catch(() => {})
  })
  const connected = await ready.catch(async error => {
    // Finish releasing an incompatible peer before the caller opens a fallback.
    if (error instanceof UnsupportedPeerPurpose) await closing
    throw error
  })
  if (closed) throw new Error(`${label} connection is closed`)
  return { peer: connected, actions: grant!.authorization.actions, get closed() { return closed }, get disconnected() { return disconnected }, close }
}
