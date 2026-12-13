import { connectSignaledPeer, type PeerEvents, type SignaledPeer } from "./peer-signaling.ts"
import type { CentralApi } from "./central.ts"
import type { FileTarget } from "./files.ts"
import type { FileTransport } from "./files-rpc.ts"

export type MachineFileTarget = Extract<FileTarget, { kind: "machine" }>
export interface FilePeerEvents extends PeerEvents { data(bytes: Uint8Array): void }
export interface FilePeer extends FileTransport, SignaledPeer {}
export type FilePeerFactory = (iceServers: RTCIceServer[], events: FilePeerEvents) => Promise<FilePeer>

/** Authorization and signaling survive UI/machine navigation, but never account changes. */
export async function connectFilePeer(
  central: CentralApi, target: MachineFileTarget, factory: FilePeerFactory,
  receive: (bytes: Uint8Array) => void, failed: (error: Error) => void,
): Promise<FileTransport> {
  const connection = await connectSignaledPeer(central, target, {
    purpose: "files", failed,
    create: (ice, events) => factory(ice, {
      candidate: events.candidate, open: events.open, fail: events.fail,
      data: bytes => { if (!events.closed) receive(bytes) },
    }),
  })
  return {
    async send(bytes) {
      if (connection.closed) throw new Error("File connection is closed")
      await connection.peer.send(bytes)
    },
    close: connection.close,
  }
}
