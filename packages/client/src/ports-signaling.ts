import { relayFailureError, type RelayDeniedReason } from "./relay.ts"
import { observePeerGrant, type PeerConnectionTelemetry } from "./peer-telemetry.ts"
import { bindIceCandidate, bufferIceCandidates, PEER_SETUP_TIMEOUT_MS, createPeerDisconnectGuard } from "./peer-lifecycle.ts"
import type { CentralApi } from "./central.ts"
import type { IceCandidate } from "./desktop-media.ts"

export interface PortPeerEvents {
  candidate(candidate: IceCandidate): void
  open(): void
  fail(error: Error): void
}
export interface PortConnection {
  localPort: number
  close(): Promise<void>
}
export interface PortPeer extends PortConnection {
  offer(): Promise<string>
  answer(sdp: string): Promise<void>
  candidate(candidate: IceCandidate): Promise<void>
}
export type PortPeerFactory = (iceServers: RTCIceServer[], events: PortPeerEvents) => Promise<PortPeer>
export type PortSignaling = Pick<CentralApi, "createPeer" | "offerPeer" | "candidatePeer" | "closePeer" | "onEvent">

/** Main-process signaling owns a tunnel independently of renderer navigation. */
export async function connectPortPeer(
  central: PortSignaling, target: { teamId: string; machineId: string }, factory: PortPeerFactory,
  failed: (error: Error) => void, signal?: AbortSignal,
): Promise<PortConnection> {
  let peerId: string | undefined, peer: PortPeer | undefined
  let relayDeniedReason: RelayDeniedReason | null | undefined
  let telemetry: PeerConnectionTelemetry | undefined
  let closed = false, opened = false, remoteReady = false, grantClosed = false
  let localSdp = "", remoteSdp = ""
  let nativeClosing: Promise<void> | undefined, closing: Promise<void> | undefined
  const localIce = bufferIceCandidates(candidate => central.candidatePeer(peerId!, bindIceCandidate(candidate, localSdp)), fail, "concurrent")
  const remoteIce = bufferIceCandidates(candidate => peer!.candidate(bindIceCandidate(candidate, remoteSdp)), fail)
  let resolveReady!: () => void, rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  void ready.catch(() => {})
  let unsubscribe = () => {}
  let lifetime: ReturnType<typeof setTimeout> | undefined
  const setup = setTimeout(() => connectionFailed(new Error("Port connection timed out")), PEER_SETUP_TIMEOUT_MS)
  const disconnects = createPeerDisconnectGuard(() => connectionFailed(new Error("Port peer disconnected")))
  function closeGrant(): void {
    if (!peerId || grantClosed) return
    grantClosed = true
    // Local sockets must close even if the signaling server is unreachable.
    void central.closePeer(peerId).catch(() => {})
  }
  function closeNative(): Promise<void> {
    if (peer) nativeClosing ??= peer.close()
    return nativeClosing ?? Promise.resolve()
  }
  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    clearTimeout(setup); clearTimeout(lifetime); disconnects.clear(); unsubscribe()
    localIce.stop(); remoteIce.stop()
    signal?.removeEventListener("abort", abort)
    rejectReady(new Error("Port connection is closed"))
    closeGrant()
    closing = closeNative()
    return closing
  }
  function fail(error: Error, connectionFailure = true): void {
    if (closed) return
    if (connectionFailure) telemetry?.failed()
    rejectReady(error)
    void close().catch(() => {})
    failed(error)
  }
  function abort(): void { fail(new Error("Port connection was cancelled"), false) }
  function connectionFailed(error: Error): void {
    fail(relayFailureError(relayDeniedReason, error))
  }
  function checkReady(): void {
    if (opened && remoteReady && !closed) { clearTimeout(setup); disconnects.clear(); telemetry?.connected(); resolveReady() }
  }
  unsubscribe = central.onEvent(event => {
    if (event.type === "accountChanged") { fail(new Error("Account changed; reconnect ports"), false); return }
    if ((event.type !== "peerEvent" && event.type !== "peerRevoked") || event.peerId !== peerId) return
    if (event.type === "peerRevoked") { fail(new Error(event.reason), false); return }
    const value = event.event
    if (value.kind === "iceCandidate" && "candidate" in value) {
      remoteIce.enqueue(value.candidate as IceCandidate)
    } else if (value.kind === "error") fail(new Error("error" in value ? String(value.error) : "Port peer failed"))
    else if (value.kind === "stateChanged" && "state" in value) {
      const state = String(value.state).toLowerCase()
      if (["failed", "closed"].includes(state)) connectionFailed(new Error("Port peer closed"))
      else disconnects.update(state)
    }
  })
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  async function negotiate(): Promise<void> {
    if (closed) return
    const grant = await central.createPeer(target.teamId, target.machineId, "ports")
    peerId = grant.peerId
    relayDeniedReason = grant.relayDeniedReason
    if (closed) { closeGrant(); return }
    telemetry = observePeerGrant("ports", grant, target.teamId)
    const expires = Date.parse(grant.authorization.expiresAt)
    if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error("Port authorization expired")
    lifetime = setTimeout(() => fail(new Error("Port authorization expired; reconnect to continue"), false), expires - Date.now())
    peer = await factory(grant.iceServers, {
      candidate: localIce.enqueue,
      open: () => { opened = true; checkReady() }, fail: connectionFailed,
    })
    if (closed) { await closeNative(); return }
    localSdp = await peer.offer()
    if (closed) return
    const answer = await central.offerPeer(peerId, localSdp)
    if (closed) return
    localIce.start()
    remoteSdp = answer.sdp
    await peer.answer(remoteSdp)
    if (closed) return
    remoteReady = true
    remoteIce.start()
    checkReady()
    await ready
  }
  try {
    await Promise.race([negotiate(), ready])
    if (closed || !peer) throw new Error("Port connection is closed")
    return { localPort: peer.localPort, close }
  } catch (error) {
    if (!closed) telemetry?.failed()
    void close().catch(() => {})
    throw error
  }
}
