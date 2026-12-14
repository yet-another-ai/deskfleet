import { getMachineMux, type MuxPeerFactory } from "@deskfleet/client/mux-client"
import { invoke, type Container } from "injeca"
import { muxChannelEvents } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { bindMessageChannels } from "./message-channels.ts"
import { WindowMuxChannels } from "./mux-channels-controller.ts"
import { nativeMuxPeer } from "./mux-peer.ts"

export function invokeMuxChannels(container: Container, factory: MuxPeerFactory = nativeMuxPeer): void {
  invoke(container, {
    dependsOn: { central: centralApiSdkKey, ctx: mainIpcCoreKey },
    callback({ central, ctx }, { on, effect }) {
      const pool = getMachineMux(central, factory)
      bindMessageChannels(
        central,
        muxChannelEvents,
        emit => new WindowMuxChannels(request => pool.open(request, request.purpose), emit),
        ctx,
        { effect, onStop: fn => on("stop", async () => { await fn(); await pool.close() }) },
      )
    },
  })
}
