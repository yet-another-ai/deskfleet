import { createApp, vaporInteropPlugin } from "vue"
import { createPinia, disposePinia } from "pinia"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { i18n } from "./i18n/index.ts"
import { createUiShellContainer, provideUiShell } from "./core/container.ts"
import { useAppearanceStore } from "./stores/appearance.ts"
import { nativeDragPolicy } from "./vue-plugins/native-drag.ts"
import { visualViewportSizing } from "./vue-plugins/visual-viewport.ts"
import { installAnalytics } from "./vue-plugins/analytics.ts"
import { installErrorReporting, shutdownErrorReporting } from "./services/error-reporting.ts"
import { syncSeasonalFavicon } from "./services/seasonal-favicon.ts"
import AuthPage from "./components/auth/AuthPage.vue"
import "./styles.css"

export async function mountAuthentication(api: HttpCentralClient) {
  syncSeasonalFavicon()
  const state = createPinia()
  await useAppearanceStore(state).initialize()
  const uiShell = createUiShellContainer({ mode: "auth" })
  await uiShell.start()
  const app = createApp(AuthPage, { api })
  provideUiShell(app, uiShell)
  installAnalytics(app)
  installErrorReporting(app)
  app.use(nativeDragPolicy).use(visualViewportSizing).use(vaporInteropPlugin).use(state).use(i18n)
  app.onUnmount(() => { disposePinia(state); void uiShell.dispose(); void shutdownErrorReporting() })
  app.mount("#root")
  return app
}
