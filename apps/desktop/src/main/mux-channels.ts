import type { CentralApi } from "@deskfleet/client/central"
import { getMachineMux, type MuxPeerFactory } from "@deskfleet/client/mux-client"
import { muxChannelEvents } from "../shared/ipc-events.ts"
import { getMainIpc, type MainIpcContext } from "./ipc.ts"
import { installMessageChannels } from "./message-channels.ts"
import { WindowMuxChannels } from "./mux-channels-controller.ts"
import { nativeMuxPeer } from "./mux-peer.ts"

export function installMuxChannels(
  central: CentralApi,
  factory: MuxPeerFactory = nativeMuxPeer,
  ctx: MainIpcContext = getMainIpc(),
): { close(): Promise<void> } {
  const pool = getMachineMux(central, factory)
  const bridge = installMessageChannels(central, muxChannelEvents, emit =>
    new WindowMuxChannels(request => pool.open(request, request.purpose), emit), ctx)
  return { async close() { await bridge.close(); await pool.close() } }
}
