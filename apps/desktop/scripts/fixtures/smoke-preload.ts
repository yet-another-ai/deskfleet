import { contextBridge, ipcRenderer, webUtils } from "electron"
import { DEFAULT_LOCALE, isAppLocale, LOCALE_ARGUMENT_PREFIX } from "@deskfleet/client/i18n"
import { isMainRendererUrl, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL, type DesktopIpcBridge } from "../../src/shared/renderer-security.ts"

const ALLOWED = new Set([MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL])
const localeArg = process.argv.find(a => a.startsWith(LOCALE_ARGUMENT_PREFIX))?.slice(LOCALE_ARGUMENT_PREFIX.length)

/** Expose `__deskfleetIpc` without src/preload/index.ts's includeCentral=true side effect. */
export function exposeSmokePreload(includeCentral = false): void {
  if (!isMainRendererUrl(globalThis.location.href)) return
  const check = (c: string) => { if (!ALLOWED.has(c)) throw new Error(`Disallowed IPC channel: ${c}`) }
  const bridge: DesktopIpcBridge = {
    platform: process.platform as DesktopIpcBridge["platform"], locale: isAppLocale(localeArg) ? localeArg : DEFAULT_LOCALE, includeCentral,
    send: (c, p) => { check(c); ipcRenderer.send(c, p) },
    on: (c, l) => { check(c); const w = (_: unknown, p: unknown) => l({}, p); ipcRenderer.on(c, w); return () => { ipcRenderer.removeListener(c, w) } },
    pathForFile: file => webUtils.getPathForFile(file),
  }
  contextBridge.exposeInMainWorld("__deskfleetIpc", bridge)
}
