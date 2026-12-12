import type { CentralApi } from "./central.ts"
import { connectSignaledPeer, type PeerEvents, type SignaledPeer } from "./peer-signaling.ts"

export type PortPeerEvents = PeerEvents
export interface PortConnection {
  localPort: number
  close(): Promise<void>
}
export interface PortPeer extends PortConnection, SignaledPeer {}
export type PortPeerFactory = (iceServers: RTCIceServer[], events: PortPeerEvents) => Promise<PortPeer>

/** Main-process signaling owns a tunnel independently of renderer navigation. */
export async function connectPortPeer(
  central: CentralApi, target: { teamId: string; machineId: string }, factory: PortPeerFactory,
  failed: (error: Error) => void, signal?: AbortSignal,
): Promise<PortConnection> {
  const { peer, close } = await connectSignaledPeer(central, target, { purpose: "ports", create: factory, failed, signal })
  return { localPort: peer.localPort, close }
}
