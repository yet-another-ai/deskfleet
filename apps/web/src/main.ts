import { App as CapApp } from "@capacitor/app"
import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core"
import { Keyboard, KeyboardStyle } from "@capacitor/keyboard"
import { CapacitorShareTarget } from "@capgo/capacitor-share-target"
import {
  DeskFleetBridge,
  createCapacitorAppIconApi,
  createCapacitorCapturePageApi,
  createCapacitorFilesApi,
  createCapacitorIncomingShareApi,
  createCapacitorNativeDesktopApi,
  createCapacitorNetworkDiagnosticsApi,
  createCapacitorOutlineAudioApi,
  createCapacitorPortsApi,
  createCapacitorPushNotifications,
  createCapacitorSelectionMenuApi,
  createCapacitorShareFileApi,
  createCapacitorSpeechApi,
  createCapacitorTelemetrySink,
  createCapacitorTerminalKeyboardApi,
  type WindowBootstrapResult,
} from "@deskfleet/capacitor-bridge"
import { createAndroidUpdates } from "@deskfleet/capacitor-bridge/app-updates"
import { setNativeTelemetrySink } from "@deskfleet/client/google-tag"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { browserClient } from "@deskfleet/client/browser"
import { createClientContainer } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import { createStaticIncomingShareClientPlugin, createStaticPortsClientPlugin } from "@deskfleet/client/plugins/index"
import { appIconApiKey, provideClientStaticApi, terminalKeyboardApiKey, type PluginDefinition } from "@deskfleet/client/sdk/index"
import { buildRendererWindowHash } from "@deskfleet/client/session-window"
import { useFeatureGate } from "@deskfleet/components/services/analytics.ts"
import { captureCentralRequestError, initializeErrorReporting } from "@deskfleet/components/services/error-reporting.ts"
import { installVitePreloadRecovery } from "@deskfleet/components/services/module-recovery.ts"
import { watch } from "vue"
import { capacitorClientOptions } from "./capacitor-auth.ts"
import { syncIosKeyboardInset } from "./ios-keyboard.ts"
import { listenForNativeBackground, listenForNativeResume } from "./native-resume.ts"
import "virtual:uno.css"

initializeErrorReporting("web")
installVitePreloadRecovery()
const configuredServerUrl = import.meta.env.VITE_DESKFLEET_SERVER_URL ?? (import.meta.env.DEV ? "http://localhost:8080" : location.origin)
const nativePlatform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : null
const hasNativeFilesBridge = nativePlatform === "ios" || nativePlatform === "android" || nativePlatform === "ohos"
const adapter = await browserClient(configuredServerUrl, captureCentralRequestError, {
  ...capacitorClientOptions(configuredServerUrl),
  ...(hasNativeFilesBridge ? { createFiles: createCapacitorFilesApi } : {}),
})
if (Capacitor.isNativePlatform()) {
  void listenForNativeResume((event, listener) => CapApp.addListener(event, listener))
  void listenForNativeBackground((event, listener) => CapApp.addListener(event, listener))
  setNativeTelemetrySink(createCapacitorTelemetrySink())
  adapter.selectionMenu = createCapacitorSelectionMenuApi()
  adapter.speech = createCapacitorSpeechApi()
  adapter.haptic = kind => { void DeskFleetBridge.haptic({ kind }) }
  adapter.openExternal = url => DeskFleetBridge.openExternal({ url })
  adapter.application = {
    restart: async () => { location.reload() },
    capturePage: createCapacitorCapturePageApi(),
    shareFile: createCapacitorShareFileApi(),
  }
  const windowBootstrap = await DeskFleetBridge.windowBootstrap().catch(
    (): WindowBootstrapResult => ({ supportsMultipleWindows: false }),
  )
  if (windowBootstrap.supportsMultipleWindows) {
    if (windowBootstrap.initialSession) {
      const { sessionId, teamId, machineId } = windowBootstrap.initialSession
      location.hash = buildRendererWindowHash(`/sessions/${encodeURIComponent(sessionId)}`, {
        mode: "chromeless",
        teamId,
        machineId,
      })
    }
    adapter.openSessionWindow = target => DeskFleetBridge.openSessionWindow(target)
  }
}
if (Capacitor.getPlatform() === "ios") {
  syncIosKeyboardInset(Keyboard)
  adapter.remoteWorkspaceAgent = true
  adapter.setInterfaceTextScale = percent => {
    document.documentElement.style.setProperty("-webkit-text-size-adjust", `${percent}%`)
  }
  adapter.outlineAudio = createCapacitorOutlineAudioApi()
}
const clientPlugins: PluginDefinition[] = []
if (nativePlatform === "ios" || nativePlatform === "android") {
  clientPlugins.push(provideClientStaticApi("app-icon", appIconApiKey, createCapacitorAppIconApi()))
  clientPlugins.push(
    provideClientStaticApi(
      "terminal-keyboard",
      terminalKeyboardApiKey,
      createCapacitorTerminalKeyboardApi({ ownsFocus: nativePlatform === "ios" }),
    ),
  )
}
if (nativePlatform === "ios" || nativePlatform === "android" || nativePlatform === "ohos") {
  clientPlugins.push(
    createStaticIncomingShareClientPlugin(
      createCapacitorIncomingShareApi(
        nativePlatform === "ohos" ? DeskFleetBridge : CapacitorShareTarget,
        DeskFleetBridge,
      ),
    ),
  )
}
if (Capacitor.isNativePlatform() && adapter.central) {
  const platform = Capacitor.getPlatform()
  clientPlugins.push(createStaticPortsClientPlugin(createCapacitorPortsApi(adapter.central)))
  adapter.nativeDesktop = createCapacitorNativeDesktopApi(adapter.central, DeskFleetBridge, {
    multiSession: platform === "ios" || platform === "android" || platform === "ohos",
  })
  adapter.networkDiagnostics = createCapacitorNetworkDiagnosticsApi(
    adapter.central as HttpCentralClient,
    undefined,
    async () => {
      const { i18n } = await import("@deskfleet/components/i18n/index.ts")
      return i18n.global.t("developerSettings.noStunServer")
    },
  )
  if (platform === "ios" || platform === "android") {
    const pushNotificationsEnabled = useFeatureGate("mobile_push_notifications")
    const pushNotifications = createCapacitorPushNotifications({
      platform,
      central: adapter.central,
      settings: adapter.settings,
      locale: () => adapter.locale,
      enabled: () => pushNotificationsEnabled.value,
    })
    adapter.settings = { ...adapter.settings, ...pushNotifications.settings }
    adapter.onOpenNotificationSession = pushNotifications.onOpenSession
    watch(pushNotificationsEnabled, enabled => {
      if (enabled) void pushNotifications.sync().catch(() => {})
    })
    void CapApp.addListener("resume", () => { void pushNotifications.sync().catch(() => {}) })
  }
}
if (Capacitor.getPlatform() === "android") {
  adapter.outlineAudio = createCapacitorOutlineAudioApi()
  const androidUpdates = await createAndroidUpdates({ getAppInfo: () => CapApp.getInfo() })
  adapter.updates = androidUpdates.updates
  adapter.settings = {
    ...adapter.settings,
    getAutoDownloadUpdates: androidUpdates.getAutoDownload,
    setAutoDownloadUpdates: androidUpdates.setAutoDownload,
    setPauseUpdatesOnMetered: androidUpdates.setPauseOnMetered,
  }
  // Background checks are silent: transient network or Play failures keep the current state.
  const check = (): void => { void androidUpdates.updates.check().catch(() => {}) }
  check()
  void CapApp.addListener("resume", check)
}
const clientContainer = createClientContainer({ api: adapter, plugins: clientPlugins })
await clientContainer.start()
configureClient(adapter, clientContainer)
if (location.pathname.startsWith("/auth/")) {
  const { mountAuthentication } = await import("@deskfleet/components/auth-mount.ts")
  await mountAuthentication(adapter.central as HttpCentralClient)
} else {
  const { mountDeskfleet } = await import("@deskfleet/components")
  await mountDeskfleet()
}

if (Capacitor.isNativePlatform()) {
  const [{ useAppearanceStore }, { router }] = await Promise.all([
    import("@deskfleet/components/stores/appearance.ts"),
    import("@deskfleet/components/router/index.ts"),
  ])
  const appearance = useAppearanceStore()
  watch(() => appearance.isDark, isDark => {
    void SystemBars.setStyle({
      style: isDark ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
    })
    if (Capacitor.getPlatform() === "ios") {
      void Keyboard.setStyle({
        style: isDark ? KeyboardStyle.Dark : KeyboardStyle.Light,
      }).catch(() => {})
    }
  }, { immediate: true })
  void CapApp.addListener("backButton", ({ canGoBack }) => {
    const overlay = document.querySelector('[data-dismissable-layer]:not([data-state="closed"]):not(:has([role="tooltip"])), [data-view-overview]')
    if (overlay) {
      const target = document.querySelector("[data-mobile-windows]") ?? document.activeElement ?? document
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }))
      return
    }
    if (window.history.state?.back != null) {
      router.back()
      return
    }
    if (!location.pathname.startsWith("/auth/") && router.currentRoute.value.path !== "/") {
      void router.replace("/")
      return
    }
    if (location.pathname.startsWith("/auth/") && canGoBack) {
      window.history.back()
      return
    }
    void CapApp.minimizeApp()
  })
}
