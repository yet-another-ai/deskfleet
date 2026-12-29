import type { CentralApi } from "./central.ts"
import { connectSignaledPeer, UnsupportedPeerPurpose } from "./peer-signaling.ts"
import { MuxConnection } from "./mux/connection.ts"
import { MUX_LABELS, type MuxLane } from "@deskfleet/protocol/mux"
import type { MuxPeerFactory } from "./mux-peer.ts"

export interface MuxTarget { teamId: string; machineId: string }
export interface ConnectedMux { connection: MuxConnection; readonly disconnected: boolean; readonly preview: boolean; close(error?: Error): Promise<void> }

/** Only an explicit capability rejection permits switching to the legacy transport. */
export function isMuxUnsupported(error: unknown): boolean {
  const value = error as { status?: unknown; code?: unknown; message?: unknown } | null
  return value?.status === 400 && (value.code === "mux_unsupported"
    || (value.code === "invalid_request" && value.message === "unsupported peer purpose"))
    || (value?.status === 422 || value?.status === 502)
      && (value?.code === "daemon_error" || value?.code === "operation_failed")
      && value?.message === "Unsupported peer purpose"
}

export async function connectMachineMux(
  central: CentralApi, target: MuxTarget, factory: MuxPeerFactory, signal: AbortSignal,
  released: () => void,
): Promise<ConnectedMux | undefined> {
  let connection: MuxConnection | undefined
  try {
    const session = await connectSignaledPeer(central, target, {
      purpose: "mux", signal, unsupported: isMuxUnsupported,
      closed(error) { connection?.close(error); released() },
      async create(ice, events) {
        const opened = new Set<MuxLane>()
        const mux = connection = new MuxConnection({
          role: "client", send: (lane, bytes) => peer.send(lane, bytes), failed: events.protocolError,
        })
        const peer = await factory(ice, {
          candidate: events.candidate, state: events.state, fail: events.fail,
          data: (lane, bytes) => { if (!events.closed) mux.receive(lane, bytes) },
          open(lane) {
            opened.add(lane)
            if (opened.size === Object.keys(MUX_LABELS).length) events.open()
          },
        })
        return peer
      },
    })
    return { connection: connection!, preview: session.actions?.includes("desktop:preview") === true, get disconnected() { return session.disconnected }, close: session.close }
  } catch (error) {
    if (error instanceof UnsupportedPeerPurpose) return undefined
    throw error
  }
}
