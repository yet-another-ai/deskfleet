import { HttpCentralClient, serverAddress, type SavedAccount } from "./http-central.ts"
import type { ApplicationApi } from "./application.ts"
import type { HostApi } from "./desktop-api.ts"
import { resolveAppLocale } from "./i18n.ts"
import { createBrowserFiles } from "./browser-files.ts"
import { createBrowserNotificationSettings } from "./browser-notification-settings.ts"
import { createBrowserSpeechApi } from "./browser-speech.ts"
import { reportingCentral, type CentralErrorReporter } from "./reporting-central.ts"
import type { CentralApi } from "./central.ts"
import type { FilesApi } from "./files.ts"

export interface BrowserClientOptions {
  mobile?: boolean
  account?: SavedAccount
  cookieAuth?: boolean
  persist?: (account: SavedAccount) => Promise<void>
  authorize?: (client: HttpCentralClient) => Promise<void>
  openExternal?: (url: string) => Promise<unknown>
  subscribeAccount?: (listener: (account: SavedAccount) => void) => () => void
  createFiles?: (central: CentralApi) => FilesApi
}

type BrowserEyeDropperCtor = new () => { open(options?: { signal?: AbortSignal }): Promise<{ sRGBHex?: string }> }

function createBrowserApplicationApi(): ApplicationApi | undefined {
  const EyeDropperCtor = (globalThis as { EyeDropper?: BrowserEyeDropperCtor }).EyeDropper
  if (typeof EyeDropperCtor !== "function") return undefined
  return {
    restart: async () => { location.reload() },
    pickScreenColor: async signal => {
      try {
        const result = await new EyeDropperCtor().open(signal ? { signal } : undefined)
        return typeof result?.sRGBHex === "string" && result.sRGBHex ? result.sRGBHex.toUpperCase() : null
      } catch {
        return null
      }
    },
  }
}

/** The browser owns no bearer token; its login session stays in an HttpOnly cookie unless native bearer auth is configured. */
export async function browserClient(
  configuredServerUrl: string,
  report: CentralErrorReporter = () => {},
  options: BrowserClientOptions = {},
): Promise<HostApi> {
  const serverUrl = serverAddress(configuredServerUrl)
  const central = reportingCentral(new HttpCentralClient({
    account: options.account ? { ...options.account, serverUrl } : { serverUrl },
    cookieAuth: options.cookieAuth ?? true,
    transport: "browser_fetch",
    persist: options.persist ?? (async () => {}),
    authorize: options.authorize ?? (async () => { location.assign("/auth/login") }),
    openExternal: options.openExternal ?? (async url => { location.assign(url) }),
    ...(options.subscribeAccount ? { subscribeAccount: options.subscribeAccount } : {}),
  }), report)
  const unavailable = async (): Promise<never> => { throw new Error("Select a machine to continue") }
  const subscribe = () => () => {}
  const application = options.mobile ? undefined : createBrowserApplicationApi()
  return {
    platform: "web", ...(options.mobile ? { mobile: true } : {}),
    locale: resolveAppLocale(navigator.languages), central,
    ...(application ? { application } : {}),
    siteAdministration: options.mobile ? undefined : central,
    files: (options.createFiles ?? createBrowserFiles)(central),
    speech: options.mobile ? undefined : createBrowserSpeechApi(),
    settings: {
      get: async () => ({ enabled: false, status: "stopped" }), setLocalAgentEnabled: unavailable,
      getLaunchAtStartup: async () => ({ available: false, enabled: false }), setLaunchAtStartup: unavailable,
      getKeepAwake: async () => ({ agent: false, remoteControl: false }), setKeepAwake: unavailable,
      getPrivacyScreen: async () => ({ enabled: false }), setPrivacyScreen: unavailable,
      getAutoDownloadUpdates: async () => ({ enabled: false, pauseOnMetered: true, installSource: "web" }), setAutoDownloadUpdates: unavailable,
      setPauseUpdatesOnMetered: unavailable,
      getHostSettings: unavailable, patchHostSettings: unavailable, chooseHostSettingDirectory: unavailable,
      ...createBrowserNotificationSettings(localStorage),
      onChanged: subscribe,
    },
  }
}
