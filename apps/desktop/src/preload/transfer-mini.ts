import { contextBridge, ipcRenderer } from "electron"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import {
  isTransferMiniRendererUrl,
  TRANSFER_MINI_IPC_CHANNEL,
  TRANSFER_MINI_IPC_ERROR_CHANNEL,
  type TransferMiniIpcBridge,
} from "../shared/renderer-security.ts"

const ALLOWED_CHANNELS = new Set([TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL])
const localeArg = process.argv.find(arg => arg.startsWith(LOCALE_ARGUMENT_PREFIX))?.slice(LOCALE_ARGUMENT_PREFIX.length)

export function createTransferMiniIpcBridge(): TransferMiniIpcBridge {
  return {
    platform: process.platform as TransferMiniIpcBridge["platform"],
    locale: isAppLocale(localeArg) ? localeArg : DEFAULT_LOCALE,
    send(channel, payload) {
      if (!ALLOWED_CHANNELS.has(channel)) throw new Error(`Disallowed IPC channel: ${channel}`)
      ipcRenderer.send(channel, payload)
    },
    on(channel, listener) {
      if (!ALLOWED_CHANNELS.has(channel)) throw new Error(`Disallowed IPC channel: ${channel}`)
      const wrapped = (_event: unknown, payload: unknown) => { listener({}, payload) }
      ipcRenderer.on(channel, wrapped)
      return () => { ipcRenderer.removeListener(channel, wrapped) }
    },
  }
}

if (isTransferMiniRendererUrl(globalThis.location.href)) {
  contextBridge.exposeInMainWorld("__deskfleetTransferMini", createTransferMiniIpcBridge())
}
