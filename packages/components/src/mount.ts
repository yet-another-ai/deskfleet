import { createPinia, disposePinia } from "pinia"
import { createApp, vaporInteropPlugin, watch } from "vue"
import { getHost, getClientContainer } from "@deskfleet/client/platform"
import { configureDefaultUiShell, createUiShellContainer, getActiveThemeSdk, getActiveUiShell, provideUiShell } from "./core/container.ts"
import { i18n } from "./i18n/index.ts"
import { useAppearanceStore } from "./stores/appearance.ts"
import { useOutlineAudioStore } from "./stores/outline-audio.ts"
import { nativeDragPolicy } from "./vue-plugins/native-drag.ts"
import { visualViewportSizing } from "./vue-plugins/visual-viewport.ts"
import { installAnalytics } from "./vue-plugins/analytics.ts"
import { installErrorReporting, installErrorReportingAccount, shutdownErrorReporting } from "./services/error-reporting.ts"
import { previewResourceRequestFromQuery, resolvePreviewKind } from "./services/preview.ts"
import { syncThemeFavicon } from "./services/seasonal-favicon.ts"
import "./styles.css"

export async function mountDeskfleet(target: string | Element = "#root") {
  const state = createPinia()
  const appearance = useAppearanceStore(state)
  await appearance.initialize()
  if (window.location.hash.startsWith("#/preview")) {
    const uiShell = createUiShellContainer({ parent: getClientContainer(), mode: "preview" })
    await uiShell.start()
    configureDefaultUiShell(uiShell)
    const params = new URLSearchParams(window.location.hash.split("?")[1])
    const content = params.get("content") || undefined
    const text = params.get("text") || undefined
    const mimeType = params.get("mimeType") || undefined
    const root = (await import("./components/session/PreviewViewer.vue")).default
    const props = {
      kind: resolvePreviewKind(content ?? "", params.get("kind"), mimeType, uiShell),
      content,
      text,
      title: params.get("title") || undefined,
      mimeType,
      mode: "window",
      resourceRequest: previewResourceRequestFromQuery(key => params.get(key)),
      source: {
        sessionId: params.get("sessionId") || undefined,
        entryId: params.get("entryId") || undefined,
        itemId: params.get("itemId") || undefined,
      },
    }
    const app = createApp(root, props)
    provideUiShell(app, uiShell)
    installErrorReporting(app)
    const central = getHost().central
    if (central) installErrorReportingAccount(app, central)
    app.onUnmount(() => {
      if (getActiveUiShell() === uiShell) configureDefaultUiShell(undefined)
      disposePinia(state)
      void uiShell.dispose()
      void shutdownErrorReporting()
    })
    app.use(nativeDragPolicy).use(visualViewportSizing)
    if (vaporInteropPlugin) app.use(vaporInteropPlugin)
    app.use(state).use((await import("./router/index.ts")).router).use(i18n).mount(target)
    return app
  }
  await useOutlineAudioStore(state).initialize()
  const uiShell = createUiShellContainer({ parent: getClientContainer(), mode: "main" })
  await uiShell.start()
  configureDefaultUiShell(uiShell)
  const stopFaviconSync = watch(
    () => getActiveThemeSdk(uiShell)?.resolveActive(appearance.settings.interfaceTheme)?.favicon,
    favicon => syncThemeFavicon(favicon),
    { immediate: true },
  )
  const host = getHost()
  // Account sign-in and the local workspace are separate graphs.
  const root = host.central
    ? (await import("./AccountShell.vue")).default
    : (await import("./App.vue")).default
  const app = host.central ? createApp(root, { host: { ...host } }) : createApp(root)
  provideUiShell(app, uiShell)
  const { router } = await import("./router/index.ts")
  installAnalytics(app, router)
  installErrorReporting(app)
  app.use(nativeDragPolicy).use(visualViewportSizing)
  if (vaporInteropPlugin) app.use(vaporInteropPlugin)
  app.use(state)
  app.onUnmount(() => {
    stopFaviconSync()
    if (getActiveUiShell() === uiShell) configureDefaultUiShell(undefined)
    disposePinia(state)
    void uiShell.dispose()
    void shutdownErrorReporting()
  })
  app.use(router)
  app.use(i18n)
  app.mount(target)
  return app
}
