import { relayFailureError } from "./relay.ts"
import { observePeerGrant } from "./peer-telemetry.ts"
import { bindIceCandidate, bufferIceCandidates, PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"
import type { CentralApi } from "./central.ts"
import type { IceCandidate } from "./desktop-media.ts"
import type { FileTarget } from "./files.ts"
import type { FileTransport } from "./files-rpc.ts"

export type MachineFileTarget = Extract<FileTarget, { kind: "machine" }>
export interface FilePeerEvents {
  data(bytes: Uint8Array): void; candidate(candidate: IceCandidate): void
  open(): void; fail(error: Error): void
}
export interface FilePeer extends FileTransport {
  offer(): Promise<string>; answer(sdp: string): Promise<void>; candidate(candidate: IceCandidate): Promise<void>
}
export type FilePeerFactory = (iceServers: RTCIceServer[], events: FilePeerEvents) => Promise<FilePeer>

/** Authorization and signaling survive UI/machine navigation, but never account changes. */
export async function connectFilePeer(
  central: CentralApi, target: MachineFileTarget, factory: FilePeerFactory,
  receive: (bytes: Uint8Array) => void, failed: (error: Error) => void,
): Promise<FileTransport> {
  const grant = await central.createPeer(target.teamId, target.machineId, "files")
  const telemetry = observePeerGrant("files", grant, target.teamId)
  let peer: FilePeer | undefined
  let closed = false, opened = false, remoteReady = false
  let localSdp = "", remoteSdp = ""
  const localIce = bufferIceCandidates(candidate => central.candidatePeer(grant.peerId, bindIceCandidate(candidate, localSdp)), fail)
  const remoteIce = bufferIceCandidates(candidate => peer!.candidate(bindIceCandidate(candidate, remoteSdp)), fail)
  let resolveReady!: () => void, rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  // Negotiation can still be awaiting an answer when expiry or revocation arrives.
  void ready.catch(() => {})
  let unsubscribe = () => {}
  let lifetime: ReturnType<typeof setTimeout> | undefined
  const setup = setTimeout(() => connectionFailed(new Error("File connection timed out")), PEER_SETUP_TIMEOUT_MS)
  async function close(): Promise<void> {
    if (closed) return
    closed = true; clearTimeout(setup); clearTimeout(lifetime); unsubscribe()
    localIce.stop(); remoteIce.stop()
    rejectReady(new Error("File connection is closed"))
    await Promise.allSettled([peer?.close(), central.closePeer(grant.peerId)])
  }
  function fail(error: Error, connectionFailure = true): void {
    if (closed) return
    if (connectionFailure) telemetry.failed()
    rejectReady(error); failed(error)
    void close()
  }
  function connectionFailed(error: Error): void {
    fail(relayFailureError(grant.relayDeniedReason, error))
  }
  function checkReady(): void {
    if (opened && remoteReady && !closed) { clearTimeout(setup); telemetry.connected(); resolveReady() }
  }
  unsubscribe = central.onEvent(event => {
    if (event.type === "accountChanged") { fail(new Error("Account changed; reconnect files"), false); return }
    if ((event.type !== "peerEvent" && event.type !== "peerRevoked") || event.peerId !== grant.peerId) return
    if (event.type === "peerRevoked") { fail(new Error(event.reason), false); return }
    const value = event.event
    if (value.kind === "iceCandidate" && "candidate" in value) remoteIce.enqueue(value.candidate as IceCandidate)
    else if (value.kind === "error") fail(new Error("error" in value ? String(value.error) : "File peer failed"))
    else if (value.kind === "stateChanged" && "state" in value && ["failed", "closed"].includes(String(value.state))) connectionFailed(new Error("File peer closed"))
  })
  async function negotiate(): Promise<void> {
    const expires = Date.parse(grant.authorization.expiresAt)
    if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error("File authorization expired")
    lifetime = setTimeout(() => fail(new Error("File authorization expired; reconnect to continue"), false), expires - Date.now())
    peer = await factory(grant.iceServers, {
      data: bytes => { if (!closed) receive(bytes) },
      candidate: localIce.enqueue,
      open: () => { opened = true; checkReady() }, fail: connectionFailed,
    })
    if (closed) { await peer.close(); throw new Error("File connection was cancelled") }
    localSdp = await peer.offer()
    if (closed) throw new Error("File connection was cancelled")
    const answer = await central.offerPeer(grant.peerId, localSdp)
    if (closed) throw new Error("File connection was cancelled")
    localIce.start()
    remoteSdp = answer.sdp
    await peer.answer(remoteSdp)
    remoteReady = true
    remoteIce.start()
    checkReady()
    await ready
  }
  try {
    // A stalled offer or native factory must not hold callers past revocation or
    // the setup deadline. A late factory result is closed by negotiate above.
    await Promise.race([negotiate(), ready])
    return { async send(bytes) { if (closed) throw new Error("File connection is closed"); await peer!.send(bytes) }, close }
  } catch (error) { if (!closed) telemetry.failed(); void close(); throw error }
}
