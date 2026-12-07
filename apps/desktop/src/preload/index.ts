import { contextBridge, ipcRenderer, webUtils } from "electron"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import {
  isMainRendererUrl,
  MAIN_IPC_CHANNEL,
  MAIN_IPC_ERROR_CHANNEL,
  WINDOW_IPC_CHANNEL,
  WINDOW_IPC_ERROR_CHANNEL,
  type DesktopIpcBridge,
} from "../shared/renderer-security.ts"

const ALLOWED_CHANNELS = new Set([MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL])
const localeArg = process.argv.find(arg => arg.startsWith(LOCALE_ARGUMENT_PREFIX))?.slice(LOCALE_ARGUMENT_PREFIX.length)

export function createDesktopIpcBridge(includeCentral = true): DesktopIpcBridge {
  return {
    platform: process.platform as DesktopIpcBridge["platform"],
    locale: isAppLocale(localeArg) ? localeArg : DEFAULT_LOCALE,
    includeCentral,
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
    pathForFile: file => webUtils.getPathForFile(file),
  }
}

if (isMainRendererUrl(globalThis.location.href)) {
  contextBridge.exposeInMainWorld("__deskfleetIpc", createDesktopIpcBridge(true))
}
