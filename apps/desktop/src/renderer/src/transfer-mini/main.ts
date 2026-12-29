import { createApp } from "vue"
import type { TransferMiniApi } from "@deskfleet/client/files"
import FileTransferMiniWindow from "@deskfleet/components/components/files/FileTransferMiniWindow.vue"
import {
  TRANSFER_MINI_IPC_CHANNEL,
  TRANSFER_MINI_IPC_ERROR_CHANNEL,
  transferMiniChangedEvent,
  transferMiniEvents,
} from "../../../shared/ipc-events.ts"
import { createRendererIpc, invokeApi, onEvent } from "../ipc.ts"
import { mountMiniWindow } from "../mini-window.ts"

const bridge = window.__deskfleetTransferMini
const { context, dispose } = createRendererIpc(bridge, TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL)
const api: TransferMiniApi = {
  ...invokeApi(context, transferMiniEvents),
  onChanged: listener => onEvent(context, transferMiniChangedEvent, listener),
}
const app = createApp(FileTransferMiniWindow, { api })
app.onUnmount(dispose)
mountMiniWindow(app, bridge.locale)
