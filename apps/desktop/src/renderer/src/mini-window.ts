import { vaporInteropPlugin, type App } from "vue"
import { createI18n } from "vue-i18n"
import type { AppLocale } from "@deskfleet/client/i18n"
import enUS from "@deskfleet/components/locales/en-US.json"
import jaJP from "@deskfleet/components/locales/ja-JP.json"
import zhCmnHansCN from "@deskfleet/components/locales/zh-cmn-Hans-CN.json"
import "@deskfleet/components/theme-tokens.css"
import "./mini-window.css"
import "virtual:uno.css"

export function mountMiniWindow(app: App, locale: AppLocale): void {
  const media = window.matchMedia("(prefers-color-scheme: dark)")
  const applyTheme = () => { document.documentElement.dataset.theme = media.matches ? "dark" : "light" }
  applyTheme()
  media.addEventListener("change", applyTheme)
  app.onUnmount(() => media.removeEventListener("change", applyTheme))
  app.use(createI18n({
    legacy: false,
    locale,
    fallbackLocale: "en-US",
    messages: { "en-US": enUS, "zh-cmn-Hans-CN": zhCmnHansCN, "ja-JP": jaJP },
  }))
  if (vaporInteropPlugin) app.use(vaporInteropPlugin)
  app.mount("#root")
}
