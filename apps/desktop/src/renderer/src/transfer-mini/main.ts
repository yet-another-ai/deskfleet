import { createApp, vaporInteropPlugin } from "vue"
import { createI18n } from "vue-i18n"
import { defineInvokes, type EventContext, type Eventa } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { FileConflict, TransferMiniApi } from "@deskfleet/client/files"
import enUS from "@deskfleet/components/locales/en-US.json"
import jaJP from "@deskfleet/components/locales/ja-JP.json"
import zhCmnHansCN from "@deskfleet/components/locales/zh-cmn-Hans-CN.json"
import FileTransferMiniWindow from "@deskfleet/components/components/files/FileTransferMiniWindow.vue"
import {
  TRANSFER_MINI_IPC_CHANNEL,
  TRANSFER_MINI_IPC_ERROR_CHANNEL,
  transferMiniChangedEvent,
  transferMiniEvents,
} from "../../../shared/ipc-events.ts"
import "@deskfleet/components/theme-tokens.css"
import "./transfer-mini.css"
import "virtual:uno.css"

const bridge = window.__deskfleetTransferMini
const disposers = new Map<unknown, () => void>()
const ipc: ElectronIpcRendererLike = {
  on(channel, listener) {
    const off = bridge.on(channel, (event, payload) => listener(event as never, payload))
    disposers.set(listener, off)
    return off
  },
  removeListener(_channel, listener) {
    disposers.get(listener)?.()
    disposers.delete(listener)
  },
  send(channel, ...args) {
    bridge.send(channel, args[0])
  },
}
const context = createContext(ipc, {
  messageEventName: TRANSFER_MINI_IPC_CHANNEL,
  errorEventName: TRANSFER_MINI_IPC_ERROR_CHANNEL,
}).context

function onEvent<T>(ctx: EventContext<any, any>, event: Eventa<T>, listener: (payload: T) => void): () => void {
  const handler = (ev: Eventa<T>) => { listener(ev.body as T) }
  ctx.on(event, handler)
  return () => { ctx.off(event, handler) }
}

const invokes = defineInvokes(context, transferMiniEvents)
const base = Object.fromEntries(Object.keys(transferMiniEvents).map(key => [
  key,
  async (...args: unknown[]) => (invokes[key as keyof typeof invokes] as (args: unknown[]) => Promise<unknown>)(args),
]))
const api: TransferMiniApi = {
  transfers: base.transfers as TransferMiniApi["transfers"],
  cancel: base.cancel as (id: string) => Promise<void>,
  retry: base.retry as (id: string, conflict?: FileConflict) => Promise<void>,
  setCollapsed: base.setCollapsed as (collapsed: boolean) => Promise<void>,
  close: base.close as () => Promise<void>,
  onChanged: listener => onEvent(context, transferMiniChangedEvent, listener),
}

const media = window.matchMedia("(prefers-color-scheme: dark)")
const applyTheme = (): void => { document.documentElement.dataset.theme = media.matches ? "dark" : "light" }
applyTheme()
media.addEventListener("change", applyTheme)

const i18n = createI18n({
  legacy: false,
  locale: bridge.locale,
  fallbackLocale: "en-US",
  messages: {
    "en-US": enUS,
    "zh-cmn-Hans-CN": zhCmnHansCN,
    "ja-JP": jaJP,
  },
})
const app = createApp(FileTransferMiniWindow, { api })
app.use(i18n)
if (vaporInteropPlugin) app.use(vaporInteropPlugin)
app.mount("#root")
