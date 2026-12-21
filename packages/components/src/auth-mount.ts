import { createApp, vaporInteropPlugin, watch } from "vue"
import { createPinia, disposePinia } from "pinia"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { i18n } from "./i18n/index.ts"
import { createUiShellContainer, getActiveThemeSdk, provideUiShell } from "./core/container.ts"
import { useAppearanceStore } from "./stores/appearance.ts"
import { nativeDragPolicy } from "./vue-plugins/native-drag.ts"
import { visualViewportSizing } from "./vue-plugins/visual-viewport.ts"
import { installAnalytics } from "./vue-plugins/analytics.ts"
import { installErrorReporting, shutdownErrorReporting } from "./services/error-reporting.ts"
import { syncThemeFavicon } from "./services/seasonal-favicon.ts"
import AuthPage from "./components/auth/AuthPage.vue"
import "./styles.css"

export async function mountAuthentication(api: HttpCentralClient) {
  const state = createPinia()
  const appearance = useAppearanceStore(state)
  await appearance.initialize()
  const uiShell = createUiShellContainer({ mode: "auth" })
  await uiShell.start()
  const stopFaviconSync = watch(
    () => getActiveThemeSdk(uiShell)?.resolveActive(appearance.settings.interfaceTheme)?.favicon,
    favicon => syncThemeFavicon(favicon),
    { immediate: true },
  )
  const app = createApp(AuthPage, { api })
  provideUiShell(app, uiShell)
  installAnalytics(app)
  installErrorReporting(app)
  app.use(nativeDragPolicy).use(visualViewportSizing).use(vaporInteropPlugin).use(state).use(i18n)
  app.onUnmount(() => { stopFaviconSync(); disposePinia(state); void uiShell.dispose(); void shutdownErrorReporting() })
  app.mount("#root")
  return app
}
