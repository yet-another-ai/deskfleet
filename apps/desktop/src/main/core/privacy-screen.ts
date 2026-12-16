import { BrowserWindow, screen, type Rectangle } from "electron"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { PrivacyScreenState } from "@deskfleet/client/settings"
import { t } from "./i18n.ts"

/** Native title used by macOS ScreenCaptureKit exclusion and BrowserWindow identity. */
export const PRIVACY_SCREEN_WINDOW_TITLE = "DeskFleet Privacy Screen"

export interface PrivacyScreenDisplay extends Rectangle {
  id: number
}

export interface PrivacyScreenWindow {
  isDestroyed(): boolean
  setBounds(bounds: Rectangle): void
  showInactive(): void
  destroy(): void
  onClosed(listener: () => void): void
}

/** Platform window host, injectable so controller tests do not create real windows. */
export interface PrivacyScreenHost {
  displays(): PrivacyScreenDisplay[]
  createWindow(display: PrivacyScreenDisplay): PrivacyScreenWindow
  onDisplaysChanged(listener: () => void): () => void
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

/** Static capture-safe cover page shown on every local display during a remote desktop session. */
export function privacyScreenDocument(): string {
  const title = escapeHtml(t("privacyScreen.coveredTitle"))
  const description = escapeHtml(t("privacyScreen.coveredDescription"))
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${PRIVACY_SCREEN_WINDOW_TITLE}</title>
<style>
:root { color-scheme: dark }
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #000 }
body { display: grid; place-items: center; color: rgba(255, 255, 255, 0.6); font: menu; text-align: center }
main { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 32rem; padding: 2rem }
.lock { width: 42px; height: 42px; border: 2px solid currentColor; border-radius: 12px; opacity: 0.55 }
h1 { margin: 0; font-size: 16px; font-weight: 500; letter-spacing: 0.01em }
p { margin: 0; font-size: 13px; line-height: 1.6; opacity: 0.8 }
</style>
</head>
<body><main role="status"><div class="lock" aria-hidden="true"></div><h1>${title}</h1><p>${description}</p></main></body>
</html>`
}

function displayBounds(display: PrivacyScreenDisplay): Rectangle {
  return { x: display.x, y: display.y, width: display.width, height: display.height }
}

/** Electron windows cover every display and rely on desktop capture exclusion or title filtering. */
export function createElectronPrivacyScreenHost(platform = process.platform): PrivacyScreenHost {
  return {
    displays: () => screen.getAllDisplays().map(display => ({ id: display.id, ...display.bounds })),
    createWindow(display) {
      const window = new BrowserWindow({
        ...displayBounds(display),
        title: PRIVACY_SCREEN_WINDOW_TITLE,
        show: false,
        frame: false,
        transparent: false,
        backgroundColor: "#000000",
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        fullscreenable: false,
        enableLargerThanScreen: true,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false,
          webSecurity: true,
          devTools: false,
        },
      })
      // Windows excludes the cover with WDA_EXCLUDEFROMCAPTURE. macOS capture
      // also filters PRIVACY_SCREEN_WINDOW_TITLE because ScreenCaptureKit ignores sharingType.
      window.setContentProtection(true)
      window.setAlwaysOnTop(true, "screen-saver")
      if (platform === "darwin" || platform === "linux") {
        window.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          ...(platform === "darwin" ? { skipTransformProcessType: true } : {}),
        })
      }
      // Remote input is injected at OS coordinates and must still reach the desktop underneath.
      window.setIgnoreMouseEvents(true)
      window.setFocusable(false)
      window.setMenuBarVisibility(false)
      let ready = false
      let showRequested = false
      const present = () => {
        if (showRequested && ready && !window.isDestroyed()) window.showInactive()
      }
      window.once("ready-to-show", () => { ready = true; present() })
      void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(privacyScreenDocument())}`).then(() => {
        if (window.isDestroyed()) return
        ready = true
        present()
      }).catch(error => {
        if (window.isDestroyed()) return
        ready = true
        present()
        console.error("Could not render privacy screen", error)
      })
      return {
        isDestroyed: () => window.isDestroyed(),
        setBounds: bounds => { if (!window.isDestroyed()) window.setBounds(bounds) },
        showInactive: () => { showRequested = true; present() },
        destroy: () => { if (!window.isDestroyed()) window.destroy() },
        onClosed: listener => { window.once("closed", listener) },
      }
    },
    onDisplaysChanged(listener) {
      screen.on("display-added", listener)
      screen.on("display-removed", listener)
      screen.on("display-metrics-changed", listener)
      return () => {
        screen.removeListener("display-added", listener)
        screen.removeListener("display-removed", listener)
        screen.removeListener("display-metrics-changed", listener)
      }
    },
  }
}

/**
 * Persists the host preference and covers local displays while a non-preview
 * remote desktop viewer is connected. Closing releases overlays without
 * changing the saved preference.
 */
export class PrivacyScreenController {
  readonly #path: string
  readonly #host: PrivacyScreenHost
  readonly #windows = new Map<number, PrivacyScreenWindow>()
  #unsubscribeDisplays: (() => void) | undefined
  #enabled = false
  #loaded = false
  #remoteDesktopActive = false
  #closed = false

  constructor(path: string, host: PrivacyScreenHost = createElectronPrivacyScreenHost()) {
    this.#path = path
    this.#host = host
  }

  get(): PrivacyScreenState {
    if (!this.#loaded) {
      let enabled = false
      try {
        const stored: unknown = JSON.parse(readFileSync(this.#path, "utf8"))
        if (!stored || typeof stored !== "object" || !("enabled" in stored)
          || typeof stored.enabled !== "boolean") throw new Error("Invalid privacy screen settings")
        enabled = stored.enabled
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      }
      this.#enabled = enabled
      this.#loaded = true
      try { this.#sync() }
      catch (error) {
        this.#enabled = false
        this.#syncQuietly()
        throw error
      }
    }
    return { enabled: this.#enabled }
  }

  setEnabled(enabled: boolean): PrivacyScreenState {
    const previous = this.#enabled
    this.#enabled = enabled
    try { this.#sync() }
    catch (error) {
      this.#enabled = previous
      this.#syncQuietly()
      throw error
    }
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      const temporary = `${this.#path}.tmp`
      writeFileSync(temporary, JSON.stringify({ enabled }, null, 2) + "\n", { mode: 0o600 })
      renameSync(temporary, this.#path)
    } catch (error) {
      this.#enabled = previous
      this.#syncQuietly()
      throw error
    }
    this.#loaded = true
    return { enabled: this.#enabled }
  }

  /** Called from the local daemon connection with its aggregate non-preview viewer count. */
  setRemoteDesktopActive(active: boolean): void {
    if (this.#closed || this.#remoteDesktopActive === active) return
    this.#remoteDesktopActive = active
    try { this.#sync() }
    catch (error) { console.error("Could not update privacy screen", error) }
  }

  /** Releases overlays on app shutdown without changing the saved preference. */
  close(): void {
    this.#closed = true
    this.#remoteDesktopActive = false
    this.#hide()
  }

  #shouldCover(): boolean {
    return !this.#closed && this.#enabled && this.#remoteDesktopActive
  }

  #sync(): void {
    if (!this.#shouldCover()) {
      this.#hide()
      return
    }
    if (!this.#unsubscribeDisplays) {
      this.#unsubscribeDisplays = this.#host.onDisplaysChanged(() => {
        try { this.#sync() }
        catch (error) { console.error("Could not update privacy screen displays", error) }
      })
    }
    const displays = this.#host.displays()
    const current = new Set<number>()
    for (const display of displays) {
      current.add(display.id)
      const bounds = displayBounds(display)
      const existing = this.#windows.get(display.id)
      if (existing) {
        if (existing.isDestroyed()) {
          this.#windows.delete(display.id)
        } else {
          existing.setBounds(bounds)
          continue
        }
      }
      const window = this.#host.createWindow(display)
      this.#windows.set(display.id, window)
      window.onClosed(() => {
        if (this.#windows.get(display.id) !== window) return
        this.#windows.delete(display.id)
        if (!this.#shouldCover()) return
        queueMicrotask(() => {
          if (!this.#shouldCover()) return
          try { this.#sync() }
          catch (error) { console.error("Could not restore privacy screen", error) }
        })
      })
      window.showInactive()
    }
    for (const [id, window] of [...this.#windows]) {
      if (current.has(id)) continue
      this.#windows.delete(id)
      if (!window.isDestroyed()) window.destroy()
    }
  }

  #syncQuietly(): void {
    try { this.#sync() }
    catch (error) { console.error("Could not update privacy screen", error) }
  }

  #hide(): void {
    this.#unsubscribeDisplays?.()
    this.#unsubscribeDisplays = undefined
    for (const window of this.#windows.values()) {
      if (!window.isDestroyed()) window.destroy()
    }
    this.#windows.clear()
  }
}
