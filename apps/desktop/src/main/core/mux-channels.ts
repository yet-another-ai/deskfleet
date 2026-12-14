import { getMachineMux, type MuxPeerFactory } from "@deskfleet/client/mux-client"
import { provide, type Container } from "injeca"
import { muxChannelEvents } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { bindMessageChannels } from "./message-channels.ts"
import { WindowMuxChannels } from "./mux-channels-controller.ts"
import { nativeMuxPeer } from "./mux-peer.ts"

export function provideMuxChannels(container: Container, factory: MuxPeerFactory = nativeMuxPeer) {
  return provide(container, "deskfleet:desktop-main:core:mux-channels", {
    dependsOn: { central: centralApiSdkKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { central, ctx }, on, effect }) {
      const pool = getMachineMux(central, factory)
      bindMessageChannels(
        central, muxChannelEvents,
        emit => new WindowMuxChannels(request => pool.open(request, request.purpose), emit),
        ctx, { effect, onStop: fn => on("stop", async () => { await fn(); await pool.close() }) },
      )
    },
  })
}
