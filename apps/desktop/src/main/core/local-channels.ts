import { invoke, type Container } from "injeca"
import { localChannelEvents } from "../../shared/ipc-events.ts"
import { httpCentralSystemKey } from "../sdk/system/index.ts"
import { DaemonClient } from "./daemon-client.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { WindowLocalChannels } from "./local-channels-controller.ts"
import { bindMessageChannels } from "./message-channels.ts"

export function invokeLocalChannels(container: Container): void {
  invoke(container, {
    dependsOn: { central: httpCentralSystemKey, ctx: mainIpcCoreKey },
    callback({ central, ctx }, { on, effect }) {
      bindMessageChannels(
        central,
        localChannelEvents,
        emit => new WindowLocalChannels(central, (event, disconnected) => DaemonClient.connect(event, disconnected), emit),
        ctx,
        { effect, onStop: fn => on("stop", fn) },
      )
    },
  })
}
