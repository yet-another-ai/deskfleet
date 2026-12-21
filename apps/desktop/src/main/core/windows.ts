import { app, BrowserWindow, type BrowserWindowConstructorOptions, type WebPreferences } from "electron"
import { join } from "node:path"
import { LOCALE_ARGUMENT_PREFIX, resolveAppLocale } from "@deskfleet/client/i18n"
import { sessionWindowKey } from "@deskfleet/client/session-window"
import { openNotificationSessionEvent, type NotificationSessionTarget } from "../../shared/ipc-events.ts"
import { resolveRendererEntrypoint } from "../../shared/renderer-security.ts"
import { attachExternalLinks, isAuxiliaryRendererUrl, parseSessionWindowUrl } from "./external-links.ts"
import { targetWebContents, type DesktopIpc } from "./ipc.ts"
import type { BackgroundLifecycle } from "./lifecycle.ts"
import { applySeasonalDockIcon, runtimeWindowIconPath } from "./seasonal-icon.ts"
import { refreshTrayIcon } from "./tray.ts"
import { followSystemTheme, windowChromeOptions } from "./window-chrome.ts"
import { getMainLocale, t } from "./i18n.ts"

export type DesktopWindows = ReturnType<typeof createDesktopWindows>

export function secureWebPreferences(preload = join(import.meta.dirname, "../preload/index.cjs")): WebPreferences {
  return {
    preload,
    additionalArguments: [`${LOCALE_ARGUMENT_PREFIX}${resolveAppLocale(app.getPreferredSystemLanguages())}`],
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    webviewTag: false,
  }
}

export function createDesktopWindows(
  lifecycle: BackgroundLifecycle,
  ipc: Pick<DesktopIpc, "mainIpc" | "attachMainRenderer" | "attachWindowRenderer">,
) {
  let mainWindow: BrowserWindow | null = null
  let startupWindow: BrowserWindow | null = null
  const sessionWindows = new Map<string, BrowserWindow>()

  function auxiliaryWindowOptions(url: string): BrowserWindowConstructorOptions | null {
    const sessionTarget = parseSessionWindowUrl(url)
    if (sessionTarget) {
      const existing = sessionWindows.get(sessionWindowKey(sessionTarget))
      if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore()
        existing.show()
        existing.focus()
        return null
      }
    }
    return {
      title: "DeskFleet",
      ...(sessionTarget
        ? { width: 1120, height: 780, minWidth: 720, minHeight: 520 }
        : { width: 960, height: 680, minWidth: 480, minHeight: 360 }),
      ...(process.platform === "darwin" ? {} : { icon: runtimeWindowIconPath() }),
      ...windowChromeOptions(process.platform),
      webPreferences: secureWebPreferences(),
    }
  }

  function attachRendererWindow(window: BrowserWindow): void {
    ipc.attachMainRenderer(window)
    followSystemTheme(window, process.platform)

    // The renderer is a single hash-routed document; standalone previews and Session views open in auxiliary windows.
    attachExternalLinks(window.webContents, auxiliaryWindowOptions)
    window.webContents.on("did-create-window", (child, details) => {
      const sessionTarget = parseSessionWindowUrl(details.url)
      if (sessionTarget) {
        const key = sessionWindowKey(sessionTarget)
        sessionWindows.set(key, child)
        child.once("closed", () => {
          if (sessionWindows.get(key) === child) sessionWindows.delete(key)
        })
        attachRendererWindow(child)
        return
      }
      ipc.attachWindowRenderer(child)
      followSystemTheme(child, process.platform)
      attachExternalLinks(child.webContents)
      child.webContents.on("will-navigate", (event, url) => {
        if (event.frame === child.webContents.mainFrame && !isAuxiliaryRendererUrl(url)) event.preventDefault()
      })
    })
    window.webContents.on("will-navigate", (event, url) => {
      if (event.frame === window.webContents.mainFrame && !isAuxiliaryRendererUrl(url)) event.preventDefault()
    })
    window.webContents.on("render-process-gone", (_event, details) => {
      console.error("DeskFleet renderer process exited", details)
    })
    window.webContents.on("did-fail-load", (_event, code, description) => {
      console.error("DeskFleet renderer failed to load", { code, description })
    })
  }

  /** Hides the client to the tray; the renderer keeps running. */
  function hideMainWindow(): void {
    mainWindow?.hide()
    app.dock?.hide()
  }

  function createMainWindow(): BrowserWindow {
    const window = new BrowserWindow({
      title: "DeskFleet",
      show: false,
      width: 1360,
      height: 840,
      // Leaves the main pane usable beside both the sidebar and the details panel.
      minWidth: 960,
      minHeight: 560,
      // macOS takes the icon from the application bundle.
      ...(process.platform === "darwin" ? {} : { icon: runtimeWindowIconPath() }),
      ...windowChromeOptions(process.platform),
      webPreferences: secureWebPreferences(),
    })
    mainWindow = window
    attachRendererWindow(window)
    window.once("closed", () => {
      if (mainWindow === window) mainWindow = null
      if (startupWindow === window) startupWindow = null
    })
    window.on("close", (event) => {
      if (lifecycle.quitting) return
      event.preventDefault()
      hideMainWindow()
    })
    // Windows ends the session through window messages rather than a quit request.
    window.on("session-end", () => lifecycle.quit())
    return window
  }

  /** The ordinary window can explain a slow Mac startup before authenticated IPC exists. */
  function showStartupWindow(foreground = false): void {
    if (lifecycle.quitting) return
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (foreground && mainWindow === startupWindow) mainWindow.show()
      return
    }
    const window = createMainWindow()
    startupWindow = window
    const message = t("startup.waitForMac").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    const page = `<!doctype html>
    <html lang="${getMainLocale()}">
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>DeskFleet</title>
    <style>
      :root { color-scheme: light dark }
      body { margin: 0; height: 100vh; display: grid; place-items: center; font: menu }
      p { max-width: 32em; padding: 1em; text-align: center; line-height: 1.6 }
    </style>
    <body><p role="status">${message}</p></body></html>`
    window.once("ready-to-show", () => {
      // Leave the system Keychain prompt in front.
      if (startupWindow === window && !lifecycle.quitting) window.showInactive()
    })
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch((error: unknown) => {
      // A fast transition to the real document cancels this navigation.
      if (startupWindow === window && !window.isDestroyed()) console.error("Could not show startup status", error)
    })
  }

  async function showMainWindow(hash = ""): Promise<void> {
    applySeasonalDockIcon()
    refreshTrayIcon()
    // The Dock icon is visible only while a window is.
    await app.dock?.show()
    if (lifecycle.quitting) return
    const entrypoint = resolveRendererEntrypoint(app.isPackaged, process.env.DESKFLEET_RENDERER_URL)
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (process.platform !== "darwin") mainWindow.setIcon(runtimeWindowIconPath())
      const needsDocument = mainWindow === startupWindow || !!hash
      startupWindow = null
      if (needsDocument) void mainWindow.loadURL(`${entrypoint.url}${hash}`)
      // Hiding the Dock icon resets macOS focus, which otherwise tabs into the first control on show.
      if (!mainWindow.isVisible()) mainWindow.webContents.focus()
      mainWindow.show()
      mainWindow.focus()
      return
    }
    const window = createMainWindow()
    window.once("ready-to-show", () => window.show())
    void window.loadURL(`${entrypoint.url}${hash}`)
  }

  async function openNotificationSession(target: NotificationSessionTarget): Promise<void> {
    await showMainWindow()
    if (mainWindow && !mainWindow.isDestroyed()) {
      void ipc.mainIpc.emit(openNotificationSessionEvent, {
        teamId: target.teamId,
        machineId: target.machineId,
        sessionId: target.sessionId,
      }, targetWebContents(mainWindow.webContents))
    }
  }

  return { showStartupWindow, showMainWindow, hideMainWindow, openNotificationSession }
}
