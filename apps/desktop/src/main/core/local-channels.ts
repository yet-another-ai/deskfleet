import { provide, type Container } from "injeca"
import { localChannelEvents } from "../../shared/ipc-events.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { DaemonClient } from "./daemon-client.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { WindowLocalChannels } from "./local-channels-controller.ts"
import { bindMessageChannels } from "./message-channels.ts"

export function provideLocalChannels(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:local-channels", {
    dependsOn: { central: httpCentralSystemKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { central, ctx }, on, effect }) {
      bindMessageChannels(
        central, localChannelEvents,
        emit => new WindowLocalChannels(central, (event, disconnected) => DaemonClient.connect(event, disconnected), emit),
        ctx, { effect, onStop: fn => on("stop", fn) },
      )
    },
  })
}
