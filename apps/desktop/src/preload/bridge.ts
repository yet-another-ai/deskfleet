import { ipcRenderer } from "electron"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import type { RendererIpcBridge } from "../shared/renderer-security.ts"

export function createRendererBridge(messageChannel: string, errorChannel: string): RendererIpcBridge {
  const locale = process.argv.find(arg => arg.startsWith(LOCALE_ARGUMENT_PREFIX))?.slice(LOCALE_ARGUMENT_PREFIX.length)
  function check(channel: string): void {
    if (channel !== messageChannel && channel !== errorChannel) throw new Error(`Disallowed IPC channel: ${channel}`)
  }
  return {
    platform: process.platform as RendererIpcBridge["platform"],
    locale: isAppLocale(locale) ? locale : DEFAULT_LOCALE,
    send(channel, payload) {
      check(channel)
      ipcRenderer.send(channel, payload)
    },
    on(channel, listener) {
      check(channel)
      // Never forward Electron's privileged event object across the context bridge.
      const wrapped = (_event: unknown, payload: unknown) => listener({}, payload)
      ipcRenderer.on(channel, wrapped)
      return () => { ipcRenderer.removeListener(channel, wrapped) }
    },
  }
}
