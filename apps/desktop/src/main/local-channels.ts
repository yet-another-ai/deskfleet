import type { CentralApi } from "@deskfleet/client/central"
import { localChannelEvents } from "../shared/ipc-events.ts"
import { DaemonClient } from "./daemon-client.ts"
import { getMainIpc, type MainIpcContext } from "./ipc.ts"
import { WindowLocalChannels, type LocalChannelAuthority } from "./local-channels-controller.ts"
import { installMessageChannels } from "./message-channels.ts"

export function installLocalChannels(
  central: LocalChannelAuthority & Pick<CentralApi, "onEvent">,
  ctx: MainIpcContext = getMainIpc(),
): { close(): Promise<void> } {
  return installMessageChannels(central, localChannelEvents, emit =>
    new WindowLocalChannels(central, (event, disconnected) => DaemonClient.connect(event, disconnected), emit), ctx)
}
