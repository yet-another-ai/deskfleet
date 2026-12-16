import { createApp, vaporInteropPlugin } from "vue"
import { createI18n } from "vue-i18n"
import { defineInvokes, type EventContext, type Eventa } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { RemoteControlMiniApi, RemoteControlMiniState } from "@deskfleet/client/remote-control"
import enUS from "@deskfleet/components/locales/en-US.json"
import jaJP from "@deskfleet/components/locales/ja-JP.json"
import zhCmnHansCN from "@deskfleet/components/locales/zh-cmn-Hans-CN.json"
import RemoteControlMiniWindow from "@deskfleet/components/components/desktop/RemoteControlMiniWindow.vue"
import {
  REMOTE_CONTROL_MINI_IPC_CHANNEL,
  REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
  remoteControlMiniChangedEvent,
  remoteControlMiniEvents,
} from "../../../shared/ipc-events.ts"
import "@deskfleet/components/theme-tokens.css"
import "./remote-control-mini.css"
import "virtual:uno.css"

const bridge = window.__deskfleetRemoteControlMini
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
  messageEventName: REMOTE_CONTROL_MINI_IPC_CHANNEL,
  errorEventName: REMOTE_CONTROL_MINI_IPC_ERROR_CHANNEL,
}).context

function onEvent<T>(ctx: EventContext<any, any>, event: Eventa<T>, listener: (payload: T) => void): () => void {
  const handler = (ev: Eventa<T>) => { listener(ev.body as T) }
  ctx.on(event, handler)
  return () => { ctx.off(event, handler) }
}

const invokes = defineInvokes(context, remoteControlMiniEvents)
const api: RemoteControlMiniApi = {
  state: () => (invokes.state as (args: unknown[]) => Promise<RemoteControlMiniState>)([]),
  onChanged: listener => onEvent(context, remoteControlMiniChangedEvent, listener),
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
const app = createApp(RemoteControlMiniWindow, { api })
app.use(i18n)
if (vaporInteropPlugin) app.use(vaporInteropPlugin)
app.mount("#root")
