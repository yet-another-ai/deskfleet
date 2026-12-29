import { createApp } from "vue"
import type { RemoteControlMiniApi } from "@deskfleet/client/remote-control"
import RemoteControlMiniWindow from "@deskfleet/components/components/desktop/RemoteControlMiniWindow.vue"
import {
  REMOTE_CONTROL_MINI_IPC_CHANNEL,
  REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
  remoteControlMiniChangedEvent,
  remoteControlMiniEvents,
} from "../../../shared/ipc-events.ts"
import { createRendererIpc, invokeApi, onEvent } from "../ipc.ts"
import { mountMiniWindow } from "../mini-window.ts"

const bridge = window.__deskfleetRemoteControlMini
const { context, dispose } = createRendererIpc(bridge, REMOTE_CONTROL_MINI_IPC_CHANNEL, REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL)
const api: RemoteControlMiniApi = {
  ...invokeApi(context, remoteControlMiniEvents),
  onChanged: listener => onEvent(context, remoteControlMiniChangedEvent, listener),
}
const app = createApp(RemoteControlMiniWindow, { api })
app.onUnmount(dispose)
mountMiniWindow(app, bridge.locale)
